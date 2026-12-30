import {
  backgroundOptionSchema,
  type BackgroundTaskRecord,
  type BackgroundTaskService,
  type BackgroundWork,
  type FullAgentStorage,
  MEMELOOP_STRUCTURED_TOOL_KEY,
  type MemeLoopLogger,
  parseBackground,
  type ToolInvocationContext,
} from 'memeloop';

import { terminalReceiptToBackgroundResult } from '../terminal/backgroundResult.js';
import type { ITerminalSessionManager, StartSessionOptions } from '../terminal/index.js';
import { prepareTerminalSessionStorage, readTerminalSessionReceipt, TerminalOutputPersistenceError } from '../terminal/sessionStorage.js';
import { createThrottledTerminalOutputNotify } from '../terminal/throttleOutputNotify.js';
import { bashCommand } from './bash.js';
import { disposeOwnedToolRegistrations, type OwnedToolRegistry } from './ownedToolRegistry.js';

export const DEFAULT_INTERACTIVE_PROMPT_PATTERNS: { name: string; regex: RegExp }[] = [
  { name: 'yn_confirm', regex: /\(y\/n\)\s*$/im },
  { name: 'approval', regex: /\[.*\]\s*\(.*approve.*\)/im },
  { name: 'question', regex: /\?\s*$/m },
  { name: 'password', regex: /password[:\s]*$/im },
  { name: 'shell_prompt', regex: /[$#>%]\s*$/m },
  { name: 'claude_tool', regex: /Do you want to proceed\?/im },
  { name: 'copilot_confirm', regex: /\(Y\)es.*\(N\)o/im },
];

export interface RegisterTerminalToolsOptions {
  backgroundTasks?: BackgroundTaskService;
  storage?: FullAgentStorage;
  nodeId?: string;
  askQuestion?: StartSessionOptions['askQuestion'];
  terminalWsNotify?: (method: string, parameters: unknown) => void;
  logger?: Pick<MemeLoopLogger, 'warn'>;
}

export interface NormalizedTerminalCommandRequest {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export const terminalStartSchema = {
  type: 'object',
  description: 'Start one command. With a task service, defaults to a background receipt (read .taskId). Otherwise waits. Mode is independent of waiting.',
  properties: {
    command: { type: 'string', minLength: 1, pattern: '\\S', description: 'Literal executable (no splitting), or Bash text only with shell:"bash".' },
    args: { type: 'array', items: { type: 'string' }, maxItems: 256, description: 'Literal argv. Use [] for an executable path with spaces. Not valid with shell.' },
    shell: { type: 'string', enum: ['bash'], description: 'Interpret command as Bash text. Omit for direct execution.' },
    env: { type: 'object', additionalProperties: { type: 'string' }, maxProperties: 128 },
    cwd: { type: 'string', minLength: 1 },
    background: backgroundOptionSchema,
    mode: { type: 'string', enum: ['interactive', 'service'] },
    label: { type: 'string', minLength: 1, maxLength: 256 },
    idleTimeoutMs: { type: 'integer', minimum: 1, maximum: 3_600_000 },
    timeoutMs: { type: 'integer', minimum: 0, maximum: 2_147_483_647, description: 'Stop the process tree after this deadline. Zero or omitted means no deadline.' },
    safeToRestart: { type: 'boolean', description: 'Only if the user explicitly authorizes replay and all argv are non-secret. Never applies to shell text or env overrides.' },
  },
  required: ['command'],
  additionalProperties: false,
} as const;

const foregroundTerminalStartSchema = {
  ...terminalStartSchema,
  description: 'Run a foreground command and wait for its result. This host has no background task service.',
  properties: {
    ...terminalStartSchema.properties,
    background: { type: 'boolean', enum: [false], default: false, description: 'Foreground only. Omit or pass false.' },
  },
} as const;

function validEnvironment(value: unknown): value is Record<string, string> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length <= 128 &&
    Object.entries(value).every(([name, v]) => name && !/[=\0]/u.test(name) && typeof v === 'string' && !v.includes('\0'));
}

function validArguments(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 256 && value.every(item => typeof item === 'string' && !item.includes('\0'));
}

export function normalizeTerminalCommandRequest(
  input: Record<string, unknown>,
): { ok: true; value: NormalizedTerminalCommandRequest } | { ok: false; error: string } {
  const { command, args, env, shell } = input;
  if (typeof command !== 'string' || !command.trim() || command.includes('\0')) return { ok: false, error: "Missing or invalid 'command'" };
  if (env !== undefined && !validEnvironment(env)) return { ok: false, error: "Invalid 'env'. Expected Record<string, string>" };
  if (shell !== undefined) {
    if (shell !== 'bash' || args !== undefined) return { ok: false, error: "Use shell:'bash' with command text and no args" };
    const bash = bashCommand(command, env);
    if (bash.error) return { ok: false, error: bash.error };
    return { ok: true, value: bash };
  }
  if (args !== undefined && !validArguments(args)) {
    return { ok: false, error: "Invalid 'args'. Expected string[]" };
  }
  if (args === undefined && /\s/u.test(command)) {
    return { ok: false, error: "Pass executable + args (even [] for paths with spaces), or shell:'bash' for shell text" };
  }
  return { ok: true, value: { command, args: [...(args ?? [])], env: env && { ...env } } };
}

function validateOptions(input: Record<string, unknown>): string | undefined {
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(terminalStartSchema.properties, key)) return `Unsupported terminal-start option: ${key}`;
  }
  if (input.mode !== undefined && input.mode !== 'interactive' && input.mode !== 'service') return 'Use background to control waiting; mode is interactive or service';
  if (input.cwd !== undefined && (typeof input.cwd !== 'string' || !input.cwd || input.cwd.includes('\0'))) return 'Invalid cwd';
  if (input.label !== undefined && (typeof input.label !== 'string' || !input.label.trim() || input.label.length > 256)) return 'Invalid label';
  if (input.safeToRestart !== undefined && typeof input.safeToRestart !== 'boolean') return 'Invalid safeToRestart';
  for (const key of ['idleTimeoutMs', 'timeoutMs'] as const) {
    const value = input[key];
    const { minimum, maximum } = terminalStartSchema.properties[key];
    if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum)) return `Invalid ${key}`;
  }
  return undefined;
}

function launch(
  manager: ITerminalSessionManager,
  options: RegisterTerminalToolsOptions,
  request: StartSessionOptions,
  bindResource?: (sessionId: string) => Promise<void>,
) {
  const { storage, terminalWsNotify, logger } = options;
  const nodeId = options.nodeId?.trim();
  if (storage && !nodeId) throw new Error('Terminal persistence requires a stable nodeId');
  return manager.start({
    ...request,
    async prepare(sessionId) {
      const sink = storage && nodeId ? await prepareTerminalSessionStorage(storage, nodeId, sessionId) : undefined;
      await bindResource?.(sessionId);
      if (!terminalWsNotify) return sink;
      const notify = createThrottledTerminalOutputNotify((method, payload) => {
        try {
          terminalWsNotify(method, payload);
        } catch {
          logger?.warn?.('Terminal output notification failed');
        }
      });
      return {
        async append(chunk) {
          notify.push(chunk);
          await sink?.append(chunk);
        },
        async finish(receipt) {
          notify.flush();
          await sink?.finish(receipt);
        },
      };
    },
  });
}

function terminalWork(manager: ITerminalSessionManager, options: RegisterTerminalToolsOptions, request: StartSessionOptions): BackgroundWork {
  return async ({ taskId, signal, bindResource }) => {
    const { sessionId } = await launch(manager, options, { ...request, signal, backgroundTaskId: taskId }, bindResource);
    try {
      return terminalReceiptToBackgroundResult(await manager.waitForCompletion(sessionId));
    } catch (error) {
      // Failed output writes can still leave a valid exit receipt. Never turn
      // unknown stop state or an absent receipt into an ordinary completion.
      if (!(error instanceof TerminalOutputPersistenceError) || !options.storage) throw error;
      const receipt = await readTerminalSessionReceipt(options.storage, sessionId);
      if (!receipt || receipt.outputComplete) throw error;
      return terminalReceiptToBackgroundResult(receipt);
    }
  };
}

// Opt-in is necessary, but does not authorize copying shell text, credentials,
// interpreter programs, or local environment. Hosts still recheck target policy.
function portableArgv({ command, args, cwd }: NonNullable<BackgroundTaskRecord['restart']>): boolean {
  return [command, ...args, cwd ?? ''].every(value =>
    value.length <= 256 &&
    !/(?:token|password|passwd|secret|credential|private[-_]?key|api[-_]?key|bearer|authorization|cookie|auth[-_]?key|github_pat_|gh[pousr]_|sk-|AKIA|-----BEGIN|[a-z0-9_-]{32}|[@=\r\n])/iu
      .test(value) &&
    !/^-(?:e|c|p|H|u|i|k|x|d|encodedcommand|-(?:eval|command|header|user|data|config|key|auth))$/iu.test(value)
  );
}

/** Called only after the target host checks ownership, capabilities and replay authorization. */
export function createTerminalRestartWork(
  manager: ITerminalSessionManager,
  options: RegisterTerminalToolsOptions,
  task: Readonly<BackgroundTaskRecord>,
): BackgroundWork | undefined {
  if (task.kind !== 'terminal' || !task.restart || task.state !== 'registered' || task.resourceId) return;
  if (!options.storage || !options.nodeId?.trim()) return;
  const { command, args, cwd } = task.restart;
  const normalized = normalizeTerminalCommandRequest({ command, args });
  if (!normalized.ok || !Array.isArray(args) || (cwd !== undefined && typeof cwd !== 'string') || !portableArgv(task.restart)) return;
  return terminalWork(manager, options, {
    ...normalized.value,
    cwd,
    mode: 'background',
    parentConversationId: task.conversationId,
    label: task.label,
  });
}

/** Only an owning task service can admit background work. Identity is never a model argument. */
export async function runTerminalStart(
  input: Record<string, unknown>,
  manager: ITerminalSessionManager,
  options: RegisterTerminalToolsOptions = {},
  signal?: AbortSignal,
  invocation?: ToolInvocationContext,
): Promise<unknown> {
  signal?.throwIfAborted();
  const error = validateOptions(input);
  if (error) return { error };
  const normalized = normalizeTerminalCommandRequest(input);
  if (!normalized.ok) return { error: normalized.error };
  const { backgroundTasks, storage } = options;
  const background = !backgroundTasks && input.background === undefined ? false : parseBackground(input.background);
  const nodeId = options.nodeId?.trim();
  if (storage && !nodeId) throw new Error('Terminal persistence requires a stable nodeId');
  const interactive = input.mode === 'interactive';
  const label = typeof input.label === 'string' ? input.label : input.shell ? 'Bash' : normalized.value.command;
  const request: StartSessionOptions = {
    ...normalized.value,
    cwd: input.cwd as string | undefined,
    label,
    mode: interactive ? 'interactive' : input.mode === 'service' ? 'service' : background ? 'background' : 'await',
    parentConversationId: invocation?.conversationId,
    idleTimeoutMs: (input.idleTimeoutMs as number | undefined) ?? (interactive ? 15_000 : undefined),
    timeoutMs: input.timeoutMs as number | undefined,
    promptPatterns: interactive ? DEFAULT_INTERACTIVE_PROMPT_PATTERNS : undefined,
    askQuestion: interactive ? options.askQuestion : undefined,
  };

  if (background) {
    if (!backgroundTasks) return { error: 'Terminal background execution requires a background task service' };
    if (!invocation?.conversationId) throw new Error('Terminal background tasks require an invoking conversation');
    if (!storage) throw new Error('Terminal background tasks require durable session storage');
    const { conversationId, runId, toolCallId } = invocation;
    const restart = { command: request.command, args: normalized.value.args, cwd: request.cwd };
    const canRestart = input.safeToRestart === true && !input.shell && !input.env && !interactive &&
      !request.timeoutMs && !request.idleTimeoutMs && portableArgv(restart);
    const receipt = await backgroundTasks.start({
      conversationId,
      runId,
      toolCallId,
      kind: 'terminal',
      label,
      background,
      signal,
      ...(canRestart ? { restart } : {}),
    }, terminalWork(manager, options, request));
    return { result: receipt };
  }

  const { sessionId } = await launch(manager, options, { ...request, signal });
  const terminalConversationId = `terminal:${sessionId}`;
  const detailReference = { type: 'terminal-session', sessionId, nodeId };
  const receipt = await manager.waitForCompletion(sessionId);
  signal?.throwIfAborted();
  const result = terminalReceiptToBackgroundResult(receipt);
  const chunks = manager.getChunksSince(sessionId);
  const tail = (stream: 'stdout' | 'stderr') => {
    let text = '';
    for (let index = chunks.length - 1; index >= 0 && text.length < 8000; index--) {
      if (chunks[index].stream === stream) text = chunks[index].data + text;
    }
    return text.slice(-8000);
  };
  return {
    ...result,
    sessionId,
    terminalConversationId,
    done: true,
    status: receipt.status,
    errorCode: receipt.errorCode,
    signal: receipt.signal,
    timedOut: receipt.timedOut ?? false,
    stdout: tail('stdout'),
    stderr: tail('stderr'),
    output: receipt.truncatedOutput,
    [MEMELOOP_STRUCTURED_TOOL_KEY]: { summary: result.summary, detailRef: { ...detailReference, exitCode: receipt.exitCode ?? undefined } },
  };
}

export async function runTerminalSignal(input: Record<string, unknown>, manager: ITerminalSessionManager) {
  const { sessionId, signal = 'SIGINT' } = input;
  if (!sessionId || typeof sessionId !== 'string') return { error: 'Missing sessionId' };
  if (signal !== 'SIGINT' && signal !== 'SIGTERM' && signal !== 'SIGKILL') return { error: 'Invalid signal (use SIGINT, SIGTERM, SIGKILL)' };
  await manager.signal(sessionId, signal);
  return { ok: true, sessionId, signal };
}

export async function runTerminalGetOutput(input: Record<string, unknown>, manager: ITerminalSessionManager) {
  const { sessionId, tailLines, tailChars } = input;
  if (!sessionId || typeof sessionId !== 'string') return { error: 'Missing sessionId' };
  return {
    sessionId,
    output: manager.getOutputText(sessionId, {
      tailLines: typeof tailLines === 'number' ? tailLines : undefined,
      tailChars: typeof tailChars === 'number' ? tailChars : undefined,
    }),
  };
}

const sessionId = { type: 'string', minLength: 1 };
const sessionSchema = {
  type: 'object',
  properties: { sessionId },
  required: ['sessionId'],
  additionalProperties: false,
} as const;
export const terminalListSchema = {
  description: 'List terminal sessions for the current conversation.',
  type: 'object',
  properties: {},
  additionalProperties: false,
} as const;
export const terminalRespondSchema = {
  description: 'Send a line of input to a terminal session.',
  ...sessionSchema,
  properties: { sessionId, input: { type: 'string', description: 'Line to send to stdin' } },
  required: ['sessionId', 'input'],
} as const;
export const terminalFollowSchema = {
  description: 'Wait for terminal session events from a sequence number.',
  ...sessionSchema,
  properties: {
    sessionId,
    fromSeq: { type: 'integer', minimum: 1 },
    untilExit: { type: 'boolean' },
    maxWaitMs: { type: 'integer', minimum: 0, description: 'Observer timeout, not a command deadline (default 30000, 0 unlimited)' },
  },
} as const;
export const terminalCancelSchema = {
  ...sessionSchema,
  description: 'Cancel a terminal session and its associated background task, if any.',
} as const;
export const terminalSignalSchema = {
  description: 'Send a signal to a terminal session.',
  ...sessionSchema,
  properties: { sessionId, signal: { type: 'string', enum: ['SIGINT', 'SIGTERM', 'SIGKILL'] } },
} as const;
export const terminalGetOutputSchema = {
  description: 'Read captured output from a terminal session.',
  ...sessionSchema,
  properties: {
    sessionId,
    tailLines: { type: 'integer', minimum: 1, maximum: 100_000 },
    tailChars: { type: 'integer', minimum: 1, maximum: 1_000_000 },
  },
} as const;

export function registerTerminalTools(
  registry: OwnedToolRegistry,
  manager: ITerminalSessionManager,
  options: RegisterTerminalToolsOptions = {},
): () => void {
  const cleanups: Array<() => boolean> = [];
  const registerSession = (
    name: string,
    schema: unknown,
    effect: 'read' | 'execute',
    action: (id: string, input: Record<string, unknown>, invocation?: ToolInvocationContext) => Promise<unknown>,
  ) => {
    cleanups.push(registry.registerOwnedTool(
      name,
      async (input, invocation) => {
        invocation?.signal?.throwIfAborted();
        const id = input.sessionId;
        if (!id || typeof id !== 'string') return { error: 'Missing sessionId' };
        const session = manager.get(id);
        if (!session || session.parentConversationId !== invocation?.conversationId) return { error: 'Session not found' };
        return action(id, input, invocation);
      },
      schema,
      effect,
    ));
  };
  try {
    cleanups.push(
      registry.registerOwnedTool(
        'terminal-start',
        (input, invocation) => runTerminalStart(input, manager, options, invocation?.signal, invocation),
        options.backgroundTasks ? terminalStartSchema : foregroundTerminalStartSchema,
        'execute',
      ),
    );
    cleanups.push(registry.registerOwnedTool(
      'terminal-list',
      async (_input, invocation) => ({
        sessions: (await manager.list()).filter(info => info.parentConversationId === invocation?.conversationId),
      }),
      terminalListSchema,
      'read',
    ));
    registerSession('terminal-respond', terminalRespondSchema, 'execute', async (id, { input }) => {
      if (typeof input !== 'string') return { error: 'Missing input' };
      await manager.respond(id, input);
      return { ok: true };
    });
    registerSession('terminal-follow', terminalFollowSchema, 'read', (id, input, invocation) =>
      manager.follow(id, {
        fromSeq: typeof input.fromSeq === 'number' ? input.fromSeq : 1,
        maxWaitMs: typeof input.maxWaitMs === 'number' ? input.maxWaitMs : 30_000,
        untilExit: input.untilExit === true,
        signal: invocation?.signal,
      }));
    registerSession('terminal-cancel', terminalCancelSchema, 'execute', async (id, _input, invocation) => {
      const taskId = manager.get(id)?.backgroundTaskId;
      if (taskId) {
        if (!options.backgroundTasks || !invocation) throw new Error('Task cancellation requires the owning background service');
        await options.backgroundTasks.cancel(invocation.conversationId, taskId);
      } else {
        await manager.cancel(id);
      }
      const status = manager.get(id)?.status;
      return { ok: status === 'killed' || status === 'exited' || status === 'failed', sessionId: id, finalStatus: status };
    });
    registerSession('terminal-signal', terminalSignalSchema, 'execute', (_id, input) => runTerminalSignal(input, manager));
    registerSession('terminal-get-output', terminalGetOutputSchema, 'read', (_id, input) => runTerminalGetOutput(input, manager));
  } catch (error) {
    disposeOwnedToolRegistrations(cleanups);
    throw error;
  }
  return () => {
    disposeOwnedToolRegistrations(cleanups);
  };
}
