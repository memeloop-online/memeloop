/**
 * Terminal tools for Agent: execute (start and wait/timeout), list sessions, respond (stdin).
 * Register with node ToolRegistry and pass ITerminalSessionManager.
 */

import type { FullAgentStorage, MemeLoopLogger } from 'memeloop';
import { MEMELOOP_STRUCTURED_TOOL_KEY } from 'memeloop';

import type { ITerminalSessionManager } from '../terminal/index.js';
import { prepareTerminalSessionStorage, wireTerminalOutputToStorage } from '../terminal/sessionStorage.js';
import { createThrottledTerminalOutputNotify } from '../terminal/throttleOutputNotify.js';
import type { TerminalSessionInfo } from '../terminal/types.js';
import { disposeOwnedToolRegistrations, type OwnedToolRegistry } from './ownedToolRegistry.js';

const EXECUTE_ID = 'terminal.execute';
const START_ID = 'terminal.start';
const LIST_ID = 'terminal.list';
const RESPOND_ID = 'terminal.respond';
const FOLLOW_ID = 'terminal.follow';
const CANCEL_ID = 'terminal.cancel';
const SIGNAL_ID = 'terminal.signal';
const GET_OUTPUT_ID = 'terminal.getOutput';

/** Plan §16.4.1 default `promptPatterns` for `mode: interactive`. */
export const DEFAULT_INTERACTIVE_PROMPT_PATTERNS: { name: string; regex: RegExp }[] = [
  { name: 'yn_confirm', regex: /\(y\/n\)\s*$|\(Y\/N\)\s*$/im },
  { name: 'approval', regex: /\[.*\]\s*\(.*approve.*\)/im },
  { name: 'question', regex: /\?\s*$/m },
  { name: 'password', regex: /password[:\s]*$/im },
  { name: 'shell_prompt', regex: /[$#>%]\s*$/m },
  { name: 'claude_tool', regex: /Do you want to proceed\?/im },
  { name: 'copilot_confirm', regex: /\(Y\)es.*\(N\)o/im },
];

export interface RegisterTerminalToolsOptions {
  /** When set, stream chunks into `terminal:<sessionId>` for pullTerminalSession. */
  storage?: FullAgentStorage;
  /** Message `originNodeId` and `DetailRef.nodeId` */
  nodeId?: string;
  /** Used when `terminal.start` runs with `mode: interactive`. */
  askQuestion?: (question: string, signal?: AbortSignal) => Promise<string>;
  /**
   * JSON-RPC WS：推送 `memeloop.terminal.output.delta`（`MEMELOOP_TERMINAL_OUTPUT_NOTIFICATION`，内部按 1s 节流合并）。
   * 与 `storage` 同时存在时，输出既落库也推送。
   */
  terminalWsNotify?: (method: string, parameters: unknown) => void;
  logger?: Pick<MemeLoopLogger, 'warn'>;
}

export interface NormalizedTerminalCommandRequest {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  commandLine: string;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value as Record<string, unknown>).every((item) => typeof item === 'string')
  );
}

export function normalizeTerminalCommandRequest(
  arguments_: Record<string, unknown>,
  source: 'terminal.start' | 'terminal.execute',
): { ok: true; value: NormalizedTerminalCommandRequest } | { ok: false; error: string } {
  const commandRaw = arguments_.command;
  if (typeof commandRaw !== 'string' || !commandRaw.trim()) {
    return {
      ok: false,
      error: source === 'terminal.start'
        ? "Missing 'command' for terminal.start"
        : "Missing or invalid 'command'. Example: { command: 'npm run build', timeoutMs?: 60000, cwd?: '.' }",
    };
  }

  const command = commandRaw.trim();

  const rawArguments = arguments_.args;
  if (rawArguments !== undefined && !isStringArray(rawArguments)) {
    return { ok: false, error: "Invalid 'args'. Expected string[]" };
  }

  const rawEnvironment = arguments_.env;
  if (rawEnvironment !== undefined && !isStringRecord(rawEnvironment)) {
    return { ok: false, error: "Invalid 'env'. Expected Record<string, string>" };
  }

  if (rawArguments !== undefined) {
    const explicitArguments = [...rawArguments];
    return {
      ok: true,
      value: {
        command,
        args: explicitArguments,
        env: rawEnvironment ? { ...rawEnvironment } : undefined,
        commandLine: [command, ...explicitArguments].join(' '),
      },
    };
  }

  const parts = command.split(/\s+/);
  const cmd = parts[0];
  const cmdArguments = parts.slice(1);

  return {
    ok: true,
    value: {
      command: cmd,
      args: cmdArguments.length ? cmdArguments : undefined,
      env: rawEnvironment ? { ...rawEnvironment } : undefined,
      commandLine: command,
    },
  };
}

export function registerTerminalTools(
  registry: OwnedToolRegistry,
  sessionManager: ITerminalSessionManager,
  options?: RegisterTerminalToolsOptions,
): () => void {
  const cleanups: Array<() => boolean> = [];
  try {
    cleanups.push(registry.registerOwnedTool(
      EXECUTE_ID,
      (arguments_: Record<string, unknown>, invocation?: { signal?: AbortSignal }) => executeImpl(arguments_, sessionManager, options, invocation?.signal),
      terminalExecuteSchema,
      'execute',
    ));
    cleanups.push(registry.registerOwnedTool(
      LIST_ID,
      (arguments_: Record<string, unknown>) => listImpl(arguments_, sessionManager),
      terminalListSchema,
      'read',
    ));
    cleanups.push(registry.registerOwnedTool(
      RESPOND_ID,
      (arguments_: Record<string, unknown>) => respondImpl(arguments_, sessionManager),
      terminalRespondSchema,
      'execute',
    ));
    cleanups.push(registry.registerOwnedTool(
      FOLLOW_ID,
      (arguments_: Record<string, unknown>, invocation?: { signal?: AbortSignal }) => followImpl(arguments_, sessionManager, invocation?.signal),
      terminalFollowSchema,
      'read',
    ));
    cleanups.push(registry.registerOwnedTool(
      CANCEL_ID,
      (arguments_: Record<string, unknown>) => cancelImpl(arguments_, sessionManager),
      terminalCancelSchema,
      'execute',
    ));
    cleanups.push(registry.registerOwnedTool(
      START_ID,
      (arguments_: Record<string, unknown>, invocation?: { signal?: AbortSignal }) => runTerminalStart(arguments_, sessionManager, options, invocation?.signal),
      terminalStartSchema,
      'execute',
    ));
    cleanups.push(registry.registerOwnedTool(
      SIGNAL_ID,
      (arguments_: Record<string, unknown>) => runTerminalSignal(arguments_, sessionManager),
      terminalSignalSchema,
      'execute',
    ));
    cleanups.push(registry.registerOwnedTool(
      GET_OUTPUT_ID,
      (arguments_: Record<string, unknown>) => runTerminalGetOutput(arguments_, sessionManager),
      terminalGetOutputSchema,
      'read',
    ));
  } catch (error) {
    disposeOwnedToolRegistrations(cleanups);
    throw error;
  }
  return () => {
    disposeOwnedToolRegistrations(cleanups);
  };
}

/** Shared by JSON-RPC `memeloop.terminal.start` and the `terminal.start` tool. */
export async function runTerminalStart(
  arguments_: Record<string, unknown>,
  manager: ITerminalSessionManager,
  options?: RegisterTerminalToolsOptions,
  signal?: AbortSignal,
): Promise<unknown> {
  signal?.throwIfAborted();
  const cwd = arguments_.cwd as string | undefined;
  const modeRaw = (arguments_.mode as string) ?? 'background';
  const mode = modeRaw === 'await' ||
      modeRaw === 'background' ||
      modeRaw === 'interactive' ||
      modeRaw === 'service'
    ? modeRaw
    : 'background';
  const parentConversationId = typeof arguments_.parentConversationId === 'string'
    ? arguments_.parentConversationId
    : undefined;
  const parentTurnId = typeof arguments_.parentTurnId === 'string'
    ? arguments_.parentTurnId.trim()
    : undefined;
  if (parentConversationId && !parentTurnId) {
    return { error: 'terminal.start requires parentTurnId with parentConversationId' };
  }
  const label = typeof arguments_.label === 'string' ? arguments_.label : undefined;
  const idleTimeoutMs = typeof arguments_.idleTimeoutMs === 'number' && arguments_.idleTimeoutMs > 0
    ? arguments_.idleTimeoutMs
    : mode === 'interactive'
    ? 15_000
    : mode === 'service'
    ? undefined
    : 15_000;

  const normalized = normalizeTerminalCommandRequest(arguments_, 'terminal.start');
  if (!normalized.ok) {
    return { error: normalized.error };
  }
  const { command, args: cmdArguments, env, commandLine } = normalized.value;

  const customPatterns = arguments_.promptPatterns as { name: string; regex: RegExp }[] | undefined;
  const promptPatterns = mode === 'interactive'
    ? Array.isArray(customPatterns) && customPatterns.length > 0
      ? customPatterns
      : DEFAULT_INTERACTIVE_PROMPT_PATTERNS
    : [{ name: 'generic', regex: /[?%]\s*$|>\s*$|:\s*$/m }];

  const storage = options?.storage;
  const nodeId = options?.nodeId?.trim();
  if (storage && !nodeId) {
    throw new Error('Terminal persistence requires a stable nodeId');
  }

  const { sessionId } = await manager.start({
    command,
    args: cmdArguments,
    cwd,
    env,
    mode,
    signal: mode === 'await' ? signal : undefined,
    parentConversationId,
    label,
    promptPatterns,
    idleTimeoutMs,
    askQuestion: mode === 'interactive' ? options?.askQuestion : undefined,
  });

  let unsubSessionComplete: (() => void) | undefined;

  if (storage) {
    if (!nodeId) throw new Error('Terminal persistence requires a stable nodeId');
    const stableNodeId = nodeId;
    const { terminalCid } = await prepareTerminalSessionStorage(storage, stableNodeId, sessionId);
    const throttled = typeof options?.terminalWsNotify === 'function'
      ? createThrottledTerminalOutputNotify(options.terminalWsNotify, 1000)
      : undefined;
    const wired = wireTerminalOutputToStorage(
      storage,
      stableNodeId,
      terminalCid,
      sessionId,
      manager,
      throttled
        ? (chunk) => {
          throttled.push(chunk);
        }
        : undefined,
    );

    if (parentConversationId && mode !== 'await') {
      if (!parentTurnId) throw new Error('Terminal parent persistence requires parentTurnId');
      unsubSessionComplete = manager.onSessionComplete(async (sid, info, truncatedOutput) => {
        if (sid !== sessionId) return;
        unsubSessionComplete?.();
        unsubSessionComplete = undefined;
        try {
          await appendTerminalCompleteToolMessageToParent(storage, {
            parentConversationId,
            turnId: parentTurnId,
            originNodeId: stableNodeId,
            mode,
            commandLine,
            sessionId,
            nodeId: stableNodeId,
            info,
            truncatedOutput,
          });
        } catch (error) {
          options?.logger?.warn?.(
            `terminal completion persistence failed for session '${sessionId}'`,
            error,
          );
        }
      });
    }

    const unsubStatus = manager.onStatusUpdate((status) => {
      if (status.sessionId !== sessionId) return;
      throttled?.flush();
      if (status.status !== 'running') {
        wired.unsubOutput();
        unsubStatus();
        unsubSessionComplete?.();
        unsubSessionComplete = undefined;
      }
    });
    const info = manager.get(sessionId);
    if (info?.status !== 'running') {
      throttled?.flush();
      wired.unsubOutput();
      unsubStatus();
      unsubSessionComplete?.();
      unsubSessionComplete = undefined;
    }
  }

  const detailReference = {
    type: 'terminal-session' as const,
    sessionId,
    nodeId,
  };

  const terminalConversationId = `terminal:${sessionId}`;

  const base = {
    sessionId,
    terminalConversationId,
    status: 'running' as const,
    mode,
    [MEMELOOP_STRUCTURED_TOOL_KEY]: {
      summary: mode === 'await'
        ? `[terminal.start await] ${commandLine}\nsessionId=${sessionId}`
        : `[terminal.start ${mode}] ${commandLine}\nsessionId=${sessionId}`,
      detailRef: detailReference,
      ...(mode === 'await' ? { awaitSessionId: sessionId } : {}),
    },
  };

  return base;
}

export async function runTerminalSignal(
  arguments_: Record<string, unknown>,
  manager: ITerminalSessionManager,
): Promise<unknown> {
  const sessionId = arguments_.sessionId as string | undefined;
  const sig = (arguments_.signal as string) ?? 'SIGINT';
  if (!sessionId) {
    return { error: 'Missing sessionId' };
  }
  const allowed = new Set(['SIGINT', 'SIGTERM', 'SIGKILL']);
  if (!allowed.has(sig)) {
    return { error: 'Invalid signal (use SIGINT, SIGTERM, SIGKILL)' };
  }
  await manager.signal(sessionId, sig as NodeJS.Signals);
  return { ok: true, sessionId, signal: sig };
}

export async function runTerminalGetOutput(
  arguments_: Record<string, unknown>,
  manager: ITerminalSessionManager,
): Promise<unknown> {
  const sessionId = arguments_.sessionId as string | undefined;
  if (!sessionId) {
    return { error: 'Missing sessionId' };
  }
  const tailLines = typeof arguments_.tailLines === 'number' ? arguments_.tailLines : undefined;
  const tailChars = typeof arguments_.tailChars === 'number' ? arguments_.tailChars : undefined;
  const text = manager.getOutputText(sessionId, { tailLines, tailChars });
  return { sessionId, output: text };
}

function terminalExecuteSummary(options: {
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}): string {
  const combined = options.stdout + (options.stderr ? `\n[stderr]\n${options.stderr}` : '');
  const tail = combined.length > 1200 ? combined.slice(-1200) : combined;
  let body = `[terminal.execute] ${options.command}\nexitCode: ${options.exitCode ?? 'null'}${options.timedOut ? '\ntimedOut: true' : ''}\n---\n${tail}`;
  if (body.length > 2000) body = body.slice(0, 1997) + '...';
  return body;
}

async function executeImpl(
  arguments_: Record<string, unknown>,
  manager: ITerminalSessionManager,
  options?: RegisterTerminalToolsOptions,
  signal?: AbortSignal,
): Promise<unknown> {
  signal?.throwIfAborted();
  const timeoutMs = (arguments_.timeoutMs as number) ?? (arguments_.waitMode === 'until-timeout' ? 60_000 : 0);
  const cwd = arguments_.cwd as string | undefined;
  const waitMode = arguments_.waitMode === 'until-exit' ||
      arguments_.waitMode === 'until-timeout' ||
      arguments_.waitMode === 'detached'
    ? arguments_.waitMode
    : 'until-timeout';
  const maxWaitMsRaw = arguments_.maxWaitMs as number | undefined;
  const maxWaitMs = typeof maxWaitMsRaw === 'number' ? maxWaitMsRaw : timeoutMs;
  const stream = arguments_.stream === true;

  const normalized = normalizeTerminalCommandRequest(arguments_, 'terminal.execute');
  if (!normalized.ok) {
    return { error: normalized.error };
  }
  const { command, args: cmdArguments, env, commandLine } = normalized.value;
  const storage = options?.storage;
  const nodeId = options?.nodeId?.trim();
  if (storage && !nodeId) {
    throw new Error('Terminal persistence requires a stable nodeId');
  }

  const { sessionId } = await manager.start({
    command,
    args: cmdArguments,
    cwd,
    env,
    signal: waitMode === 'until-timeout' ? signal : undefined,
    promptPatterns: [{ name: 'generic', regex: /[?%]\s*$|>\s*$|:\s*$/m }],
    idleTimeoutMs: timeoutMs > 0 ? Math.min(15_000, timeoutMs) : 15_000,
  });

  let persistQueue: Promise<void> = Promise.resolve();
  let unsubOutput: (() => void) | undefined;
  let unsubStatus: (() => void) | undefined;

  if (storage) {
    if (!nodeId) throw new Error('Terminal persistence requires a stable nodeId');
    const { terminalCid } = await prepareTerminalSessionStorage(storage, nodeId, sessionId);
    const wired = wireTerminalOutputToStorage(storage, nodeId, terminalCid, sessionId, manager);
    persistQueue = wired.persistQueue;
    unsubOutput = wired.unsubOutput;
    unsubStatus = manager.onStatusUpdate((status) => {
      if (status.sessionId !== sessionId) return;
      if (status.status !== 'running') {
        wired.unsubOutput();
        unsubStatus?.();
      }
    });
    const info = manager.get(sessionId);
    if (info?.status !== 'running') {
      wired.unsubOutput();
      unsubStatus?.();
    }
  }

  const structuredPayload = (
    exitCode: number | null,
    timedOut: boolean,
    stdout: string,
    stderr: string,
  ) => ({
    [MEMELOOP_STRUCTURED_TOOL_KEY]: {
      summary: terminalExecuteSummary({ command: commandLine, exitCode, timedOut, stdout, stderr }),
      ...(storage
        ? {
          detailRef: {
            type: 'terminal-session' as const,
            sessionId,
            nodeId,
            exitCode: exitCode ?? undefined,
          },
        }
        : {}),
    },
  });

  if (waitMode === 'detached') {
    return {
      sessionId,
      status: 'running',
      exitCode: null,
      timedOut: false,
      done: false,
      nextSeq: 1,
      chunks: [],
      ...structuredPayload(null, false, '', ''),
    };
  }

  try {
    const follow = await manager.follow(sessionId, {
      fromSeq: 1,
      // Returning on the first output chunk would treat normal progress as a timeout.
      untilExit: true,
      maxWaitMs,
      signal,
    });
    signal?.throwIfAborted();
    await persistQueue;
    const timedOut = waitMode === 'until-timeout' && !follow.done;
    if (timedOut) await manager.cancel(sessionId);
    const stdout = follow.chunks
      .filter((c) => c.stream === 'stdout')
      .map((c) => c.data)
      .join('');
    const stderr = follow.chunks
      .filter((c) => c.stream === 'stderr')
      .map((c) => c.data)
      .join('');
    return {
      sessionId,
      status: follow.status,
      exitCode: follow.exitCode,
      timedOut,
      done: follow.done,
      nextSeq: follow.nextSeq,
      chunks: stream ? follow.chunks : undefined,
      stdout,
      stderr,
      output: stdout + (stderr ? `\n[stderr]\n${stderr}` : ''),
      ...structuredPayload(follow.exitCode, timedOut, stdout, stderr),
    };
  } catch (error) {
    if (signal?.aborted) {
      await manager.cancel(sessionId);
      signal.throwIfAborted();
    }
    throw error;
  } finally {
    await persistQueue;
    unsubOutput?.();
    unsubStatus?.();
  }
}

async function listImpl(
  _arguments: Record<string, unknown>,
  manager: ITerminalSessionManager,
): Promise<unknown> {
  const list = await manager.list();
  return { sessions: list };
}

async function respondImpl(
  arguments_: Record<string, unknown>,
  manager: ITerminalSessionManager,
): Promise<unknown> {
  const sessionId = arguments_.sessionId as string | undefined;
  const input = arguments_.input as string | undefined;

  if (!sessionId || typeof input !== 'string') {
    return {
      error: "Missing sessionId or input. Example: { sessionId: 'uuid', input: 'yes' }",
    };
  }

  try {
    await manager.respond(sessionId, input);
    return { ok: true };
  } catch (error) {
    return { error: String(error) };
  }
}

async function followImpl(
  arguments_: Record<string, unknown>,
  manager: ITerminalSessionManager,
  signal?: AbortSignal,
): Promise<unknown> {
  signal?.throwIfAborted();
  const sessionId = arguments_.sessionId as string | undefined;
  if (!sessionId || typeof sessionId !== 'string') {
    return {
      error: "Missing sessionId. Example: { sessionId: 'uuid', fromSeq?: 1, untilExit?: true, maxWaitMs?: 30000 }",
    };
  }
  const fromSeq = typeof arguments_.fromSeq === 'number' ? arguments_.fromSeq : 1;
  const untilExit = arguments_.untilExit === true;
  const maxWaitMs = typeof arguments_.maxWaitMs === 'number' ? arguments_.maxWaitMs : 30_000;
  try {
    return await manager.follow(sessionId, { fromSeq, untilExit, maxWaitMs, signal });
  } catch (error) {
    signal?.throwIfAborted();
    return { error: String(error) };
  }
}

async function cancelImpl(
  arguments_: Record<string, unknown>,
  manager: ITerminalSessionManager,
): Promise<unknown> {
  const sessionId = arguments_.sessionId as string | undefined;
  if (!sessionId || typeof sessionId !== 'string') {
    return { error: "Missing sessionId. Example: { sessionId: 'uuid' }" };
  }
  await manager.cancel(sessionId);
  const info = manager.get(sessionId);
  return {
    ok: true,
    sessionId,
    finalStatus: info?.status ?? 'killed',
  };
}

/** 计划 §16.4 模式 C/D/E：进程退出时向父会话追加摘要 + detailRef（await 模式由 taskAgent 单独处理）。 */
async function appendTerminalCompleteToolMessageToParent(
  storage: FullAgentStorage,
  options: {
    parentConversationId: string;
    turnId: string;
    originNodeId: string;
    mode: 'background' | 'service' | 'interactive';
    commandLine: string;
    sessionId: string;
    nodeId: string;
    info: TerminalSessionInfo;
    truncatedOutput: string;
  },
): Promise<void> {
  const {
    parentConversationId,
    turnId,
    originNodeId,
    mode,
    commandLine,
    sessionId,
    nodeId,
    info,
    truncatedOutput,
  } = options;
  const tail = truncatedOutput.length > 1800 ? truncatedOutput.slice(-1800) : truncatedOutput;
  let header: string;
  if (mode === 'service') {
    header = `[Service process exited]\nCommand: ${commandLine}\nSession: ${sessionId}\nExit code: ${info.exitCode ?? 'null'}\nLong-running service stopped (unexpected).\n`;
  } else if (mode === 'interactive') {
    header = `[Interactive terminal completed]\nCommand: ${commandLine}\nSession: ${sessionId}\nExit code: ${info.exitCode ?? 'null'}\nOutput (truncated):\n`;
  } else {
    header = `[Background task completed]\nCommand: ${commandLine}\nSession: ${sessionId}\nExit code: ${info.exitCode ?? 'null'}\nOutput (truncated):\n`;
  }
  let content = header + tail;
  if (content.length > 2000) content = content.slice(0, 1997) + '...';
  if (!originNodeId.trim()) {
    throw new Error('Terminal completion persistence requires a stable originNodeId');
  }
  const messageId = `term-done-${sessionId}`;
  await storage.appendLocalEvent({
    kind: 'message',
    eventId: messageId,
    conversationId: parentConversationId,
    originNodeId,
    timestamp: Date.now(),
    message: {
      messageId,
      turnId,
      role: 'tool',
      content,
      parts: [{
        type: 'tool-result',
        toolName: 'terminal',
        result: content,
        detailRef: {
          type: 'terminal-session',
          sessionId,
          nodeId,
          exitCode: info.exitCode ?? undefined,
        },
      }],
      detailRef: {
        type: 'terminal-session',
        sessionId,
        nodeId,
        exitCode: info.exitCode ?? undefined,
      },
    },
  });
}

const terminalCommand = {
  type: 'string',
  minLength: 1,
  pattern: '\\S',
  description: 'Executable, not a shell expression. Without args, command is split on whitespace. Use explicit args for paths or arguments containing spaces.',
} as const;

export const terminalExecuteSchema = {
  type: 'object',
  properties: {
    command: terminalCommand,
    args: {
      type: 'array',
      items: { type: 'string' },
      description: 'Explicit argv array. When provided, command is executed directly without splitting the command string.',
    },
    env: {
      type: 'object',
      additionalProperties: { type: 'string' },
      description: 'Environment variable overrides merged with the current process environment.',
    },
    timeoutMs: {
      type: 'integer',
      minimum: 0,
      description: 'Optional command timeout in ms. Without a limit, wait for exit or cancellation; explicit until-timeout defaults to 60000.',
    },
    waitMode: { type: 'string', enum: ['until-exit', 'until-timeout', 'detached'] },
    maxWaitMs: { type: 'integer', minimum: 0, description: 'Overrides timeoutMs; 0 means no proactive timeout' },
    stream: { type: 'boolean', description: 'Include chunks array in response' },
    cwd: { type: 'string', description: 'Working directory' },
  },
  required: ['command'],
  additionalProperties: false,
} as const;

export const terminalListSchema = {
  type: 'object',
  properties: {},
  additionalProperties: false,
} as const;

export const terminalRespondSchema = {
  type: 'object',
  properties: {
    sessionId: { type: 'string', minLength: 1, description: 'Terminal session ID' },
    input: { type: 'string', description: 'Line to send to stdin' },
  },
  required: ['sessionId', 'input'],
  additionalProperties: false,
} as const;

export const terminalFollowSchema = {
  type: 'object',
  properties: {
    sessionId: { type: 'string', minLength: 1, description: 'Terminal session ID' },
    fromSeq: { type: 'integer', minimum: 1, description: 'Read chunks from this sequence (inclusive)' },
    untilExit: { type: 'boolean', description: 'Wait until process exits' },
    maxWaitMs: { type: 'integer', minimum: 0, description: 'Max wait time in milliseconds (default 30000, 0 means unlimited)' },
  },
  required: ['sessionId'],
  additionalProperties: false,
} as const;

export const terminalCancelSchema = {
  type: 'object',
  properties: {
    sessionId: { type: 'string', minLength: 1 },
  },
  required: ['sessionId'],
  additionalProperties: false,
} as const;

export const terminalStartSchema = {
  type: 'object',
  properties: {
    command: terminalCommand,
    args: { type: 'array', items: { type: 'string' }, maxItems: 256 },
    env: {
      type: 'object',
      additionalProperties: { type: 'string' },
      maxProperties: 128,
    },
    cwd: { type: 'string', minLength: 1 },
    mode: {
      type: 'string',
      enum: ['await', 'background', 'interactive', 'service'],
    },
    parentConversationId: { type: 'string', minLength: 1 },
    parentTurnId: { type: 'string', minLength: 1 },
    label: { type: 'string', minLength: 1, maxLength: 256 },
    idleTimeoutMs: { type: 'integer', minimum: 1, maximum: 3_600_000 },
  },
  required: ['command'],
  dependencies: { parentConversationId: ['parentTurnId'] },
  additionalProperties: false,
} as const;

export const terminalSignalSchema = {
  type: 'object',
  properties: {
    sessionId: { type: 'string', minLength: 1 },
    signal: { type: 'string', enum: ['SIGINT', 'SIGTERM', 'SIGKILL'] },
  },
  required: ['sessionId'],
  additionalProperties: false,
} as const;

export const terminalGetOutputSchema = {
  type: 'object',
  properties: {
    sessionId: { type: 'string', minLength: 1 },
    tailLines: { type: 'integer', minimum: 1, maximum: 100_000 },
    tailChars: { type: 'integer', minimum: 1, maximum: 1_000_000 },
  },
  required: ['sessionId'],
  additionalProperties: false,
} as const;
