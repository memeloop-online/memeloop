import type { BackgroundDelivery } from './agent-management/backgroundTasks.js';
import { assertBackgroundTurn, backgroundTurn, canDeliverBackground, snapshotBackgroundDelivery } from './backgroundDelivery.js';
import {
  assertCanonicalConversationEvent,
  buildCanonicalChatMessageParts,
  type ChatMessage,
  conversationEventToMessage,
  type ConversationMessageEvent,
  type ConversationMessagePayload,
  type ConversationTombstoneEvent,
  projectChatMessageParts,
} from './conversation/index.js';
import { ConversationRunQueue } from './conversationRunQueue.js';
import { isConversationModelProviderId } from './device-network/deviceModelWire.js';
import { canonicalJsonString, domainSeparatedCanonicalJsonBytes } from './encoding/canonicalJson.js';
import { type ResolvedAgentModelRoute, resolveExecutionModelRoute } from './llm/prepareModelRequest.js';

import { AgentProfileRegistry } from './agent/agentProfileRegistry.js';
import { type AgentModelConfig, resolveAgentModelConfig } from './agent/types.js';
import { prepareAgentExecutionModelRequest, type PreparedAgentExecutionModelRequest } from './loopAPI/agent-tool-loop/executionModelContext.js';
import { appendLocalMessageEvent, requireLocalNodeId } from './loopAPI/agent-tool-loop/localMessageEvent.js';
import { conversationToolGroups } from './loopAPI/agent-tool-loop/modelMessages.js';
import { AgentRunInterrupted } from './loopAPI/agent-tool-loop/toolCallRunner.js';
import { compactBeforeEdit } from './loopAPI/agent-tool-loop/workflowCompaction.js';
import { HookRegistry } from './loopAPI/hooks/registry.js';
import { workflowHostId } from './loopAPI/persona.js';
import { registerBuiltinLoops } from './loopAPI/plugins/builtinLoopsPlugin.js';
import { registerBuiltinToolPlugins } from './loopAPI/plugins/builtinToolsPlugin.js';
import {
  createAgentProfileRunner,
  createScriptRuntime,
  installRuntimePlugins,
  resolveAgentDefinition,
  resolveAgentLoopCapabilities,
  resolveDefinitionId,
} from './loopAPI/profileRunner.js';
import { LoopRegistryImpl } from './loopAPI/registry.js';
import { createScriptMessagePersistence } from './loopAPI/scriptMessagePersistence.js';
import type { AgentDefinition, AgentLoopGenerator, AgentLoopInput, AgentLoopStep, LoopScriptCheckpoint, WorkflowSettings } from './loopAPI/types.js';
import { workflowRunSettings } from './loopAPI/workflowCapabilities.js';
import type { ControlLeaseIdentity } from './orchestration/controlStore.js';
import { agentRunErrorFromUnknown, AgentRunFailure, AgentRunRequestConflictError, MemoryAgentRunStateStore } from './runState.js';
import type { AgentRunError, AgentRunExecutionLease, AgentRunRecord, AgentRunState, AgentRunStateStore } from './runState.js';
import { safeErrorMessageFromUnknown } from './safeError.js';
import {
  assertAtomicAgentRetryResult,
  type AtomicAgentRetryInput,
  createAtomicAgentRetryEventDrafts,
  createAtomicAgentRetryReplacementPayload,
  digestAtomicAgentRetryPayload,
  isAtomicAgentRetryStore,
  portableSha256Hex,
  type Sha256HexProvider,
} from './storage/atomicAgentRetry.js';
import { ToolApprovalBroker } from './tools/approval.js';
import { confirmBackgroundStop } from './tools/builtins/agentLoopOutput.js';
import { QuestionWaitBroker } from './tools/builtins/questionWaitRegistry.js';
import { RuntimeToolRegistry } from './tools/runtimeToolRegistry.js';
import { ToolSchemaRegistry } from './tools/schemaRegistry.js';
import type { WorkflowContext } from './types.js';
import { assertPendingAgentUserMessageWithinLimits, assertPendingConversationMessageWithinLimits } from './userMessageAdmission.js';

export interface CreateAgentOptions {
  definitionId: string;
  initialMessage?: string;
  /** Host-stable conversation identity. Reusing it opens the durable conversation idempotently. */
  conversationId?: string;
}

export interface ContinueConversationOptions {
  conversationId: string;
  /** Snapshot chosen by the sender, independent of the host executing this turn. */
  modelConfig?: AgentModelConfig;
  /** Caller-stable idempotency key. Local callers may omit it to create a new run. */
  requestId?: string;
  /** Authenticated caller identity. RPC hosts bind this to the verified peer. */
  requestPeerId?: string;
}

export interface SendMessageOptions extends ContinueConversationOptions {
  message: string;
  /** Optional one-shot ID from the effective workflow's sendModes. */
  sendMode?: string;
  definitionId?: string;
  userMessage?: AgentLoopInput['userMessage'];
  /** Caller-selected user-root turn identity; must equal the persisted user messageId. */
  turnId?: string;
}

/** Durable turn identity is the only retry input; content is loaded by the target host. */
export interface RetryTurnOptions extends ContinueConversationOptions {
  turnId: string;
  newTurnId: string;
  requestId: string;
  definitionId?: string;
}

export type MemeLoopRunState = AgentRunState;

export interface MemeLoopRunHandle {
  runId: string;
  conversationId: string;
  turnId: string;
  requestId: string;
  state: 'accepted';
}

export type MemeLoopRunStatus = Omit<AgentRunRecord, 'pendingSend'> & {
  /** Live only. Never persist stream parts, tool arguments or reasoning in a run record. */
  progress?: {
    phase: 'waiting' | 'generating' | 'tool';
    /** Provider-reported output usage for this model call, not an estimate or turn total. */
    outputTokens?: number;
  };
};

type RunProgress = NonNullable<MemeLoopRunStatus['progress']>;

function observeRunStep(previous: RunProgress | undefined, step: AgentLoopStep): RunProgress | undefined {
  const data = step.data;
  if (step.type === 'thinking' && data && typeof data === 'object' && 'status' in data) {
    if (data.status === 'calling-llm') return { phase: 'waiting' };
    if (data.status === 'executing-tools') return { ...previous, phase: 'tool' };
  }
  if (step.type !== 'message') return previous;
  if (typeof data === 'string') return data ? { phase: 'generating' } : previous;
  if (!data || typeof data !== 'object' || !('type' in data)) return previous;
  switch (data.type) {
    case 'text-delta':
    case 'reasoning-delta':
    case 'tool-input-start':
    case 'tool-input-delta':
    case 'tool-call':
    case 'structured-output':
      return previous?.phase === 'generating' ? previous : { phase: 'generating' };
    case 'usage':
      if ('outputTokens' in data && typeof data.outputTokens === 'number' && Number.isSafeInteger(data.outputTokens) && data.outputTokens >= 0) {
        return { phase: previous?.phase ?? 'generating', outputTokens: data.outputTokens };
      }
  }
  return previous;
}

export interface MemeLoopRetryTurnResult {
  handle: MemeLoopRunHandle;
  tombstone: ConversationTombstoneEvent;
  userEvent: ConversationMessageEvent;
}

export type MemeLoopRuntimeUpdate =
  | { type: 'created'; conversationId: string }
  | { type: 'message-queued'; conversationId: string; runId: string }
  | { type: 'agent-step'; conversationId: string; runId?: string; step: AgentLoopStep }
  | { type: 'checkpoint-accepted'; conversationId: string; runId?: string; checkpoint: LoopScriptCheckpoint }
  | { type: 'agent-done'; conversationId: string; runId?: string }
  | { type: 'agent-error'; conversationId: string; runId?: string; error: AgentRunError }
  | { type: 'cancelled'; conversationId: string; runId?: string };

type MemeLoopRuntimeUpdatePayload = MemeLoopRuntimeUpdate extends infer Update ? Update extends MemeLoopRuntimeUpdate ? Omit<Update, 'conversationId'> : never
  : never;

export interface CreateMemeLoopRuntimeOptions {
  /** Durable store required by production hosts. */
  runStateStore?: AgentRunStateStore;
  /** Explicit opt-in for unit tests and intentionally ephemeral embedders. */
  allowEphemeralRunState?: boolean;
  /** Injectable cryptographically-strong durable ID source (deterministic tests). */
  idFactory?: () => string;
  /** Cooperative shutdown deadline; primarily injectable for deterministic tests. */
  disposeTimeoutMs?: number;
  /** Duration of the fenced durable execution lease held while a run replays. */
  executionLeaseMs?: number;
  /**
   * Explicit plugin fallback for genuinely separate run/event stores.
   * First-party production hosts implement AtomicAgentRetryStore instead.
   */
  allowNonAtomicRetry?: boolean;
  /** Native hosts may inject a non-blocking platform SHA-256 implementation. */
  sha256Hex?: Sha256HexProvider;
}

/** A host-visible checkpoint after the durable store accepted it. */
export interface MemeLoopCheckpoint {
  conversationId: string;
  runId?: string;
  checkpoint: LoopScriptCheckpoint;
}

export interface WaitForCheckpointOptions {
  conversationId: string;
  runId?: string;
  checkpointId?: string;
  key?: string;
  /** Return only a checkpoint newer than this scoped checkpoint revision. */
  afterRevision?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Raised when a durable checkpoint belongs to a different script identity. */
export { LoopCheckpointIdentityMismatchError } from './loopAPI/scriptCheckpointRuntime.js';

export type MemeLoopRuntimeShutdownErrorCode = 'SHUTDOWN_FAILED' | 'SHUTDOWN_TIMEOUT';

/** Stable lifecycle failure raised after the runtime has forced local resource cleanup. */
export class MemeLoopRuntimeShutdownError extends Error {
  constructor(public readonly code: MemeLoopRuntimeShutdownErrorCode) {
    super(
      code === 'SHUTDOWN_TIMEOUT'
        ? 'MemeLoopRuntime shutdown timed out with active work'
        : 'MemeLoopRuntime shutdown failed',
    );
    this.name = 'MemeLoopRuntimeShutdownError';
  }
}

export interface MemeLoopRuntime {
  /** Compile with this runtime's installed tools and workflow, without sending or starting a turn. */
  preparePromptPreview(options: { conversationId: string; signal: AbortSignal; inputText?: string }): Promise<PreparedAgentExecutionModelRequest>;
  getConversationToolGroups(conversationId: string): Promise<string[]>;
  /** Serialize an idle handoff and the host configuration write against new sends. */
  compactBeforeEdit(options: { conversationId: string; definitionId: string; apply: () => Promise<void> }): Promise<void>;
  createAgent(options: CreateAgentOptions): Promise<{ conversationId: string }>;
  sendMessage(options: SendMessageOptions): Promise<MemeLoopRunHandle>;
  /** Local host only. True acknowledges durable admission, not model completion. */
  deliverBackgroundEvent(event: BackgroundDelivery): Promise<boolean>;
  /** Continue the latest persisted turn without appending a synthetic user message. */
  continueConversation(options: ContinueConversationOptions): Promise<MemeLoopRunHandle>;
  /** Indexed, durable, idempotent retry that never accepts caller-supplied message content. */
  retryTurn(options: RetryTurnOptions): Promise<MemeLoopRetryTurnResult>;
  getRunStatus(runId: string): Promise<MemeLoopRunStatus | undefined>;
  cancelRun(runId: string): Promise<boolean>;
  /** Abort and join this conversation's local execution before confirming a handoff. */
  cancelAgent(conversationId: string): Promise<void>;
  /** Wait until a matching checkpoint has been durably accepted by this runtime. */
  waitForCheckpoint(options: WaitForCheckpointOptions): Promise<MemeLoopCheckpoint>;
  /** Record that a host observer has consumed one accepted checkpoint. */
  ackCheckpoint(checkpoint: MemeLoopCheckpoint): boolean;
  /** Runtime-scoped nested-agent execution capability for trusted host adapters. */
  runChildAgent(
    input: Parameters<NonNullable<WorkflowContext['runChildAgent']>>[0],
  ): AgentLoopGenerator;
  /** Stop active work and release runtime-owned listeners, timers, and state. */
  dispose(): Promise<void>;
  subscribeToUpdates(
    conversationId: string,
    listener: (update: MemeLoopRuntimeUpdate) => void,
  ): () => void;
}

export {
  createAgentLoopRunner,
  type CreateAgentLoopRunnerOptions,
  createAgentLoopScriptRunner,
  createAgentProfileRunner,
  resolveAgentLoopCapabilities,
} from './loopAPI/profileRunner.js';

async function drainAgentLoop(
  createGenerator: () => AgentLoopGenerator | Promise<AgentLoopGenerator>,
  conversationId: string,
  notify: (
    conversationId: string,
    update: MemeLoopRuntimeUpdatePayload,
  ) => void,
  runId?: string,
  lifecycle?: {
    /** False means another durable transition (normally cancellation) won. */
    running(): boolean | Promise<boolean>;
    completed(): boolean | Promise<boolean>;
    failed(error: unknown): boolean | Promise<boolean>;
    /** False when another runtime has acquired this run's durable fence. */
    owned?(): boolean | Promise<boolean>;
    acceptStep?(step: AgentLoopStep): Promise<void>;
    opened?(iterator: AsyncIterator<AgentLoopStep>): void;
    closed?(): void;
  },
  logger?: Pick<NonNullable<WorkflowContext['logger']>, 'error'>,
): Promise<void> {
  try {
    if (lifecycle && (!(await lifecycle.owned?.() ?? true) || !(await lifecycle.running()))) return;
    const gen = await createGenerator();
    const iterator = gen[Symbol.asyncIterator]();
    lifecycle?.opened?.(iterator);
    for (;;) {
      if (lifecycle?.owned && !(await lifecycle.owned())) {
        await iterator.return?.();
        return;
      }
      const item = await iterator.next();
      if (lifecycle?.owned && !(await lifecycle.owned())) {
        await iterator.return?.();
        return;
      }
      if (item.done) break;
      const step = item.value;
      await lifecycle?.acceptStep?.(step);
      notify(conversationId, { type: 'agent-step', ...(runId ? { runId } : {}), step });
    }
    if (!lifecycle || await lifecycle.completed()) {
      notify(conversationId, { type: 'agent-done', ...(runId ? { runId } : {}) });
    }
  } catch (error) {
    const runError = agentRunErrorFromUnknown(error);
    const failed = !lifecycle || await lifecycle.failed(runError);
    safeLogLoopFailure(logger, {
      conversationId,
      ...(runId === undefined ? {} : { runId }),
      diagnosticId: runError.diagnosticId,
      errorType: safeErrorType(error),
      ...safeErrorStackFrames(error),
    });
    if (failed) {
      notify(conversationId, {
        type: 'agent-error',
        ...(runId ? { runId } : {}),
        error: runError,
      });
    }
  } finally {
    lifecycle?.closed?.();
  }
}

/**
 * Logs only stack frames: the first stack line commonly embeds untrusted error
 * text (provider payloads, prompts, or tokens) and must not leave the host.
 */
const MAX_DIAGNOSTIC_STACK_FRAMES = 6;
const MAX_DIAGNOSTIC_STACK_FRAME_BYTES = 256;
const MAX_DIAGNOSTIC_STACK_BYTES = 16 * 1024;
const STACK_LOCATION = /^\s*at\s+(?:.*?\s+\()?((?:node:|file:|\/|[A-Za-z]:\\)[^()\s]*:\d+:\d+)\)?\s*$/u;
const SAFE_ERROR_TYPES = new Set([
  'AbortError',
  'AggregateError',
  'Error',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
]);

function safeErrorType(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const descriptor = Object.getOwnPropertyDescriptor(error, 'name');
  const name: unknown = descriptor && 'value' in descriptor ? descriptor.value : undefined;
  return typeof name === 'string' && SAFE_ERROR_TYPES.has(name) ? name : 'Error';
}

function safeErrorStackFrames(error: unknown): { stackFrames?: string[] } {
  if (!(error instanceof Error)) return {};
  let stack: unknown;
  try {
    stack = error.stack;
  } catch {
    return {};
  }
  if (typeof stack !== 'string') return {};
  const frames = stack.slice(0, MAX_DIAGNOSTIC_STACK_BYTES).split('\n')
    .map(line => line.match(STACK_LOCATION)?.[1])
    .filter((location): location is string => location !== undefined && new TextEncoder().encode(location).byteLength <= MAX_DIAGNOSTIC_STACK_FRAME_BYTES)
    .slice(0, MAX_DIAGNOSTIC_STACK_FRAMES)
    .map(location => `at ${location}`);
  return frames.length === 0 ? {} : { stackFrames: frames };
}

function safeLogLoopFailure(
  logger: Pick<NonNullable<WorkflowContext['logger']>, 'error'> | undefined,
  metadata: Record<string, unknown>,
): void {
  try {
    logger?.error?.('MemeLoopRuntime agent loop failed', metadata);
  } catch {
    try {
      console.warn('MemeLoopRuntime agent loop diagnostic logger failed');
    } catch {
      return;
    }
  }
}

/** Detach the caller's selection before waiting for the conversation queue. */
function snapshotRunOptions<T extends ContinueConversationOptions>(options: T): T {
  return options.modelConfig
    ? { ...options, modelConfig: resolveAgentModelConfig({ definition: options }) }
    : options;
}

async function digestRunPayload(
  value: unknown,
  sha256Hex: Sha256HexProvider,
): Promise<string> {
  const bytes = domainSeparatedCanonicalJsonBytes('memeloop-run-payload-v1', value, {
    maxDepth: 64,
    maxNodes: 50_000,
    maxStringCodeUnits: 1_048_576,
    maxStringBytes: 1_048_576,
    maxBytes: 2 * 1_048_576,
  });
  return sha256Hex(bytes);
}

export function createMemeLoopRuntime(
  callerContext: WorkflowContext,
  options: CreateMemeLoopRuntimeOptions = {},
): MemeLoopRuntime {
  // Runtime-owned registries, brokers, and callbacks must never leak through
  // a caller-owned context reused by another runtime. An explicitly supplied
  // cancellation set is a host service and remains shared with that host.
  // Explicit host services (notably storage, network, model providers, and the
  // host tool registry) remain caller-owned and are never disposed here. Core
  // tools are installed into a runtime-local overlay over the host registry.
  const context: WorkflowContext = { ...callerContext };
  const MAX_TRACKED_RUNS = 1024;
  const MAX_TRACKED_CHECKPOINTS = 1024;
  const MAX_CHECKPOINT_WAITERS = 1024;
  const RUN_STATUS_TTL_MS = 24 * 60 * 60 * 1000;
  const disposeTimeoutMs = options.disposeTimeoutMs ?? 5_000;
  const executionLeaseMs = options.executionLeaseMs ?? 15_000;
  const allowNonAtomicRetry = options.allowNonAtomicRetry === true || options.allowEphemeralRunState === true;
  const sha256Hex = options.sha256Hex ?? callerContext.sha256Hex ?? portableSha256Hex;
  context.sha256Hex = sha256Hex;
  if (!Number.isSafeInteger(disposeTimeoutMs) || disposeTimeoutMs < 10 || disposeTimeoutMs > 60_000) {
    throw new Error('disposeTimeoutMs must be a safe integer between 10 and 60000');
  }
  if (!Number.isSafeInteger(executionLeaseMs) || executionLeaseMs < 100 || executionLeaseMs > 3_600_000) {
    throw new Error('executionLeaseMs must be a safe integer between 100 and 3600000');
  }
  const listeners = new Map<string, Set<(update: MemeLoopRuntimeUpdate) => void>>();
  const runs = new Map<string, AgentRunRecord>();
  const runWrites = new Map<string, Promise<void>>();
  const runProcesses = new Map<string, Promise<void>>();
  const retryPersistence = new Map<
    string,
    Promise<{
      tombstone: ConversationTombstoneEvent;
      userEvent: ConversationMessageEvent;
      persistedUserMessage: ChatMessage;
    }>
  >();
  const retryRequests = new Map<string, {
    fingerprint: string;
    promise: Promise<MemeLoopRetryTurnResult>;
  }>();
  const conversationRunQueues = new ConversationRunQueue();
  // A stop or a request for human input survives the active run's cleanup.
  const backgroundBlocked = new Set<string>();
  const deferredBackground = new Set<string>();
  const pendingBackgroundDrains = new Set<string>();
  const backgroundRetries = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingInterrupts = new Map<string, string>();
  let sendOrder = 0;
  const runWorkflowSettings = new Map<string, WorkflowSettings>();
  const runDrains = new Map<string, Promise<void>>();
  const runGenerators = new Map<string, AsyncIterator<AgentLoopStep>>();
  const runProgress = new Map<string, RunProgress>();
  const runProfiles = new Map<string, AgentDefinition>();
  const runModelRoutes = new Map<string, ResolvedAgentModelRoute>();
  const runAbortControllers = new Map<string, AbortController>();
  type Execution = {
    lease: AgentRunExecutionLease;
    fence?: ControlLeaseIdentity;
    expiresAt: number;
    timer?: ReturnType<typeof setTimeout>;
    renewal?: Promise<boolean>;
  };
  const executions = new Map<string, Execution>();
  const executionLost = new Error('Run execution lease lost');
  const acceptedCheckpoints = new Map<string, MemeLoopCheckpoint>();
  // Retain only a bounded idempotency window for acknowledgements. The key
  // includes the durable revision, so an acknowledgement of revision N never
  // suppresses N+1 for the same logical checkpoint.
  const acknowledgedCheckpoints = new Map<string, MemeLoopCheckpoint>();
  const checkpointWaiters = new Set<{
    options: WaitForCheckpointOptions;
    resolve: (checkpoint: MemeLoopCheckpoint) => void;
    reject: (reason: unknown) => void;
    cleanup: () => void;
  }>();
  const runCancellation = new Set(callerContext.runCancellation ?? []);
  let disposed = false;
  let shuttingDown = false;
  let disposePromise: Promise<void> | undefined;
  let activeOperations = 0;
  const pendingEdits = new Map<string, AbortController>();
  const operationDrainWaiters = new Set<() => void>();
  const configuredRunStateStore = options.runStateStore ?? context.runStateStore ??
    (options.allowEphemeralRunState ? new MemoryAgentRunStateStore() : undefined);
  if (!configuredRunStateStore) {
    throw new Error(
      'createMemeLoopRuntime requires a durable runStateStore ' +
        '(tests/ephemeral embedders may set allowEphemeralRunState)',
    );
  }
  const runStateStore: AgentRunStateStore = configuredRunStateStore;
  const idFactory = options.idFactory ?? (() => globalThis.crypto.randomUUID());
  const cancellation = callerContext.conversationCancellation ??= new Set<string>();
  const runtimeCancellationMarkers = new Set<string>();
  const localNodeId = requireLocalNodeId(context);
  context.conversationCancellation = cancellation;
  context.runCancellation = runCancellation;
  context.runStateStore ??= runStateStore;
  const checkpointFenceStore = context.loopCheckpoints?.checkpointFenceStore;

  function nextDurableId(prefix: 'conversation' | 'request' | 'run' | 'turn'): string {
    const value = idFactory().trim();
    if (
      value.length < 8 ||
      value.length > 128 ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value)
    ) {
      throw new Error('MemeLoopRuntime idFactory must return an 8-128 character UUID-like ID');
    }
    return `${prefix}:${value}`;
  }
  const localLoopRegistry = new LoopRegistryImpl();
  for (const loop of context.loopRegistry?.listLoops() ?? []) localLoopRegistry.registerLoop(loop);
  for (const profile of context.loopRegistry?.listProfiles() ?? []) {
    localLoopRegistry.registerProfile(profile);
  }
  for (const plugin of context.loopRegistry?.listPlugins() ?? []) localLoopRegistry.registerPlugin(plugin);
  context.loopRegistry = localLoopRegistry;
  const ownsHookRegistry = context.hooks === undefined || context.hooks instanceof HookRegistry;
  if (context.hooks instanceof HookRegistry) context.hooks = context.hooks.fork();
  const ownsToolSchemas = context.toolSchemas === undefined || context.toolSchemas instanceof ToolSchemaRegistry;
  if (context.toolSchemas instanceof ToolSchemaRegistry) context.toolSchemas = context.toolSchemas.fork();
  context.promptPlugins = new Map(
    context.promptPlugins ?? context.tools.getPromptPlugins?.() ?? [],
  );
  const ownsApprovalBroker = context.toolApprovals === undefined;
  const ownsQuestionWaits = context.questionWaits === undefined;
  const localAgentProfiles = new AgentProfileRegistry();
  for (const profile of context.agentProfiles?.listAgentProfiles() ?? []) {
    localAgentProfiles.replaceAgentProfile(profile);
  }
  context.hooks ??= new HookRegistry();
  context.toolSchemas ??= new ToolSchemaRegistry();
  context.runtimeId ??= `${localNodeId}:runtime:${nextDurableId('run')}`;
  const executionOwnerId = context.runtimeId;
  context.toolApprovals ??= new ToolApprovalBroker({
    runtimeId: context.runtimeId,
    onListenerError: (_error, request) =>
      context.logger?.warn?.(
        '[tool-approval] listener failed',
        { approvalId: request.approvalId, runId: request.runId, toolName: request.toolName },
      ),
  });
  context.questionWaits ??= new QuestionWaitBroker();
  context.agentProfiles = localAgentProfiles;
  const runtimeTools = new RuntimeToolRegistry(
    context.tools,
    context.promptPlugins,
    context.toolSchemas,
  );
  context.tools = runtimeTools;
  context.runChildAgent ??= runChildAgent;
  registerBuiltinLoops(localLoopRegistry);
  registerBuiltinToolPlugins(localLoopRegistry);
  const runtimePluginTarget: { [key: string]: unknown } = {
    ...context,
    toolRegistry: runtimeTools,
  };
  let disposeRuntimePlugins: () => void;
  try {
    disposeRuntimePlugins = installRuntimePlugins(localLoopRegistry, runtimePluginTarget);
  } catch (error) {
    try {
      localLoopRegistry.reset();
    } finally {
      runtimeTools.dispose();
      if (ownsApprovalBroker) context.toolApprovals?.dispose();
      if (ownsQuestionWaits) context.questionWaits?.dispose();
    }
    throw error;
  }

  const recovery = (async (): Promise<void> => {
    const interrupted = await runStateStore.listActive();
    const interruptTargets = new Map(interrupted.flatMap(record =>
      record.pendingSend?.delivery === 'interrupt' && record.pendingSend.targetRunId
        ? [[record.pendingSend.targetRunId, record] as const]
        : []
    ));
    interrupted.sort((left, right) =>
      Number(interruptTargets.has(right.runId)) - Number(interruptTargets.has(left.runId)) ||
      Number(right.state === 'running') - Number(left.state === 'running') ||
      Number(right.pendingSend?.delivery === 'interrupt') - Number(left.pendingSend?.delivery === 'interrupt') ||
      left.acceptedAt - right.acceptedAt || (left.pendingSend?.order ?? 0) - (right.pendingSend?.order ?? 0)
    );
    const now = Date.now();
    for (const record of interrupted) {
      sendOrder = Math.max(sendOrder, record.pendingSend?.order ?? 0);
      try {
        await context.backgroundTasks?.assertOwner(record.conversationId);
        if (await cancelInactiveGoalRecovery(record)) continue;
        const persisted = await context.storage.getMessageById?.(record.conversationId, record.turnId);
        if (persisted || (record.pendingSend && record.state !== 'running')) {
          const background = record.pendingSend?.backgroundDelivery;
          const root = persisted && background
            ? assertBackgroundTurn(persisted, background)
            : persisted
            ? assertRetryUserRoot(persisted, record.conversationId, record.turnId)
            : undefined;
          const { resolvedProfile, resolvedModelRoute } = await resolveRunExecution(
            record.conversationId,
            record.requestPeerId,
            record.definitionId,
            record.requestId,
            record.pendingSend?.modelConfig,
          );
          const interrupt = interruptTargets.get(record.runId);
          if (interrupt?.conversationId === record.conversationId) pendingInterrupts.set(record.runId, interrupt.runId);
          runs.set(record.runId, record);
          if (resolvedProfile) runProfiles.set(record.runId, resolvedProfile);
          if (resolvedModelRoute) runModelRoutes.set(record.runId, resolvedModelRoute);
          scheduleAcceptedRun({
            conversationId: record.conversationId,
            runId: record.runId,
            turnId: record.turnId,
            requestId: record.requestId,
            state: 'accepted',
          }, {
            conversationId: record.conversationId,
            message: record.pendingSend?.message ?? root!.content,
            userMessage: record.pendingSend?.userMessage,
          }, root);
          continue;
        }
      } catch (error) {
        context.logger?.warn?.(
          '[runtime] run recovery deferred',
          {
            runId: record.runId,
            conversationId: record.conversationId,
            error: safeErrorMessageFromUnknown(error, { fallback: 'run recovery deferred' }),
          },
        );
      }
      // Keep an active record durable when the user root is not locally
      // readable yet. A replicated event store can make it available later;
      // converting it to INTERRUPTED would permanently discard a resumable
      // checkpoint boundary.
      runs.set(record.runId, record);
      if (record.pendingSend?.backgroundDelivery) deferBackground(record);
    }
    await runStateStore.prune({
      finishedBefore: now - RUN_STATUS_TTL_MS,
      maxRecords: MAX_TRACKED_RUNS,
    });
  })();

  function assertActive(): void {
    if (disposed) throw new Error('MemeLoopRuntime has been disposed');
    if (shuttingDown) throw new Error('MemeLoopRuntime is shutting down');
  }

  async function withActiveOperation<T>(operation: () => Promise<T>): Promise<T> {
    assertActive();
    activeOperations += 1;
    try {
      return await operation();
    } finally {
      activeOperations -= 1;
      if (activeOperations === 0) {
        for (const resolve of [...operationDrainWaiters]) resolve();
        operationDrainWaiters.clear();
      }
    }
  }

  async function waitForActiveOperations(): Promise<void> {
    if (activeOperations === 0) return;
    await new Promise<void>(resolve => operationDrainWaiters.add(resolve));
  }

  async function waitForBackgroundWork(): Promise<void> {
    const pending = [
      ...runProcesses.values(),
      ...runDrains.values(),
      ...runWrites.values(),
    ];
    if (pending.length > 0) await Promise.allSettled(pending);
  }

  function loseRunExecution(execution: Execution, reason: string): false {
    const { runId } = execution.lease;
    if (executions.get(runId) !== execution) return false;
    clearTimeout(execution.timer);
    executions.delete(runId);
    // Only stop this executor. Cancellation is an unfenced user command and
    // would also terminate a successor that has already taken over.
    runAbortControllers.get(runId)?.abort(executionLost);
    void releaseCheckpointExecutionLease(runId, execution.fence);
    const run = runs.get(runId);
    if (run && !isTerminalState(run.state) && !runCancellation.has(runId)) {
      context.logger?.warn?.('[runtime] execution lease lost', { runId, reason });
      notify(run.conversationId, { type: 'agent-error', runId, error: agentRunErrorFromUnknown(executionLost) });
    }
    return false;
  }

  function scheduleExecutionLeaseRenewal(execution: Execution): void {
    clearTimeout(execution.timer);
    if (shuttingDown || disposed) return;
    const delay = execution.expiresAt - Date.now() - Math.ceil(2 * executionLeaseMs / 3);
    execution.timer = setTimeout(() => void renewRunExecution(execution), Math.max(0, delay));
  }

  // The timer and the generator gate must share one CAS against lease.expiresAt.
  function renewRunExecution(execution: Execution): Promise<boolean> {
    return execution.renewal ??= renewBoth(execution).finally(() => {
      delete execution.renewal;
    });
  }

  async function renewBoth(execution: Execution): Promise<boolean> {
    const { lease } = execution;
    const current = () => executions.get(lease.runId) === execution;
    clearTimeout(execution.timer);
    execution.timer = setTimeout(() => loseRunExecution(execution, 'expired'), execution.expiresAt - Date.now());
    const start = Date.now();
    let phase = execution.fence ? 'checkpoint' : 'run';
    for (let attempt = 0; current(); attempt++) {
      if (Date.now() >= execution.expiresAt) return loseRunExecution(execution, 'expired');
      try {
        if (phase === 'checkpoint') {
          execution.fence = await checkpointFenceStore!.renewCheckpointFence(execution.fence!, executionLeaseMs);
          if (!current()) return false;
          if (Date.now() >= execution.expiresAt) return loseRunExecution(execution, 'expired');
          phase = 'run';
        }
        const renewed = await runStateStore.renewExecution(lease, Date.now(), executionLeaseMs);
        if (!current()) return false;
        if (!renewed) return loseRunExecution(execution, 'run-stale');
        if (Date.now() >= Math.min(execution.expiresAt, renewed.expiresAt)) return loseRunExecution(execution, 'expired');
        execution.lease = renewed;
        execution.expiresAt = Math.min(start + executionLeaseMs, renewed.expiresAt);
        scheduleExecutionLeaseRenewal(execution);
        return true;
      } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
        const busy = code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED';
        if (!busy || attempt > 0 || !current() || Date.now() + 50 >= execution.expiresAt) {
          return loseRunExecution(execution, `${phase}:${busy || code === 'STALE_EPOCH' ? code : 'error'}`);
        }
        // Yield once for a contending writer. Never re-claim or replay work.
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    return false;
  }

  async function claimRunExecution(runId: string): Promise<boolean> {
    const existing = executions.get(runId);
    if (existing) return renewRunExecution(existing);
    // The checkpoint identity carries no expiry. Its TTL starts no earlier
    // than this call, potentially well before the run-state write completes.
    const deadline = Date.now() + executionLeaseMs;
    let checkpointFence: ControlLeaseIdentity | undefined;
    if (checkpointFenceStore) {
      try {
        // The ControlStore lease is claimed first because it is the
        // authoritative mutation-time fence for checkpoint resources.
        checkpointFence = await checkpointFenceStore.acquireCheckpointFence(
          runId,
          executionOwnerId,
          executionLeaseMs,
        );
      } catch {
        return false;
      }
    }
    const lease = await runStateStore.claimExecution(
      runId,
      executionOwnerId,
      Date.now(),
      executionLeaseMs,
    );
    if (!lease) {
      if (checkpointFence) {
        await checkpointFenceStore?.releaseCheckpointFence(checkpointFence).catch(() => undefined);
      }
      return false;
    }
    const execution = { lease, fence: checkpointFence, expiresAt: Math.min(deadline, lease.expiresAt) };
    executions.set(runId, execution);
    if (Date.now() >= execution.expiresAt) return loseRunExecution(execution, 'claim-expired');
    scheduleExecutionLeaseRenewal(execution);
    return true;
  }

  async function ownsRunExecution(runId: string): Promise<boolean> {
    const execution = executions.get(runId);
    if (!execution) return false;
    if (Date.now() >= execution.expiresAt) return loseRunExecution(execution, 'expired');
    if (execution.renewal) return execution.renewal;
    // The timer is the normal renewal path. This synchronous execution gate
    // closes the race before a generator advances into its next effect.
    if (execution.expiresAt - Date.now() > Math.floor(executionLeaseMs / 3)) return true;
    return renewRunExecution(execution);
  }

  /** Do not skip a fenced head on restart. The other owner may still be
   * draining it, or its last lease may simply not have expired yet. */
  async function acquireDispatch(runId: string): Promise<boolean> {
    const signal = runAbortControllers.get(runId)?.signal;
    while (!shuttingDown && !disposed && !signal?.aborted) {
      if (await claimRunExecution(runId)) return true;
      const run = await canonicalRun(runId);
      if (!run || isTerminalState(run.state) || signal?.aborted) return false;
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, Math.min(1_000, Math.floor(executionLeaseMs / 3)));
        signal?.addEventListener('abort', done, { once: true });
      });
    }
    return false;
  }

  async function releaseCheckpointExecutionLease(runId: string, fence?: ControlLeaseIdentity): Promise<void> {
    if (!fence || !checkpointFenceStore) return;
    await checkpointFenceStore.releaseCheckpointFence(fence).catch(() => {
      context.logger?.warn?.('[runtime] failed to release checkpoint execution lease', { runId });
    });
  }

  function releaseRunExecution(runId: string): void {
    const execution = executions.get(runId);
    if (!execution) return;
    clearTimeout(execution.timer);
    executions.delete(runId);
    // Release the mutation fence first: no checkpoint can commit after this
    // point, even while the ordinary run-state release is still in flight.
    void (async () => {
      await releaseCheckpointExecutionLease(runId, execution.fence);
      await runStateStore.releaseExecution(execution.lease).catch(() => {
        context.logger?.warn?.('[runtime] failed to release run execution lease', { runId });
      });
    })();
  }

  async function beforeShutdownDeadline<T>(
    operation: () => Promise<T>,
    deadline: number,
  ): Promise<T> {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new MemeLoopRuntimeShutdownError('SHUTDOWN_TIMEOUT');
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new MemeLoopRuntimeShutdownError('SHUTDOWN_TIMEOUT'));
          }, remainingMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  function forceLocalShutdownCleanup(): boolean {
    let failed = false;
    const cleanup = (operation: () => void): void => {
      try {
        operation();
      } catch {
        failed = true;
      }
    };
    for (const controller of runAbortControllers.values()) {
      cleanup(() => {
        controller.abort();
      });
    }
    if (ownsApprovalBroker) {
      cleanup(() => {
        context.toolApprovals?.dispose();
      });
    }
    if (ownsQuestionWaits) {
      cleanup(() => {
        context.questionWaits?.dispose();
      });
    }
    cleanup(disposeRuntimePlugins);
    cleanup(() => {
      context.loopRegistry?.reset();
    });
    cleanup(() => {
      runtimeTools.dispose();
    });
    const hooks = context.hooks;
    if (ownsHookRegistry && hooks instanceof HookRegistry) {
      cleanup(() => {
        hooks.clearHooks();
      });
    }
    if (ownsToolSchemas) cleanup(() => context.toolSchemas?.clear());
    cleanup(() => context.promptPlugins?.clear());
    cleanup(() => context.agentProfiles?.reset());
    listeners.clear();
    for (const conversationId of runtimeCancellationMarkers) cancellation.delete(conversationId);
    runtimeCancellationMarkers.clear();
    runCancellation.clear();
    runAbortControllers.clear();
    for (const runId of [...executions.keys()]) releaseRunExecution(runId);
    for (const waiter of checkpointWaiters) {
      cleanup(() => {
        waiter.cleanup();
      });
      cleanup(() => {
        waiter.reject(new Error('MemeLoopRuntime has been disposed'));
      });
    }
    checkpointWaiters.clear();
    acceptedCheckpoints.clear();
    acknowledgedCheckpoints.clear();
    runGenerators.clear();
    runProgress.clear();
    runProfiles.clear();
    runWorkflowSettings.clear();
    runModelRoutes.clear();
    runProcesses.clear();
    retryPersistence.clear();
    retryRequests.clear();
    runDrains.clear();
    runWrites.clear();
    conversationRunQueues.clear();
    backgroundBlocked.clear();
    deferredBackground.clear();
    pendingBackgroundDrains.clear();
    for (const timer of backgroundRetries.values()) clearTimeout(timer);
    backgroundRetries.clear();
    pendingInterrupts.clear();
    runs.clear();
    for (const resolve of operationDrainWaiters) cleanup(resolve);
    operationDrainWaiters.clear();
    return failed;
  }

  function notify(
    conversationId: string,
    update: MemeLoopRuntimeUpdatePayload,
  ) {
    if (shuttingDown || disposed) return;
    if (update.type === 'agent-step' && update.step.type === 'thinking') {
      const data = update.step.data;
      if (data && typeof data === 'object' && 'status' in data && (data.status === 'input-required' || data.status === 'cancelled')) {
        backgroundBlocked.add(conversationId);
      }
    }
    const set = listeners.get(conversationId);
    if (!set) return;
    const snapshot = [...set];
    const event = { ...update, conversationId } as MemeLoopRuntimeUpdate;
    for (const listener of snapshot) {
      try {
        listener(event);
      } catch {
        context.logger?.warn?.('MemeLoopRuntime update listener failed', {
          conversationId,
          updateType: event.type,
          ...('runId' in event && event.runId ? { runId: event.runId } : {}),
          ...(event.type === 'agent-error'
            ? {
              errorCode: event.error.code,
              ...('diagnosticId' in event.error && typeof event.error.diagnosticId === 'string'
                ? { diagnosticId: event.error.diagnosticId }
                : {}),
            }
            : {}),
        });
      }
    }
  }

  function checkpointNotificationKey(checkpoint: MemeLoopCheckpoint): string {
    const identity = checkpoint.checkpoint.identity;
    return JSON.stringify([
      checkpoint.conversationId,
      checkpoint.runId ?? '',
      identity.id,
      identity.scriptVersion,
      identity.profileId,
      identity.profileVersion,
      identity.scriptDigest,
      identity.apiVersion,
      identity.schemaVersion,
      identity.runId ?? '',
      checkpoint.checkpoint.key,
      checkpoint.checkpoint.revision,
    ]);
  }

  function checkpointMatches(
    checkpoint: MemeLoopCheckpoint,
    options: WaitForCheckpointOptions,
  ): boolean {
    return checkpoint.conversationId === options.conversationId &&
      (options.runId === undefined || checkpoint.runId === options.runId) &&
      (options.checkpointId === undefined || checkpoint.checkpoint.identity.id === options.checkpointId) &&
      (options.key === undefined || checkpoint.checkpoint.key === options.key) &&
      (options.afterRevision === undefined || checkpoint.checkpoint.revision > options.afterRevision);
  }

  function latestAcceptedCheckpoint(options: WaitForCheckpointOptions): MemeLoopCheckpoint | undefined {
    let latest: MemeLoopCheckpoint | undefined;
    for (const checkpoint of acceptedCheckpoints.values()) {
      if (
        checkpointMatches(checkpoint, options) &&
        (latest === undefined ||
          checkpoint.checkpoint.acceptedAt > latest.checkpoint.acceptedAt ||
          (checkpoint.checkpoint.acceptedAt === latest.checkpoint.acceptedAt &&
            checkpoint.checkpoint.revision > latest.checkpoint.revision))
      ) {
        latest = checkpoint;
      }
    }
    return latest;
  }

  function recordAcceptedCheckpoint(checkpoint: MemeLoopCheckpoint): void {
    const key = checkpointNotificationKey(checkpoint);
    // Recovery/retry can report the same already-acknowledged revision more
    // than once. It is not a new host observation.
    if (acknowledgedCheckpoints.has(key)) return;
    acceptedCheckpoints.set(key, checkpoint);
    while (acceptedCheckpoints.size > MAX_TRACKED_CHECKPOINTS) {
      const oldest = acceptedCheckpoints.keys().next().value;
      if (oldest === undefined) break;
      acceptedCheckpoints.delete(oldest);
    }
    notify(checkpoint.conversationId, {
      type: 'checkpoint-accepted',
      ...(checkpoint.runId ? { runId: checkpoint.runId } : {}),
      checkpoint: checkpoint.checkpoint,
    });
    for (const waiter of [...checkpointWaiters]) {
      if (!checkpointMatches(checkpoint, waiter.options)) continue;
      checkpointWaiters.delete(waiter);
      waiter.cleanup();
      waiter.resolve(checkpoint);
    }
  }

  function waitForCheckpoint(options: WaitForCheckpointOptions): Promise<MemeLoopCheckpoint> {
    if (
      options.afterRevision !== undefined &&
      (!Number.isSafeInteger(options.afterRevision) || options.afterRevision < 0)
    ) {
      return Promise.reject(new Error('checkpoint wait afterRevision must be a non-negative safe integer'));
    }
    const existing = latestAcceptedCheckpoint(options);
    if (existing) return Promise.resolve(existing);
    if (options.signal?.aborted) return Promise.reject(new Error('checkpoint wait cancelled'));
    if (
      options.timeoutMs !== undefined &&
      (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 3_600_000)
    ) {
      return Promise.reject(new Error('checkpoint wait timeoutMs must be a safe integer between 1 and 3600000'));
    }
    if (checkpointWaiters.size >= MAX_CHECKPOINT_WAITERS) {
      return Promise.reject(new Error(`MemeLoopRuntime has reached its ${MAX_CHECKPOINT_WAITERS} checkpoint-waiter limit`));
    }
    return new Promise<MemeLoopCheckpoint>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = (): void => {
        checkpointWaiters.delete(waiter);
        cleanup();
        reject(new Error('checkpoint wait cancelled'));
      };
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
      };
      const waiter = { options, resolve, reject, cleanup };
      checkpointWaiters.add(waiter);
      options.signal?.addEventListener('abort', onAbort, { once: true });
      if (options.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          checkpointWaiters.delete(waiter);
          cleanup();
          reject(new Error('checkpoint wait timed out'));
        }, options.timeoutMs);
      }
      // A checkpoint can be accepted between the initial lookup and waiter
      // registration only through another microtask; check once more before
      // returning control to the caller.
      const accepted = latestAcceptedCheckpoint(options);
      if (accepted) {
        checkpointWaiters.delete(waiter);
        cleanup();
        resolve(accepted);
      }
    });
  }

  function ackCheckpoint(checkpoint: MemeLoopCheckpoint): boolean {
    const key = checkpointNotificationKey(checkpoint);
    if (!acceptedCheckpoints.has(key) || acknowledgedCheckpoints.has(key)) return false;
    // The revision is part of the key.  Retiring this exact observation must
    // never erase a newer checkpoint for the same logical key, and makes
    // acknowledgement a real bounded-consumption operation rather than an
    // ever-growing side set.
    acceptedCheckpoints.delete(key);
    acknowledgedCheckpoints.set(key, checkpoint);
    while (acknowledgedCheckpoints.size > MAX_TRACKED_CHECKPOINTS) {
      const oldest = acknowledgedCheckpoints.keys().next().value;
      if (oldest === undefined) break;
      acknowledgedCheckpoints.delete(oldest);
    }
    return true;
  }

  function cleanupCheckpointsForRun(runId: string): void {
    for (const [key, checkpoint] of acceptedCheckpoints) {
      if (checkpoint.runId !== runId) continue;
      acceptedCheckpoints.delete(key);
    }
    for (const [key, checkpoint] of acknowledgedCheckpoints) {
      if (checkpoint.runId === runId) acknowledgedCheckpoints.delete(key);
    }
    for (const waiter of [...checkpointWaiters]) {
      if (waiter.options.runId !== runId) continue;
      checkpointWaiters.delete(waiter);
      waiter.cleanup();
      waiter.reject(new Error('run finished before the requested checkpoint was accepted'));
    }
  }

  function isTerminalState(state: AgentRunState): boolean {
    return state === 'completed' || state === 'failed' || state === 'cancelled';
  }

  function cleanupRunResources(runId: string): void {
    if (runProcesses.has(runId) || runDrains.has(runId)) return;
    const run = runs.get(runId);
    if (run && !isTerminalState(run.state)) return;
    cleanupCheckpointsForRun(runId);
    releaseRunExecution(runId);
    runCancellation.delete(runId);
    pendingInterrupts.delete(runId);
    deferredBackground.delete(runId);
    runAbortControllers.delete(runId);
    runGenerators.delete(runId);
    runProfiles.delete(runId);
    runWorkflowSettings.delete(runId);
    runModelRoutes.delete(runId);
    runWrites.delete(runId);
    if (run && !hasPendingConversationWork(run.conversationId)) {
      clearConversationCancellation(run.conversationId);
    }
  }

  function hasPendingConversationWork(conversationId: string): boolean {
    for (const pendingRunId of runProcesses.keys()) {
      if (runs.get(pendingRunId)?.conversationId === conversationId) return true;
    }
    for (const pendingRunId of runDrains.keys()) {
      if (runs.get(pendingRunId)?.conversationId === conversationId) return true;
    }
    for (const run of runs.values()) {
      if (run.conversationId === conversationId && !isTerminalState(run.state)) return true;
    }
    return false;
  }

  function markConversationCancelled(conversationId: string): void {
    runtimeCancellationMarkers.add(conversationId);
    cancellation.add(conversationId);
  }

  function clearConversationCancellation(conversationId: string): void {
    if (!runtimeCancellationMarkers.delete(conversationId)) return;
    cancellation.delete(conversationId);
  }

  async function canonicalRun(runId: string): Promise<AgentRunRecord | undefined> {
    const record = await runStateStore.get(runId);
    if (record) runs.set(runId, record);
    else runs.delete(runId);
    return record;
  }

  async function pruneRuns(now = Date.now()): Promise<void> {
    for (const [runId, run] of runs) {
      if (
        run.finishedAt !== undefined &&
        now - run.finishedAt > RUN_STATUS_TTL_MS
      ) {
        runs.delete(runId);
        cleanupRunResources(runId);
      }
    }
    while (runs.size >= MAX_TRACKED_RUNS) {
      const terminal = [...runs].find(([, run]) => run.state === 'completed' || run.state === 'failed' || run.state === 'cancelled');
      if (!terminal) {
        throw new Error(`MemeLoopRuntime has reached its ${MAX_TRACKED_RUNS} active-run limit`);
      }
      runs.delete(terminal[0]);
      cleanupRunResources(terminal[0]);
    }
    await runStateStore.prune({
      finishedBefore: now - RUN_STATUS_TTL_MS,
      maxRecords: MAX_TRACKED_RUNS - 1,
    });
  }

  interface RunCandidateInput {
    conversationId: string;
    definitionId: string;
    turnId: string;
    requestPeerId: string;
    requestId: string;
    payloadDigest: string;
    pendingSend?: AgentRunRecord['pendingSend'];
    retrySourceTurnId?: string;
  }

  async function createRunCandidate(input: RunCandidateInput): Promise<AgentRunRecord> {
    const now = Date.now();
    await pruneRuns(now);
    // Model preflight may have raced a handoff. Fence the final write as well as admission.
    await context.backgroundTasks?.assertOwner(input.conversationId);
    return {
      runId: nextDurableId('run'),
      ...input,
      state: 'accepted',
      acceptedAt: now,
      updatedAt: now,
    };
  }

  async function acceptRun(input: RunCandidateInput): Promise<{ handle: MemeLoopRunHandle; isNew: boolean }> {
    const candidate = await createRunCandidate(input);
    const persisted = await runStateStore.createOrGet(candidate);
    runs.set(persisted.runId, persisted);
    return {
      handle: {
        runId: persisted.runId,
        conversationId: persisted.conversationId,
        turnId: persisted.turnId,
        requestId: persisted.requestId,
        state: 'accepted',
      },
      isNew: persisted.runId === candidate.runId,
    };
  }

  async function persistRun(
    record: AgentRunRecord,
    expectedState: AgentRunState,
    executionLease?: AgentRunExecutionLease,
  ): Promise<boolean> {
    const previous = runWrites.get(record.runId) ?? Promise.resolve();
    let transitioned = false;
    const write = previous
      .catch(() => undefined)
      .then(async () => {
        transitioned = await runStateStore.transition(
          record.runId,
          [expectedState],
          record,
          executionLease === undefined ? undefined : { executionLease },
        );
      });
    runWrites.set(record.runId, write);
    try {
      await write;
    } finally {
      if (runWrites.get(record.runId) === write) runWrites.delete(record.runId);
    }
    return transitioned;
  }

  async function transitionRun(
    runId: string,
    state: MemeLoopRunState,
    error?: unknown,
  ): Promise<boolean> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const current = await canonicalRun(runId);
      if (!current) return false;
      if (isTerminalState(current.state)) return false;
      let executionLease: AgentRunExecutionLease | undefined;
      if (state !== 'cancelled') {
        if (!(await ownsRunExecution(runId))) return false;
        executionLease = executions.get(runId)?.lease;
        if (!executionLease) return false;
      }
      if (current.state === state) return true;
      const now = Date.now();
      const next: AgentRunRecord = {
        ...current,
        state,
        updatedAt: now,
        ...(state === 'running' && current.startedAt === undefined ? { startedAt: now } : {}),
        ...(isTerminalState(state) ? { finishedAt: now } : {}),
        ...(state === 'cancelled' ? { cancelRequestedAt: now } : {}),
        ...(error !== undefined ? { error: agentRunErrorFromUnknown(error) } : {}),
      };
      if (isTerminalState(state)) delete next.pendingSend;
      const transitioned = await persistRun(next, current.state, executionLease);
      if (transitioned) {
        runs.set(runId, next);
        return true;
      }
    }
    await canonicalRun(runId);
    return false;
  }

  /** Persisted goal controls take precedence over replaying their interrupted round. */
  async function cancelInactiveGoalRecovery(record: AgentRunRecord): Promise<boolean> {
    const goal = await context.goals?.get(record.conversationId);
    if (
      !goal || goal.executionNodeId !== record.requestPeerId ||
      goal.pendingRound?.requestId !== record.requestId
    ) return false;
    if (goal.status === 'active' && (await context.goals?.prepareRound?.(record.conversationId, record.requestId) ?? true)) return false;
    await transitionRun(record.runId, 'cancelled');
    return true;
  }

  function runAgentLoop(
    input: AgentLoopInput,
    profile: AgentDefinition | undefined,
    runId?: string,
  ): Promise<void> | null {
    const injectedRun = context.runAgentToolLoop;
    if (!injectedRun && !profile) return null;
    const output = createScriptMessagePersistence(context, input);
    const lifecycle = runId
      ? {
        owned: () => ownsRunExecution(runId),
        running: async () => transitionRun(runId, 'running'),
        acceptStep: (step: AgentLoopStep) => {
          const previous = runProgress.get(runId);
          const progress = observeRunStep(previous, step);
          if (progress && progress !== previous) runProgress.set(runId, progress);
          return output.accept(step);
        },
        completed: async () => {
          await output.flush();
          if (input.signal?.reason === executionLost) return false;
          if (shuttingDown || runCancellation.has(runId)) {
            await transitionRun(runId, 'cancelled');
            return false;
          }
          return transitionRun(runId, 'completed');
        },
        failed: async (error: unknown) => {
          await output.flush();
          if (input.signal?.reason === executionLost) return false;
          if (shuttingDown || runCancellation.has(runId)) {
            await transitionRun(runId, 'cancelled');
            return false;
          }
          return transitionRun(runId, 'failed', error);
        },
        opened: (iterator: AsyncIterator<AgentLoopStep>) => runGenerators.set(runId, iterator),
        closed: () => runGenerators.delete(runId),
      }
      : undefined;
    const runScriptState = new Map<string, unknown>();
    const task = (async (): Promise<void> => {
      try {
        await drainAgentLoop(
          async () => {
            if (injectedRun) return injectedRun(input);
            const run = await createAgentProfileRunner(
              context,
              profile!,
              createScriptRuntime(
                context,
                cancellation,
                runScriptState,
                input.conversationId,
                undefined,
                runId,
                runCancellation,
                undefined,
                undefined,
                (checkpoint, checkpointConversationId) => {
                  recordAcceptedCheckpoint({
                    conversationId: checkpointConversationId,
                    ...(runId ? { runId } : {}),
                    checkpoint,
                  });
                },
                runId === undefined ? undefined : executions.get(runId)?.lease.fencingEpoch,
                runId === undefined ? undefined : () => executions.get(runId)?.fence,
                output,
              ),
            );
            if (!run) throw new Error(`RUNNER_UNAVAILABLE:${workflowHostId(profile!)}`);
            return run(input);
          },
          input.conversationId,
          notify,
          runId,
          lifecycle,
          context.logger,
        );
      } catch (error) {
        const failed = runId ? await transitionRun(runId, 'failed', error).catch(() => false) : true;
        if (failed) {
          notify(input.conversationId, {
            type: 'agent-error',
            ...(runId ? { runId } : {}),
            error: agentRunErrorFromUnknown(error),
          });
        }
      } finally {
        if (runId) {
          runProgress.delete(runId);
          runDrains.delete(runId);
          cleanupRunResources(runId);
        }
      }
    })();
    if (runId) runDrains.set(runId, task);
    void task.catch(() => undefined);
    return task;
  }

  function prepareUserTurn(
    turnId: string,
    options: SendMessageOptions,
  ) {
    const host = options.userMessage;
    const messageId = host?.messageId ?? turnId;
    if (host?.originNodeId?.trim() && host.originNodeId.trim() !== localNodeId) {
      throw new Error('PendingLocalChatMessage.originNodeId must match the local event allocator');
    }
    const content = host?.content ?? options.message;
    const parts = buildCanonicalChatMessageParts({
      role: 'user',
      content,
      parts: host?.parts,
      reasoning_content: host?.reasoning_content,
      toolCalls: host?.toolCalls,
      attachments: host?.attachments,
      detailRef: host?.detailRef,
      metadata: host?.metadata,
    });
    const projection = projectChatMessageParts(parts);
    const payload: ConversationMessagePayload = {
      messageId,
      turnId: messageId,
      role: 'user',
      content,
      parts,
    };
    if (projection.toolCalls !== undefined) payload.toolCalls = projection.toolCalls;
    if (projection.attachments !== undefined) payload.attachments = projection.attachments;
    if (host?.detailRef !== undefined) payload.detailRef = host.detailRef;
    if (projection.reasoning_content !== undefined) payload.reasoning_content = projection.reasoning_content;
    if (host?.contentType !== undefined) payload.contentType = host.contentType;
    if (host?.hidden !== undefined) payload.hidden = host.hidden;
    if (host?.duration !== undefined) payload.duration = host.duration;
    if (host?.metadata !== undefined) payload.metadata = host.metadata;
    const draft = { conversationId: options.conversationId, timestamp: host?.timestamp ?? Date.now(), message: payload };
    assertPendingAgentUserMessageWithinLimits({ ...draft, originNodeId: localNodeId });
    return draft;
  }

  async function persistAcceptedUserTurn(
    handle: MemeLoopRunHandle,
    options: SendMessageOptions,
  ): Promise<ChatMessage | undefined> {
    const current = await canonicalRun(handle.runId);
    if (current?.state !== 'queued') return undefined;
    return appendLocalMessageEvent(context, prepareUserTurn(handle.turnId, options));
  }

  function supplementOptions(options: SendMessageOptions, targetRunId: string): SendMessageOptions {
    return {
      ...options,
      userMessage: {
        ...options.userMessage,
        metadata: { ...options.userMessage?.metadata, supplementToRunId: targetRunId },
      },
    };
  }

  /** A caller may reference an inbox/goal/branch root that already exists.
   * It may not silently replace a different draft with whatever owns its ID. */
  function assertMatchingUserRoot(root: ChatMessage, options: SendMessageOptions, targetRunId?: string): void {
    if (root.content !== options.message) throw new Error('send_turn_payload_conflict');
    const host = options.userMessage;
    if (!host) return;
    for (const key of ['content', 'parts', 'attachments', 'detailRef', 'metadata', 'toolCalls', 'reasoning_content', 'contentType', 'hidden', 'duration'] as const) {
      if (host[key] === undefined) continue;
      let actual = root[key];
      if (key === 'metadata' && targetRunId && root.metadata?.supplementToRunId === targetRunId) {
        const { supplementToRunId: _marker, ...original } = root.metadata;
        actual = original;
      }
      if (actual === undefined || canonicalJsonString(actual) !== canonicalJsonString(host[key])) throw new Error('send_turn_payload_conflict');
    }
  }

  async function processAcceptedRun(
    handle: MemeLoopRunHandle,
    options: SendMessageOptions,
    alreadyPersistedRoot?: ChatMessage,
    asSupplement = false,
  ): Promise<undefined | 'defer'> {
    let preserveOutbox = false;
    try {
      // Restore the entire queue before an interrupted loop can take supplements.
      await recovery;
      if (!(await acquireDispatch(handle.runId))) return;
      const accepted = await canonicalRun(handle.runId);
      // A handoff or human interaction may have started while this entry waited.
      // Leave its durable outbox intact; the previous owner must never consume it.
      preserveOutbox = true;
      await context.backgroundTasks?.assertOwner(handle.conversationId);
      const background = accepted?.pendingSend?.backgroundDelivery;
      if (background && !await backgroundAllowed(handle.conversationId)) {
        deferBackground(accepted);
        releaseRunExecution(handle.runId);
        return;
      }
      preserveOutbox = !!background;
      if (accepted?.state === 'accepted' && !(await claimAcceptedRun(handle.runId))) return;
      const queued = await canonicalRun(handle.runId);
      if (!queued || (queued.state !== 'queued' && queued.state !== 'running')) return;
      if (await cancelInactiveGoalRecovery(queued)) return;
      const profile = context.runAgentToolLoop ? undefined : runProfiles.get(handle.runId);
      if (!context.runAgentToolLoop && !profile) {
        throw new Error(`RUNNER_UNAVAILABLE:${queued.definitionId}`);
      }
      const existing = alreadyPersistedRoot ??
        await context.storage.getMessageById?.(handle.conversationId, handle.turnId);
      const targetRunId = queued.pendingSend?.delivery === 'supplement' ? queued.pendingSend.targetRunId : undefined;
      let persistedUserMessage: ChatMessage | undefined;
      if (background) {
        if (existing) assertBackgroundTurn(existing, background);
        else {
          if (queued.state !== 'queued') return;
          if ((await canonicalRun(handle.runId))?.state !== 'queued') return;
          const root = await appendLocalMessageEvent(context, { conversationId: handle.conversationId, message: backgroundTurn(background) });
          assertBackgroundTurn(root, background);
        }
        preserveOutbox = false;
      } else {
        if (existing && queued.pendingSend) assertMatchingUserRoot(existing, options, targetRunId);
        const deliveryOptions = asSupplement && targetRunId ? supplementOptions(options, targetRunId) : options;
        persistedUserMessage = existing
          ? assertRetryUserRoot(existing, handle.conversationId, handle.turnId)
          : await persistAcceptedUserTurn(handle, deliveryOptions);
        if (!persistedUserMessage) return;
      }
      const current = await canonicalRun(handle.runId);
      if (!current || (current.state !== 'queued' && current.state !== 'running')) return;
      // User messages must be their own canonical roots. Mark delivery on the
      // event itself so a crash between append and completion never resends it.
      if (targetRunId && persistedUserMessage?.metadata?.supplementToRunId === targetRunId) {
        const target = await canonicalRun(targetRunId);
        if (runCancellation.has(targetRunId) || target?.state === 'cancelled') {
          if (asSupplement) return 'defer';
        } else {
          if (await transitionRun(handle.runId, 'running') && await transitionRun(handle.runId, 'completed')) {
            notify(handle.conversationId, { type: 'agent-done', runId: handle.runId });
          }
          return;
        }
      }
      const signal = runAbortControllers.get(handle.runId)?.signal;
      const workflowSettings = runWorkflowSettings.get(handle.runId) ??
        (profile ? (await resolveWorkflow(profile, current.definitionId, current.conversationId)).settings : undefined);
      // An interrupt can arrive before the head has even acquired its lease.
      // Commit that acknowledged user event first, then skip its model call.
      const interruptedBy = pendingInterrupts.get(handle.runId);
      if (interruptedBy) {
        const interrupt = await runStateStore.get(interruptedBy);
        if (interrupt && !isTerminalState(interrupt.state)) {
          await cancelRunImpl(handle.runId);
          return;
        }
      }
      const route = runModelRoutes.get(handle.runId);
      if (!background) {
        backgroundBlocked.delete(handle.conversationId);
        kickBackground(handle.conversationId);
      }
      const drain = runAgentLoop(
        {
          conversationId: options.conversationId,
          message: options.message,
          ...(background ? { backgroundDelivery: background } : { persistedUserMessage }),
          runId: handle.runId,
          signal,
          modelRoute: route?.bindRun
            ? Object.freeze({ ...route, provider: route.bindRun({ conversationId: handle.conversationId, runId: handle.runId, requestPeerId: current.requestPeerId }) })
            : route,
          sendMode: current.pendingSend?.sendMode,
          compactFirst: current.pendingSend?.compactFirst,
          workflowSettings,
          takePendingInput: () => conversationRunQueues.takeSupplements(handle.conversationId, handle.runId, signal),
        },
        profile ?? undefined,
        handle.runId,
      );
      if (drain) {
        const canonical = await canonicalRun(handle.runId);
        if (canonical && !isTerminalState(canonical.state)) {
          notify(options.conversationId, { type: 'message-queued', runId: handle.runId });
        }
        await drain;
        return;
      }

      throw new Error(`RUNNER_UNAVAILABLE:${current.definitionId}`);
    } catch (error) {
      if (preserveOutbox) {
        deferBackground(runs.get(handle.runId));
        releaseRunExecution(handle.runId);
        context.logger?.warn?.('[runtime] dispatch deferred', { runId: handle.runId, conversationId: handle.conversationId });
        return;
      }
      const failed = await transitionRun(handle.runId, 'failed', error).catch(() => false);
      if (failed) {
        notify(options.conversationId, {
          type: 'agent-error',
          runId: handle.runId,
          error: agentRunErrorFromUnknown(error),
        });
      }
      return undefined;
    }
  }

  async function claimAcceptedRun(runId: string): Promise<boolean> {
    if (!(await ownsRunExecution(runId))) return false;
    const current = await canonicalRun(runId);
    if (!current || current.state !== 'accepted') return false;
    const now = Date.now();
    const queued: AgentRunRecord = {
      ...current,
      state: 'queued',
      updatedAt: now,
    };
    const claimed = await persistRun(queued, 'accepted', executions.get(runId)?.lease);
    if (claimed) runs.set(runId, queued);
    else await canonicalRun(runId);
    return claimed;
  }

  function preserveOnShutdown(run: AgentRunRecord): boolean {
    // A failed append leaves a queued background outbox with no execution lease.
    // The same applies to records this node was fenced out of during recovery.
    return !executions.has(run.runId) && (
      runAbortControllers.get(run.runId)?.signal.reason === executionLost ||
      (run.state === 'accepted' && !!run.pendingSend) || !!run.pendingSend?.backgroundDelivery ||
      (!!context.backgroundTasks && !runProcesses.has(run.runId))
    );
  }

  function scheduleAcceptedRun(
    handle: MemeLoopRunHandle,
    options: SendMessageOptions,
    alreadyPersistedRoot?: ChatMessage,
  ): void {
    if (runProcesses.has(handle.runId) || runDrains.has(handle.runId)) return;
    runAbortControllers.set(handle.runId, new AbortController());
    const pending = runs.get(handle.runId)?.pendingSend;
    const task = conversationRunQueues.enqueue(handle.conversationId, handle.runId, {
      priority: pending?.delivery === 'interrupt',
      supplementTo: pending?.delivery === 'supplement' ? pending.targetRunId : undefined,
    }, asSupplement => processAcceptedRun(handle, options, alreadyPersistedRoot, asSupplement));
    runProcesses.set(handle.runId, task);
    void task.finally(() => {
      runProcesses.delete(handle.runId);
      cleanupRunResources(handle.runId);
    }).catch(() => undefined);
  }

  async function resolveRunExecution(
    conversationId: string,
    requestPeerId: string,
    explicitDefinitionId?: string,
    requestId?: string,
    modelConfig?: AgentModelConfig,
  ): Promise<{
    definitionId: string;
    resolvedProfile: AgentDefinition | undefined;
    resolvedModelRoute: ResolvedAgentModelRoute | undefined;
    goalRound: boolean;
  }> {
    const definitionId = await resolveDefinitionId(
      context,
      conversationId,
      explicitDefinitionId,
    );
    let resolvedProfile = context.runAgentToolLoop
      ? undefined
      : await resolveAgentDefinition(context, definitionId, { conversationId });
    const goal = requestId ? await context.goals?.get(conversationId) : undefined;
    if (resolvedProfile && goal?.status === 'active' && goal.pendingRound && goal.pendingRound.requestId === requestId) {
      if (context.goals?.prepareRound && !await context.goals.prepareRound(conversationId, requestId)) {
        throw new Error('goal_workflow_unsupported');
      }
      resolvedProfile = {
        ...resolvedProfile,
        toolPolicy: { ...resolvedProfile.toolPolicy, allowedTools: [...new Set([...(resolvedProfile.toolPolicy?.allowedTools ?? []), 'goal'])] },
        extensions: [...(resolvedProfile.extensions ?? []).filter(plugin => plugin.id !== 'builtin:goal'), { id: 'builtin:goal' }],
      };
    }
    if (!context.runAgentToolLoop && !resolvedProfile) {
      throw new Error(`RUNNER_UNAVAILABLE:${definitionId}`);
    }
    let resolvedModelRoute: ResolvedAgentModelRoute | undefined;
    if (modelConfig && resolvedProfile) resolvedProfile = { ...resolvedProfile, modelConfig };
    if (resolvedProfile || modelConfig) {
      // A remote caller cannot borrow another controller's Wiki route, even via a saved profile.
      const selection = modelConfig ?? resolvedProfile?.modelConfig;
      if (
        selection && isConversationModelProviderId(selection.providerId) &&
        (selection.ownerPeerId !== requestPeerId || (!modelConfig && requestPeerId !== context.localNodeId))
      ) {
        throw new Error('conversation_model_requester_mismatch');
      }
      resolvedModelRoute = await resolveExecutionModelRoute(context, resolvedProfile ?? { modelConfig }, conversationId);
      if (!selection && isConversationModelProviderId(resolvedModelRoute.providerId)) throw new Error('conversation_model_selection_required');
      // A peer route was resolved against its owner's live directory, not this host's accounts.
      const preflightError = resolvedModelRoute.remote ? undefined : await context.preflightAgentRun?.({
        conversationId,
        definitionId,
        providerId: resolvedModelRoute.providerId,
        modelId: resolvedModelRoute.modelId,
        wireModelId: resolvedModelRoute.wireModelId,
        apiMode: resolvedModelRoute.apiMode,
      });
      if (preflightError) throw new AgentRunFailure(preflightError);
    }
    return {
      definitionId,
      resolvedProfile: resolvedProfile ?? undefined,
      resolvedModelRoute,
      goalRound: !!requestId && goal?.pendingRound?.requestId === requestId,
    };
  }

  async function resolveWorkflow(profile: AgentDefinition, definitionId: string, conversationId: string) {
    const capabilities = await resolveAgentLoopCapabilities(context, { definitionId, conversationId }, profile);
    const settings = await workflowRunSettings(capabilities, profile, context.getWorkflowSettings);
    return { modes: capabilities.sendModes, settings };
  }

  async function continueConversationImpl(options: ContinueConversationOptions): Promise<MemeLoopRunHandle> {
    await recovery;
    await context.backgroundTasks?.assertOwner(options.conversationId);
    const requestPeerId = options.requestPeerId?.trim() || requireLocalNodeId(context);
    const existing = options.requestId ? await runStateStore.getByRequest(requestPeerId, options.requestId) : undefined;
    if (existing && existing.conversationId !== options.conversationId) throw new Error('conversation_continue_conflict');
    const active = await runStateStore.listActive();
    if (active.some(run => run.conversationId === options.conversationId && run.runId !== existing?.runId)) throw new Error('conversation_continue_busy');
    const page = await context.storage.getMessagePage(options.conversationId, { limit: 1, maxBytes: 262144 });
    if (page.reset || !page.items.length) throw new Error('conversation_continue_unavailable');
    const latest = page.items[0];
    if (!existing && (latest.role === 'user' || latest.hidden)) throw new Error('conversation_continue_unavailable');
    const turnId = existing?.turnId ?? latest.turnId;
    const root = assertRetryUserRoot(await context.storage.getMessageById?.(options.conversationId, turnId) ?? null, options.conversationId, turnId);
    return admitMessage({
      ...options,
      turnId: root.turnId,
      message: root.content,
      userMessage: root,
    }, 'continue');
  }

  function sendMessageImpl(options: SendMessageOptions): Promise<MemeLoopRunHandle> {
    return conversationRunQueues.admit(options.conversationId, () => admitMessage(options));
  }

  async function backgroundAllowed(conversationId: string): Promise<boolean> {
    return await canDeliverBackground(context, conversationId, localNodeId) &&
      !backgroundBlocked.has(conversationId) && !shuttingDown && !disposed;
  }

  function deferBackground(run?: AgentRunRecord): void {
    if (!run?.pendingSend?.backgroundDelivery) return;
    deferredBackground.add(run.runId);
    scheduleBackgroundRetry(run.conversationId);
  }

  // Storage/ownership changes do not necessarily produce a runtime update.
  // Back off while paused; explicit stops and human waits require a new turn.
  function scheduleBackgroundRetry(conversationId: string, delay = 250): void {
    if (disposed || shuttingDown || backgroundBlocked.has(conversationId) || backgroundRetries.has(conversationId)) return;
    const timer = setTimeout(() => {
      backgroundRetries.delete(conversationId);
      kickBackground(conversationId, Math.min(delay * 2, 10_000));
    }, delay);
    if (typeof timer === 'object') timer.unref?.();
    backgroundRetries.set(conversationId, timer);
  }

  function kickBackground(conversationId: string, retryDelay = 250): void {
    if (disposed || shuttingDown || backgroundBlocked.has(conversationId)) return;
    const ids = [...deferredBackground].filter(id => runs.get(id)?.conversationId === conversationId);
    if (!ids.length && !pendingBackgroundDrains.has(conversationId)) return;
    void withActiveOperation(async () => {
      await recovery;
      await context.backgroundTasks?.assertOwner(conversationId);
      if (!await backgroundAllowed(conversationId)) {
        scheduleBackgroundRetry(conversationId, retryDelay);
        return;
      }
      await conversationRunQueues.admit(conversationId, async () => {
        for (const id of ids) {
          if (!deferredBackground.has(id) || runProcesses.has(id)) continue;
          const entry = await canonicalRun(id);
          if (!entry?.pendingSend?.backgroundDelivery || isTerminalState(entry.state)) {
            deferredBackground.delete(id);
            continue;
          }
          // Startup may have been fenced before the profile and route were resolved.
          if (!context.runAgentToolLoop && !runProfiles.has(id)) {
            const { resolvedProfile, resolvedModelRoute } = await resolveRunExecution(
              conversationId,
              entry.requestPeerId,
              entry.definitionId,
              entry.requestId,
              entry.pendingSend.modelConfig,
            );
            if (resolvedProfile) runProfiles.set(id, resolvedProfile);
            if (resolvedModelRoute) runModelRoutes.set(id, resolvedModelRoute);
          }
          if (shuttingDown || disposed || backgroundBlocked.has(conversationId)) return;
          scheduleAcceptedRun({ ...entry, state: 'accepted' }, { conversationId, message: entry.pendingSend.message });
          deferredBackground.delete(id);
        }
      });
      // drain() calls back into admission; never hold the admission lock across it.
      if (pendingBackgroundDrains.delete(conversationId)) {
        try {
          await context.backgroundTasks?.drain(conversationId);
        } catch (error) {
          pendingBackgroundDrains.add(conversationId);
          throw error;
        }
      }
    }).catch(() => {
      scheduleBackgroundRetry(conversationId, retryDelay);
    });
  }

  async function admitBackgroundEvent(event: BackgroundDelivery): Promise<boolean> {
    await recovery;
    const { conversationId, occurrenceId } = event;
    await context.backgroundTasks?.assertOwner(conversationId);
    if (!context.storage.getMessageById) return false;
    if (!await backgroundAllowed(conversationId)) {
      if (context.backgroundTasks) {
        pendingBackgroundDrains.add(conversationId);
        scheduleBackgroundRetry(conversationId);
      }
      return false;
    }
    // Run records expire. The immutable occurrence is also a receipt across pruning and handoff.
    const root = await context.storage.getMessageById(conversationId, occurrenceId);
    if (root) {
      assertBackgroundTurn(root, event);
      return true;
    }
    const message = backgroundTurn(event);
    assertPendingConversationMessageWithinLimits({ conversationId, originNodeId: localNodeId, timestamp: Date.now(), message });
    await admitMessage({ conversationId, requestId: occurrenceId, turnId: occurrenceId, message: message.content }, event);
    return true;
  }

  async function admitMessage(options: SendMessageOptions, source?: 'continue' | BackgroundDelivery): Promise<MemeLoopRunHandle> {
    await recovery;
    await context.backgroundTasks?.assertOwner(options.conversationId);
    const continuation = source === 'continue';
    const background = typeof source === 'object' ? source : undefined;
    const requestPeerId = options.requestPeerId?.trim() || requireLocalNodeId(context);
    const requestId = options.requestId?.trim() ||
      nextDurableId('request');
    const prior = options.requestId ? await runStateStore.getByRequest(requestPeerId, requestId) : undefined;
    const proposedTurnId = options.turnId?.trim() || options.userMessage?.turnId?.trim() || options.userMessage?.messageId?.trim() ||
      prior?.turnId || nextDurableId('turn');
    if (options.userMessage?.messageId && options.userMessage.messageId !== proposedTurnId) {
      throw new Error('SendMessageOptions.turnId must equal the user messageId');
    }
    const digest = (definitionId: string) =>
      digestRunPayload({
        conversationId: options.conversationId,
        definitionId,
        message: options.message,
        turnId: proposedTurnId,
        ...(background && { backgroundDelivery: background }),
        ...(options.modelConfig && { modelConfig: options.modelConfig }),
        ...(options.sendMode === undefined ? {} : { sendMode: options.sendMode }),
        ...(options.userMessage === undefined ? {} : { userMessage: options.userMessage }),
      }, sha256Hex);
    // An acknowledgement retry must not preflight a changed model, reload a
    // different script, or repeat an already accepted interrupt.
    if (prior && (isTerminalState(prior.state) || runProcesses.has(prior.runId))) {
      if (prior.payloadDigest !== await digest(options.definitionId?.trim() || prior.definitionId)) {
        throw new AgentRunRequestConflictError(requestPeerId, requestId);
      }
      return { runId: prior.runId, turnId: prior.turnId, requestId, conversationId: prior.conversationId, state: 'accepted' };
    }
    const { definitionId, resolvedProfile, resolvedModelRoute, goalRound } = await resolveRunExecution(
      options.conversationId,
      requestPeerId,
      options.definitionId,
      options.requestId,
      options.modelConfig,
    );
    const payloadDigest = await digest(definitionId);
    if (!prior && !continuation && options.userMessage?.metadata?.supplementToRunId !== undefined) {
      throw new Error('send_reserved_supplement_marker');
    }
    if (!prior && !continuation && (options.turnId || options.userMessage?.messageId || options.userMessage?.turnId)) {
      for (const run of runs.values()) {
        if (run.conversationId === options.conversationId && run.turnId === proposedTurnId && !isTerminalState(run.state)) {
          throw new Error('send_turn_already_pending');
        }
      }
      const existing = await context.storage.getMessageById?.(options.conversationId, proposedTurnId);
      if (existing && background) assertBackgroundTurn(existing, background);
      else if (existing) assertMatchingUserRoot(assertRetryUserRoot(existing, options.conversationId, proposedTurnId), options);
    }
    // A host may inject a test/alternate executor while still declaring a profile.
    const workflowDefinition = resolvedProfile ?? (context.runAgentToolLoop && (context.resolveAgentDefinition || localLoopRegistry.getProfile(definitionId))
      ? await resolveAgentDefinition(context, definitionId, { conversationId: options.conversationId })
      : undefined);
    const workflow = workflowDefinition ? await resolveWorkflow(workflowDefinition, definitionId, options.conversationId) : undefined;
    const modes = workflow?.modes;
    const mode = goalRound || continuation || background ? undefined : modes?.find(mode => mode.id === (options.sendMode ?? workflow?.settings.defaultSendMode));
    const active = conversationRunQueues.active(options.conversationId);
    const targetRunId = active && !runCancellation.has(active) && !isTerminalState(runs.get(active)?.state ?? 'completed')
      ? active
      : undefined;
    const pendingSend: NonNullable<AgentRunRecord['pendingSend']> = {
      message: options.message,
      order: ++sendOrder,
      ...(background && { backgroundDelivery: background }),
      ...(options.modelConfig && { modelConfig: options.modelConfig }),
      ...(options.userMessage ? { userMessage: options.userMessage } : {}),
      ...(mode ? { sendMode: mode.id } : {}),
      ...(mode?.beforeSend === 'compact' ? { compactFirst: true, delivery: 'queue' } : { delivery: mode?.delivery ?? 'queue' }),
      ...(targetRunId && (mode?.delivery === 'interrupt' || mode?.delivery === 'supplement') ? { targetRunId } : {}),
    };
    // Workflow clients clear their draft on acknowledgement. Verify the actual
    // canonical envelope (including delivery metadata) before accepting it.
    // The legacy no-mode API reports admission errors via its run handle.
    if (!prior && !background && !continuation && !goalRound && (modes?.length || options.sendMode !== undefined)) {
      prepareUserTurn(proposedTurnId, pendingSend.delivery === 'supplement' && targetRunId ? supplementOptions(options, targetRunId) : options);
    }
    const accepted = await acceptRun({
      conversationId: options.conversationId,
      definitionId,
      turnId: proposedTurnId,
      requestPeerId,
      requestId,
      payloadDigest,
      pendingSend,
    });
    const { handle } = accepted;
    if (accepted.isNew) {
      if (workflow) runWorkflowSettings.set(handle.runId, workflow.settings);
      if (resolvedProfile) runProfiles.set(handle.runId, resolvedProfile);
      if (resolvedModelRoute) runModelRoutes.set(handle.runId, resolvedModelRoute);
      if (!background) clearConversationCancellation(options.conversationId);
      const snapshot = runs.get(handle.runId)?.pendingSend ?? pendingSend;
      scheduleAcceptedRun(handle, { conversationId: handle.conversationId, message: snapshot.message, userMessage: snapshot.userMessage });
      if (snapshot.delivery === 'interrupt' && snapshot.targetRunId) {
        if (runDrains.has(snapshot.targetRunId)) await cancelRunImpl(snapshot.targetRunId);
        else if (runProcesses.has(snapshot.targetRunId)) pendingInterrupts.set(snapshot.targetRunId, handle.runId);
      }
    } else if (!runProcesses.has(handle.runId) && !runDrains.has(handle.runId)) {
      const current = await canonicalRun(handle.runId);
      if (current && !isTerminalState(current.state)) {
        if (resolvedProfile) runProfiles.set(handle.runId, resolvedProfile);
        if (resolvedModelRoute) runModelRoutes.set(handle.runId, resolvedModelRoute);
        const root = await context.storage.getMessageById?.(handle.conversationId, handle.turnId);
        if (root) {
          scheduleAcceptedRun(handle, options, background ? assertBackgroundTurn(root, background) : assertRetryUserRoot(root, handle.conversationId, handle.turnId));
        } else if (current.state === 'accepted' || current.state === 'queued') {
          // The durable acceptance can precede the user event. Idempotent replay supplies its exact payload.
          scheduleAcceptedRun(handle, options);
        }
      }
    }
    return handle;
  }

  async function cancelRunImpl(runId: string, explicitStop = false): Promise<boolean> {
    await recovery;
    const run = runs.get(runId) ?? await runStateStore.get(runId);
    if (!run) return false;
    runs.set(runId, run);
    if (isTerminalState(run.state)) {
      cleanupRunResources(runId);
      return false;
    }
    if (explicitStop) backgroundBlocked.add(run.conversationId);
    runCancellation.add(runId);
    context.toolApprovals?.cancelPendingApprovals({ runId });
    runAbortControllers.get(runId)?.abort(new AgentRunInterrupted());
    const cancelled = await transitionRun(runId, 'cancelled');
    if (cancelled) notify(run.conversationId, { type: 'cancelled', runId });
    cleanupRunResources(runId);
    return cancelled;
  }

  async function stopConversation(conversationId: string): Promise<void> {
    backgroundBlocked.add(conversationId);
    pendingEdits.get(conversationId)?.abort();
    await confirmBackgroundStop(async signal => {
      // Finish any in-flight admission before taking the cancellation snapshot.
      // Release admission before waiting for generator cleanup, which can itself use the runtime.
      const { exits } = await conversationRunQueues.admit(conversationId, async () => {
        await recovery;
        const active = (await runStateStore.listActive()).filter(run => run.conversationId === conversationId);
        signal.throwIfAborted();
        const ids = new Set(active.map(run => run.runId));
        // A previous stop may already have written 'cancelled' while next()/finally is still running.
        for (const id of [...runProcesses.keys(), ...runDrains.keys()]) {
          if (runs.get(id)?.conversationId === conversationId) ids.add(id);
        }
        if (ids.size) markConversationCancelled(conversationId);
        for (const run of active) runs.set(run.runId, run);
        context.toolApprovals?.cancelPendingApprovals({ conversationId });
        const exits: Promise<unknown>[] = [];
        for (const id of ids) {
          runCancellation.add(id);
          runAbortControllers.get(id)?.abort(new AgentRunInterrupted());
          const process = runProcesses.get(id);
          const drain = runDrains.get(id);
          const iterator = runGenerators.get(id);
          if (process) exits.push(process);
          if (drain) exits.push(drain);
          if (iterator?.return) exits.push(iterator.return());
        }
        const stopped = Promise.allSettled(exits);
        for (const run of active) {
          await transitionRun(run.runId, 'cancelled');
          cleanupRunResources(run.runId);
        }
        return { exits: stopped };
      });
      return (await exits).every(result => result.status === 'fulfilled');
    });
    notify(conversationId, { type: 'cancelled' });
  }

  function assertRetryUserRoot(
    message: ChatMessage | null,
    conversationId: string,
    turnId: string,
  ): ChatMessage {
    if (
      !message ||
      message.conversationId !== conversationId ||
      message.messageId !== turnId ||
      message.turnId !== turnId ||
      message.role !== 'user'
    ) {
      throw new Error('retry_turn_user_root_not_found');
    }
    return message;
  }

  async function persistRetryTurn(
    handle: MemeLoopRunHandle,
    options: RetryTurnOptions,
    payload: ConversationMessagePayload,
  ): Promise<{
    tombstone: ConversationTombstoneEvent;
    userEvent: ConversationMessageEvent;
    persistedUserMessage: ChatMessage;
  }> {
    const existing = retryPersistence.get(handle.runId);
    if (existing) return existing;
    const operation = (async () => {
      const accepted = await canonicalRun(handle.runId);
      if (!accepted) throw new Error('retry_turn_run_not_found');
      assertPendingAgentUserMessageWithinLimits({
        conversationId: options.conversationId,
        originNodeId: localNodeId,
        timestamp: Date.now(),
        message: payload,
      });
      const drafts = createAtomicAgentRetryEventDrafts(accepted, {
        sourceTurnId: options.turnId,
        replacementPayload: payload,
        originNodeId: localNodeId,
      });
      const persisted = await context.storage.appendLocalEventsAtomic(drafts);
      const [tombstone, userEvent] = persisted;
      try {
        assertCanonicalConversationEvent(tombstone);
        assertCanonicalConversationEvent(userEvent);
      } catch {
        throw new Error('retry_turn_atomic_append_invalid');
      }
      if (
        tombstone.kind !== 'tombstone' ||
        tombstone.eventId !== `tombstone:retry:${handle.runId}` ||
        tombstone.conversationId !== options.conversationId ||
        tombstone.targetTurnId !== options.turnId ||
        userEvent.kind !== 'message' ||
        userEvent.eventId !== options.newTurnId ||
        userEvent.conversationId !== options.conversationId ||
        userEvent.message.messageId !== options.newTurnId ||
        userEvent.message.turnId !== options.newTurnId ||
        userEvent.message.role !== 'user'
      ) throw new Error('retry_turn_atomic_append_invalid');
      return {
        tombstone,
        userEvent,
        persistedUserMessage: conversationEventToMessage(userEvent),
      };
    })();
    retryPersistence.set(handle.runId, operation);
    try {
      return await operation;
    } finally {
      if (retryPersistence.get(handle.runId) === operation) retryPersistence.delete(handle.runId);
    }
  }

  async function retryTurnImpl(options: RetryTurnOptions): Promise<MemeLoopRetryTurnResult> {
    await recovery;
    const conversationId = options.conversationId.trim();
    const turnId = options.turnId.trim();
    const newTurnId = options.newTurnId.trim();
    const requestId = options.requestId.trim();
    if (
      !conversationId ||
      !turnId ||
      !newTurnId ||
      !requestId ||
      newTurnId === turnId
    ) throw new Error('invalid_retry_turn_identity');
    await context.backgroundTasks?.assertOwner(conversationId);
    const requestPeerId = options.requestPeerId?.trim() || localNodeId;
    if (!context.storage.getMessageById) {
      throw new Error('retry_turn_indexed_point_read_unavailable');
    }
    const getMessageById = (targetConversationId: string, messageId: string) => context.storage.getMessageById!(targetConversationId, messageId);
    const existingRequest = await runStateStore.getByRequest(requestPeerId, requestId);
    const { definitionId, resolvedProfile, resolvedModelRoute } = existingRequest
      ? { definitionId: options.definitionId ?? existingRequest.definitionId, resolvedProfile: undefined, resolvedModelRoute: undefined }
      : await resolveRunExecution(conversationId, requestPeerId, options.definitionId, undefined, options.modelConfig);
    if (
      existingRequest && (
        existingRequest.conversationId !== conversationId ||
        existingRequest.definitionId !== definitionId ||
        existingRequest.turnId !== newTurnId ||
        existingRequest.retrySourceTurnId !== turnId
      )
    ) throw new Error('retry_turn_request_conflict');
    if (
      existingRequest?.state === 'failed' &&
      existingRequest.error?.code === 'INTERRUPTED'
    ) throw new Error('retry_turn_interrupted');
    const replayRoot = existingRequest
      ? await getMessageById(conversationId, newTurnId)
      : null;
    const source = replayRoot
      ? assertRetryUserRoot(replayRoot, conversationId, newTurnId)
      : assertRetryUserRoot(
        await getMessageById(conversationId, turnId),
        conversationId,
        turnId,
      );
    const payload = createAtomicAgentRetryReplacementPayload(source, newTurnId);
    const payloadDigest = await digestAtomicAgentRetryPayload({
      conversationId,
      definitionId,
      sourceTurnId: turnId,
      newTurnId,
      replacementPayload: payload,
      modelConfig: options.modelConfig,
    }, sha256Hex);
    const candidateInput: RunCandidateInput = {
      conversationId,
      definitionId,
      turnId: newTurnId,
      requestPeerId,
      requestId,
      payloadDigest,
      retrySourceTurnId: turnId,
      ...(options.modelConfig && { pendingSend: { message: source.content, order: ++sendOrder, modelConfig: options.modelConfig } }),
    };
    const atomicStore = isAtomicAgentRetryStore(runStateStore) ? runStateStore : undefined;
    if (
      !atomicStore &&
      !allowNonAtomicRetry
    ) throw new Error('atomic_agent_retry_store_required');
    let handle: MemeLoopRunHandle;
    let persisted: {
      tombstone: ConversationTombstoneEvent;
      userEvent: ConversationMessageEvent;
      persistedUserMessage: ChatMessage;
    };
    if (atomicStore) {
      const candidateRun = await createRunCandidate(candidateInput);
      const atomicInput: AtomicAgentRetryInput = existingRequest
        ? {
          mode: 'replay',
          candidateRun,
          sourceTurnId: turnId,
          replacementPayload: payload,
          originNodeId: localNodeId,
        }
        : {
          mode: 'fresh',
          candidateRun,
          sourceTurnId: turnId,
          expectedSourceMessage: source,
          replacementPayload: payload,
          originNodeId: localNodeId,
        };
      const result = await atomicStore.retryTurnAtomic(atomicInput);
      assertAtomicAgentRetryResult(atomicInput, result);
      runs.set(result.run.runId, result.run);
      handle = {
        runId: result.run.runId,
        conversationId: result.run.conversationId,
        turnId: result.run.turnId,
        requestId: result.run.requestId,
        state: 'accepted',
      };
      persisted = {
        tombstone: result.tombstone,
        userEvent: result.userEvent,
        persistedUserMessage: conversationEventToMessage(result.userEvent),
      };
    } else {
      ({ handle } = await acceptRun(candidateInput));
      const normalizedOptions: RetryTurnOptions = {
        conversationId,
        turnId,
        newTurnId,
        requestId,
        definitionId,
        requestPeerId,
      };
      persisted = await persistRetryTurn(handle, normalizedOptions, payload);
    }
    if (resolvedProfile) runProfiles.set(handle.runId, resolvedProfile);
    if (resolvedModelRoute) runModelRoutes.set(handle.runId, resolvedModelRoute);
    const current = await canonicalRun(handle.runId);
    if (
      current?.state === 'accepted' &&
      !runProcesses.has(handle.runId) &&
      !runDrains.has(handle.runId)
    ) {
      clearConversationCancellation(conversationId);
      scheduleAcceptedRun(handle, {
        conversationId,
        definitionId,
        message: persisted.persistedUserMessage.content,
        requestPeerId,
        requestId,
        turnId: newTurnId,
        userMessage: createAtomicAgentRetryReplacementPayload(persisted.persistedUserMessage, newTurnId),
      }, persisted.persistedUserMessage);
    }
    return {
      handle,
      tombstone: persisted.tombstone,
      userEvent: persisted.userEvent,
    };
  }

  function coalesceRetryTurn(options: RetryTurnOptions): Promise<MemeLoopRetryTurnResult> {
    const requestPeerId = options.requestPeerId?.trim() || localNodeId;
    const requestId = options.requestId.trim();
    const key = JSON.stringify([requestPeerId, requestId]);
    const fingerprint = JSON.stringify([
      options.conversationId.trim(),
      options.turnId.trim(),
      options.newTurnId.trim(),
      options.definitionId?.trim() ?? null,
      options.modelConfig && canonicalJsonString(options.modelConfig),
    ]);
    const existing = retryRequests.get(key);
    if (existing) {
      return existing.fingerprint === fingerprint
        ? existing.promise
        : Promise.reject(new Error('retry_turn_request_conflict'));
    }
    const promise = retryTurnImpl(options);
    retryRequests.set(key, { fingerprint, promise });
    void promise.finally(() => {
      if (retryRequests.get(key)?.promise === promise) retryRequests.delete(key);
    }).catch(() => undefined);
    return promise;
  }

  async function* runChildAgent(
    input: Parameters<NonNullable<WorkflowContext['runChildAgent']>>[0],
  ): AgentLoopGenerator {
    const runtime = createScriptRuntime(context, cancellation, new Map<string, unknown>(), input.conversationId);
    yield* runtime.runChildAgent!(input);
  }

  async function createAgentImpl(options: CreateAgentOptions): Promise<{ conversationId: string }> {
    await recovery;
    const now = Date.now();
    const localNodeId = requireLocalNodeId(context);
    const definitionId = options.definitionId.trim();
    if (!definitionId) throw new Error('CreateAgentOptions.definitionId is required');
    const requestedConversationId = options.conversationId?.trim();
    const conversationId = requestedConversationId || nextDurableId('conversation');
    if (requestedConversationId) await context.backgroundTasks?.assertOwner(conversationId);
    const profile = context.runAgentToolLoop
      ? undefined
      : await resolveAgentDefinition(context, definitionId, { conversationId });
    if (!context.runAgentToolLoop && !profile) {
      throw new Error(`RUNNER_UNAVAILABLE:${definitionId}`);
    }
    clearConversationCancellation(conversationId);

    if (requestedConversationId) {
      const existing = await context.storage.getConversationMeta(conversationId);
      if (existing) {
        await resolveDefinitionId(context, conversationId, definitionId);
        if (options.initialMessage) {
          const messageId = `${conversationId}:m1`;
          await sendMessageImpl({
            conversationId,
            definitionId,
            message: options.initialMessage,
            requestPeerId: localNodeId,
            requestId: `create:${conversationId}:initial`,
            turnId: messageId,
            userMessage: {
              messageId,
              turnId: messageId,
              content: options.initialMessage,
            },
          });
        }
        return { conversationId };
      }
    }

    await context.storage.appendLocalEvent({
      kind: 'metadataPatch',
      eventId: `metadata:create:${conversationId}`,
      conversationId,
      originNodeId: localNodeId,
      timestamp: now,
      patch: {
        title: definitionId,
        definitionId,
        executionPeerId: localNodeId,
        isUserInitiated: true,
      },
    });

    if (options.initialMessage) {
      const messageId = `${conversationId}:m1`;
      await sendMessageImpl({
        conversationId,
        definitionId,
        message: options.initialMessage,
        requestPeerId: localNodeId,
        requestId: `create:${conversationId}:initial`,
        turnId: messageId,
        userMessage: {
          messageId,
          turnId: messageId,
          content: options.initialMessage,
          timestamp: now,
        },
      });
    }

    notify(conversationId, { type: 'created' });
    return { conversationId };
  }

  return {
    preparePromptPreview({ conversationId, signal, inputText }) {
      return withActiveOperation(() => prepareAgentExecutionModelRequest(context, { conversationId, signal, inputText, stream: true }));
    },
    getConversationToolGroups(conversationId) {
      return withActiveOperation(() => conversationToolGroups(context, conversationId));
    },
    compactBeforeEdit({ conversationId, definitionId, apply }) {
      return withActiveOperation(() =>
        conversationRunQueues.admit(conversationId, async () => {
          await recovery;
          if (shuttingDown || (await runStateStore.listActive()).some(run => run.conversationId === conversationId)) {
            throw new Error('Conversation is busy');
          }
          const controller = new AbortController();
          pendingEdits.set(conversationId, controller);
          try {
            await compactBeforeEdit(context, { conversationId, definitionId, signal: controller.signal });
            controller.signal.throwIfAborted();
            await apply();
          } finally {
            pendingEdits.delete(conversationId);
          }
        })
      );
    },
    createAgent(options) {
      return withActiveOperation(() => createAgentImpl(options));
    },
    continueConversation(options) {
      const request = snapshotRunOptions(options);
      return withActiveOperation(() => conversationRunQueues.admit(request.conversationId, () => continueConversationImpl(request)));
    },
    sendMessage(options) {
      return withActiveOperation(() => sendMessageImpl(snapshotRunOptions(options)));
    },
    deliverBackgroundEvent(event) {
      return withActiveOperation(() => {
        const snapshot = snapshotBackgroundDelivery(event);
        return conversationRunQueues.admit(snapshot.conversationId, () => admitBackgroundEvent(snapshot));
      });
    },
    retryTurn(options) {
      return withActiveOperation(() => coalesceRetryTurn(snapshotRunOptions(options)));
    },
    getRunStatus(runId) {
      return withActiveOperation(async () => {
        await recovery;
        await pruneRuns();
        // Another runtime may have recovered and completed this run. The
        // local map is only a scheduling cache, never an authority for a
        // durable status read.
        const status = await runStateStore.get(runId);
        if (status) runs.set(runId, status);
        else runs.delete(runId);
        if (!status) return undefined;
        const { pendingSend: _private, ...publicStatus } = status;
        const progress = status.state === 'running' && executions.has(runId) ? runProgress.get(runId) : undefined;
        if (progress) return { ...publicStatus, progress: { ...progress } };
        return publicStatus;
      });
    },
    cancelRun(runId) {
      return withActiveOperation(() => cancelRunImpl(runId, true));
    },
    cancelAgent(conversationId) {
      return withActiveOperation(() => stopConversation(conversationId));
    },
    waitForCheckpoint(options) {
      return withActiveOperation(() => waitForCheckpoint(options));
    },
    ackCheckpoint(checkpoint) {
      assertActive();
      return ackCheckpoint(checkpoint);
    },
    runChildAgent,
    dispose() {
      if (disposePromise) return disposePromise;
      shuttingDown = true;
      for (const controller of pendingEdits.values()) controller.abort();
      disposePromise = (async () => {
        const deadline = Date.now() + disposeTimeoutMs;
        let shutdownFailure: MemeLoopRuntimeShutdownError | undefined;
        const recordFailure = (error: unknown): void => {
          const normalized = error instanceof MemeLoopRuntimeShutdownError
            ? error
            : new MemeLoopRuntimeShutdownError('SHUTDOWN_FAILED');
          if (
            shutdownFailure === undefined ||
            normalized.code === 'SHUTDOWN_TIMEOUT'
          ) shutdownFailure = normalized;
        };
        const attempt = async <T>(operation: () => Promise<T>): Promise<T | undefined> => {
          try {
            return await beforeShutdownDeadline(operation, deadline);
          } catch (error) {
            recordFailure(error);
            return undefined;
          }
        };

        try {
          const knownControllers = [...runAbortControllers];
          for (const [runId] of knownControllers) {
            const run = runs.get(runId);
            // Shutdown stops execution, not drafts waiting in the durable
            // outbox. Only an explicit cancelRun/cancelAgent withdraws those.
            if (run && preserveOnShutdown(run)) continue;
            runCancellation.add(runId);
            context.toolApprovals?.cancelPendingApprovals({ runId });
            await attempt(() => transitionRun(runId, 'cancelled'));
          }
          for (const [, controller] of knownControllers) {
            controller.abort();
          }
          await attempt(waitForActiveOperations);
          await attempt(async () => recovery);
          const active = await attempt(() => runStateStore.listActive()) ?? [];
          for (const run of active) {
            if (preserveOnShutdown(run)) continue;
            if (run.state !== 'accepted' && run.state !== 'queued' && run.state !== 'running') {
              continue;
            }
            runCancellation.add(run.runId);
            context.toolApprovals?.cancelPendingApprovals({ runId: run.runId });
            runAbortControllers.get(run.runId)?.abort();
            await attempt(() => transitionRun(run.runId, 'cancelled'));
          }
          const generatorClosures = [...runGenerators.values()].map(async iterator => {
            if (typeof iterator.return === 'function') await iterator.return();
          });
          if (ownsApprovalBroker) context.toolApprovals?.dispose();
          if (ownsQuestionWaits) context.questionWaits?.dispose();
          await attempt(async () => {
            const results = await Promise.allSettled([
              ...generatorClosures,
              waitForBackgroundWork(),
            ]);
            if (results.some(result => result.status === 'rejected')) {
              throw new MemeLoopRuntimeShutdownError('SHUTDOWN_FAILED');
            }
          });
        } catch (error) {
          recordFailure(error);
        } finally {
          if (forceLocalShutdownCleanup()) {
            recordFailure(new MemeLoopRuntimeShutdownError('SHUTDOWN_FAILED'));
          }
          disposed = true;
        }
        if (shutdownFailure) throw shutdownFailure;
      })();
      return disposePromise;
    },
    subscribeToUpdates(conversationId, listener) {
      assertActive();
      const set = listeners.get(conversationId) ?? new Set();
      set.add(listener);
      listeners.set(conversationId, set);
      return () => {
        const current = listeners.get(conversationId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) {
          listeners.delete(conversationId);
        }
      };
    },
  };
}
