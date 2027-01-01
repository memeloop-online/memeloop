import { buildCanonicalChatMessageParts, type ChatMessage, messageToConversationEvent, projectChatMessageParts } from '../../conversation/index.js';
import { resolveExecutionModelRoute } from '../../llm/prepareModelRequest.js';

import { matchAllToolCallings, type ToolCallingMatch } from '../../promptUtilities/responsePatternUtility.js';
import { AGENT_RUN_ERROR_MESSAGE_KEYS, AgentRunFailure, createAgentRunError } from '../../runState.js';
import { createHooksWithPlugins, runPostProcessHooks, runResponseCompleteHooks } from '../../tools/pluginRegistry.js';
import { RUN_TOOL_SCRIPT_ID } from '../../tools/toolScript/schema.js';
import type { AIResponseContext, DefineToolWorkflowContext, PostProcessContext, YieldNextRoundTarget } from '../../tools/types.js';
import type { AgentInstanceModel, WorkflowContext } from '../../types.js';
import { assertPendingAgentUserMessageWithinLimits, normalizeAgentUserMessageForAdmission } from '../../userMessageAdmission.js';
import type { AgentStopData } from '../hooks/types.js';
import type { AgentLoopInput, AgentLoopStep } from '../types.js';
import type { AgentToolLoopIterationGenerator, AgentToolLoopState, AgentToolLoopTurnStartResult } from './contracts.js';
import { scopedTools } from './conversationTools.js';
import { loadAgentExecutionModelContext } from './executionModelContext.js';
import { streamLlm } from './llmStream.js';
import { appendLocalMessageEvent, observeToolResult, requireLocalNodeId } from './localMessageEvent.js';
import { inferDefinitionId, resolveAgentDefinitionModel } from './modelMessages.js';
import { NativeModelStreamAccumulator, type NativeModelTransientStreamSnapshot } from './nativeStreamAccumulator.js';
import { persistToolResult, runRegistryToolCalls } from './toolCallRunner.js';
import { createToolProgressGuardState, evaluateToolProgressGuard, fingerprintToolCalls, observeToolProgress } from './toolProgressGuard.js';
import { createToolScriptExecutor } from './toolScriptExecution.js';
import { gateToolCallsWithPreToolUse, normalizePendingToolCalls, type PendingToolCall } from './toolUseGate.js';
import { loadWorkflowModelContext, prepareWorkflowModelRequest } from './workflowCompaction.js';

function checkpointFailure(cause: unknown, retryable: boolean): AgentRunFailure {
  const failure = new AgentRunFailure(createAgentRunError({
    code: 'STORAGE_UNAVAILABLE',
    messageKey: AGENT_RUN_ERROR_MESSAGE_KEYS.STORAGE_UNAVAILABLE,
    retryable,
    settingTarget: { kind: 'runtime', section: 'storage' },
  }));
  // Keep the public AgentRunError content-free while retaining the concrete
  // storage failure for local callers and diagnostics.
  Object.defineProperty(failure, 'cause', {
    configurable: true,
    value: cause,
  });
  return failure;
}

export const TRANSIENT_MESSAGE_STREAM_LIMITS = Object.freeze(
  {
    minimumIntervalMs: 50,
    emissions: 256,
  } as const,
);

type TransientMessageFactory = () => ChatMessage;

/**
 * One-slot, backpressure-aware publisher. A slow renderer can hold at most one
 * in-flight callback and one coalesced latest snapshot; it can never create a
 * promise or message queue proportional to provider delta count.
 */
class TransientMessagePublisher {
  private active = true;
  private emitted = 0;
  private inFlight = false;
  private lastEmissionAt = Number.NEGATIVE_INFINITY;
  private latest?: TransientMessageFactory;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly signal?: AbortSignal;
  private readonly abortListener = () => {
    this.stop();
  };

  public constructor(
    private readonly project: (message: ChatMessage) => void,
    private readonly publish: WorkflowContext['onTransientMessage'],
    private readonly warn: (error: unknown) => void,
    signal?: AbortSignal,
  ) {
    this.signal = signal;
    signal?.addEventListener('abort', this.abortListener, { once: true });
  }

  public offer(factory: TransientMessageFactory): void {
    if (!this.active || this.emitted >= TRANSIENT_MESSAGE_STREAM_LIMITS.emissions) return;
    this.latest = factory;
    this.schedule();
  }

  public stop(): void {
    if (!this.active) return;
    this.active = false;
    this.latest = undefined;
    this.signal?.removeEventListener('abort', this.abortListener);
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private schedule(): void {
    if (!this.active || this.inFlight || this.latest === undefined || this.timer !== undefined) {
      return;
    }
    const delay = Math.max(
      0,
      this.lastEmissionAt + TRANSIENT_MESSAGE_STREAM_LIMITS.minimumIntervalMs - Date.now(),
    );
    if (delay === 0) {
      this.emitLatest();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.emitLatest();
    }, delay);
  }

  private emitLatest(): void {
    if (!this.active || this.inFlight || this.latest === undefined) return;
    if (this.emitted >= TRANSIENT_MESSAGE_STREAM_LIMITS.emissions) {
      this.stop();
      return;
    }
    const factory = this.latest;
    this.latest = undefined;
    this.emitted += 1;
    this.lastEmissionAt = Date.now();
    let message: ChatMessage;
    try {
      message = factory();
      this.project(message);
    } catch (error) {
      this.report(error);
      this.schedule();
      return;
    }
    if (!this.publish) {
      this.schedule();
      return;
    }
    this.inFlight = true;
    let result: void | Promise<void>;
    try {
      result = this.publish(message);
    } catch (error) {
      this.report(error);
      this.inFlight = false;
      this.schedule();
      return;
    }
    void Promise.resolve(result)
      .catch((error: unknown) => {
        this.report(error);
      })
      .finally(() => {
        this.inFlight = false;
        this.schedule();
      });
  }

  private report(error: unknown): void {
    try {
      this.warn(error);
    } catch (diagnosticError) {
      void diagnosticError;
    }
  }
}

function createTransientAssistantMessage(input: {
  snapshot: NativeModelTransientStreamSnapshot;
  messageId: string;
  turnId: string;
  conversationId: string;
  originNodeId: string;
  timestamp: number;
}): ChatMessage {
  const { snapshot } = input;
  const toolCalls = snapshot.nativeCalls.map((call) => ({
    id: call.toolCallId,
    toolName: call.toolName,
    arguments: call.input,
  }));
  return {
    messageId: input.messageId,
    turnId: input.turnId,
    conversationId: input.conversationId,
    originNodeId: input.originNodeId,
    // Transients are not events and therefore have no allocated causal
    // position. The maximum safe sentinel keeps the ChatMessage projection
    // canonical and sorts it after durable history until the same ID is
    // replaced by appendLocalMessageEvent's real position.
    originSequence: Number.MAX_SAFE_INTEGER,
    lamportClock: Number.MAX_SAFE_INTEGER,
    timestamp: input.timestamp,
    role: 'assistant',
    content: snapshot.assistantText,
    parts: [
      ...(snapshot.assistantReasoning.length === 0
        ? []
        : [{ type: 'reasoning' as const, text: snapshot.assistantReasoning }]),
      ...(snapshot.assistantText.length === 0
        ? []
        : [{ type: 'text' as const, text: snapshot.assistantText }]),
      ...snapshot.nativeCalls.map((call) => ({
        type: 'tool-call' as const,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        arguments: call.input,
      })),
    ],
    ...(toolCalls.length === 0 ? {} : { toolCalls }),
    ...(snapshot.assistantReasoning.length === 0
      ? {}
      : { reasoning_content: snapshot.assistantReasoning }),
    metadata: {
      transientStream: {
        state: 'partial',
        textTruncated: snapshot.textTruncated,
        reasoningTruncated: snapshot.reasoningTruncated,
        toolCallsTruncated: snapshot.toolCallsTruncated,
        activeToolInputs: snapshot.activeToolInputs,
      },
    },
  };
}
function toolCallHandledInAgentMessages(
  agentMessages: ChatMessage[],
  assistantContent: string,
  call: ToolCallingMatch & { found: true },
): boolean {
  let assistantIndex = -1;
  for (let index = agentMessages.length - 1; index >= 0; index -= 1) {
    const message = agentMessages[index];
    if (message.role === 'assistant' && message.content === assistantContent) {
      assistantIndex = index;
      break;
    }
  }
  if (assistantIndex < 0) return false;
  const after = agentMessages.slice(assistantIndex + 1);
  return after.some(
    (message) =>
      message.role === 'tool' &&
      (call.toolCallId
        ? message.parts.some(part => part.type === 'tool-result' && part.toolCallId === call.toolCallId)
        : message.metadata?.toolId === call.toolId ||
          (typeof message.content === 'string' && message.content.includes(`Tool: ${call.toolId}`))),
  );
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export async function fingerprintPluginToolCalls(
  calls: Array<ToolCallingMatch & { found: true }>,
): Promise<string> {
  return fingerprintToolCalls(calls);
}

async function evaluateBatchProgress(
  context: WorkflowContext,
  input: AgentLoopInput,
  state: AgentToolLoopState,
  calls: readonly PendingToolCall[],
  hookContext: DefineToolWorkflowContext,
): Promise<{ blocked: false } | { blocked: true; message: string }> {
  if (calls.length === 0) return { blocked: false };

  const previousProgress = previousToolProgressObservation(hookContext.agent.messages);
  if (previousProgress !== undefined) {
    await observeToolProgress(state.toolProgressGuard, previousProgress, {
      sha256Hex: context.sha256Hex,
      signal: input.signal,
    });
  }
  // Fingerprint the ordered, normalized inputs without imposing the guard's
  // aggregate JSON limits on an entire batch of independently valid calls.
  const identities = calls.map(call => ({ toolId: call.toolId, parameters: call.parameterDigest }));
  return evaluateToolProgressGuard(state.toolProgressGuard, identities, {
    decide: state.toolProgress,
    exactRepeatThreshold: context.agentToolLoop?.doomLoopThreshold,
    sameToolWithoutProgressThreshold: context.agentToolLoop?.doomLoopSameToolThreshold,
    sha256Hex: context.sha256Hex,
    signal: input.signal,
  });
}

export function createAgentToolLoopState(): AgentToolLoopState {
  return {
    iteration: 0,
    toolProgressGuard: createToolProgressGuardState(),
    agentStarted: false,
    agentStopped: false,
  };
}

/**
 * Refresh the definition snapshot held by one active turn.
 *
 * The model route is intentionally not changed here: provider/model routing is
 * fenced at turn start, while prompt configuration is allowed to become live
 * between self-directed rounds. This keeps a turn on one model route while
 * allowing an editor save to affect the next prompt build.
 */
export async function refreshAgentToolLoopDefinition(
  context: WorkflowContext,
  input: AgentLoopInput,
  state: AgentToolLoopState,
): Promise<NonNullable<AgentToolLoopState['definition']>> {
  const definitionId = state.definitionId;
  if (!definitionId) throw new Error('agent definition identity was not prepared at turn start');
  input.signal?.throwIfAborted();
  const definition = await resolveAgentDefinitionModel(context, definitionId, {
    conversationId: input.conversationId,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  input.signal?.throwIfAborted();
  if (!definition) throw new Error(`agent definition '${definitionId}' was not found`);
  state.definition = definition;
  return definition;
}

function markAgentToolLoopStop(state: AgentToolLoopState, reason: AgentStopData['reason']): void {
  state.stopReason ??= reason;
}

function finishAgentToolLoopThinking(
  state: AgentToolLoopState,
  reason: AgentStopData['reason'],
  data: Record<string, unknown>,
): AgentLoopStep {
  markAgentToolLoopStop(state, reason);
  return { type: 'thinking', data };
}

export async function startAgentToolLoopTurn(
  context: WorkflowContext,
  input: AgentLoopInput,
  state: AgentToolLoopState,
): Promise<AgentToolLoopTurnStartResult> {
  input.signal?.throwIfAborted();
  const initialDefinitionId = await inferDefinitionId(context.storage, input.conversationId);
  input.signal?.throwIfAborted();
  const definition = await resolveAgentDefinitionModel(context, initialDefinitionId, {
    conversationId: input.conversationId,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  if (!definition) throw new Error(`agent definition '${initialDefinitionId}' was not found`);
  state.definitionId = initialDefinitionId;
  state.definition = definition;
  state.modelRoute = input.modelRoute ?? await resolveExecutionModelRoute(context, definition, input.conversationId);

  // Background workflow input is already at the tail. It is not a user
  // submission, but is still subject to the ordinary AgentStart policy.
  if (!input.backgroundDelivery) {
    const submitted = await submitUserPrompt(context, input);
    if (submitted.action === 'stop') return submitted;
  }
  const hooks = context.hooks;
  if (hooks?.hasHooks('AgentStart')) {
    const hookResult = await hooks.executeHooks('AgentStart', context, {
      conversationId: input.conversationId,
      definitionId: initialDefinitionId,
    });
    if (!hookResult.allowed) {
      return {
        action: 'stop',
        step: {
          type: 'thinking',
          data: {
            status: 'blocked',
            conversationId: input.conversationId,
            reason: hookResult.reason ?? 'Blocked by AgentStart hook',
          },
        },
      };
    }
  }
  state.agentStarted = true;
  return { action: 'continue' };
}

async function submitUserPrompt(context: WorkflowContext, input: AgentLoopInput): Promise<AgentToolLoopTurnStartResult> {
  const now = Date.now();
  const persistedUserMessage = input.persistedUserMessage;
  const hostUserMessage = input.userMessage;
  const localNodeId = requireLocalNodeId(context);
  const originNodeId = hostUserMessage?.originNodeId?.trim() || localNodeId;
  const messageId = hostUserMessage?.messageId ?? `${input.conversationId}:${now.toString(36)}`;
  if (hostUserMessage?.turnId && hostUserMessage.turnId !== messageId) {
    throw new Error('User message turnId must equal its messageId');
  }
  const messageContent = hostUserMessage?.content ?? input.message;
  const messageParts = buildCanonicalChatMessageParts({
    role: 'user',
    content: messageContent,
    parts: hostUserMessage?.parts,
    reasoning_content: hostUserMessage?.reasoning_content,
    toolCalls: hostUserMessage?.toolCalls,
    attachments: hostUserMessage?.attachments,
    detailRef: hostUserMessage?.detailRef,
    metadata: hostUserMessage?.metadata,
  });
  const messageProjection = projectChatMessageParts(messageParts);
  const messagePayload = {
    messageId,
    turnId: messageId,
    role: 'user' as const,
    content: messageContent,
    parts: messageParts,
    ...(messageProjection.toolCalls === undefined ? {} : { toolCalls: messageProjection.toolCalls }),
    ...(messageProjection.attachments === undefined
      ? {}
      : { attachments: messageProjection.attachments }),
    ...(hostUserMessage?.detailRef === undefined ? {} : { detailRef: hostUserMessage.detailRef }),
    ...(messageProjection.reasoning_content === undefined
      ? {}
      : { reasoning_content: messageProjection.reasoning_content }),
    ...(hostUserMessage?.contentType === undefined
      ? {}
      : { contentType: hostUserMessage.contentType }),
    ...(hostUserMessage?.hidden === undefined ? {} : { hidden: hostUserMessage.hidden }),
    ...(hostUserMessage?.duration === undefined ? {} : { duration: hostUserMessage.duration }),
    ...(hostUserMessage?.metadata === undefined ? {} : { metadata: hostUserMessage.metadata }),
  };
  let userMessage: ChatMessage;
  if (persistedUserMessage) {
    if (
      persistedUserMessage.conversationId !== input.conversationId ||
      persistedUserMessage.role !== 'user' ||
      persistedUserMessage.messageId !== persistedUserMessage.turnId ||
      !isPositiveSafeInteger(persistedUserMessage.originSequence) ||
      !isPositiveSafeInteger(persistedUserMessage.lamportClock)
    ) {
      throw new Error('Invalid canonical persisted user message');
    }
    userMessage = normalizeAgentUserMessageForAdmission(persistedUserMessage);
  } else {
    if (originNodeId !== localNodeId) {
      throw new Error('PendingLocalChatMessage.originNodeId must match the local event allocator');
    }
    input.signal?.throwIfAborted();
    assertPendingAgentUserMessageWithinLimits({
      conversationId: input.conversationId,
      originNodeId,
      timestamp: hostUserMessage?.timestamp ?? now,
      message: messagePayload,
    });
    userMessage = await appendLocalMessageEvent(context, {
      conversationId: input.conversationId,
      timestamp: hostUserMessage?.timestamp ?? now,
      message: messagePayload,
    });
    input.signal?.throwIfAborted();
  }
  input.userMessage = userMessage;

  const hooks = context.hooks;
  if (hooks?.hasHooks('UserPromptSubmit')) {
    const hookResult = await hooks.executeHooks('UserPromptSubmit', context, {
      message: input.message,
      conversationId: input.conversationId,
    });
    if (!hookResult.allowed) {
      return {
        action: 'stop',
        step: {
          type: 'thinking',
          data: {
            status: 'blocked',
            conversationId: input.conversationId,
            reason: hookResult.reason ?? 'Blocked by UserPromptSubmit hook',
          },
        },
      };
    }
  }

  return { action: 'continue' };
}

export async function* runAgentToolLoopIteration(
  context: WorkflowContext,
  input: AgentLoopInput,
  state: AgentToolLoopState,
): AgentToolLoopIterationGenerator {
  const options = context.agentToolLoop ?? {};
  const enableToolLoop = options.enableToolLoop !== false;
  const fallbackRegistry = options.fallbackRegistryTools !== false;
  const checkpointOptions = options.sessionCheckpoint;
  input.signal?.throwIfAborted();
  if (state.iteration > 0) {
    await refreshAgentToolLoopDefinition(context, input, state);
  }
  const definition = state.definition;
  const modelRoute = state.modelRoute;
  if (!definition || !modelRoute) {
    throw new Error('agent model route was not prepared at turn start');
  }

  state.iteration += 1;
  const iteration = state.iteration;

  if (
    input.runId ? context.runCancellation?.has(input.runId) === true : false
  ) {
    yield finishAgentToolLoopThinking(state, 'cancelled', {
      status: 'cancelled',
      conversationId: input.conversationId,
    });
    return { action: 'stop', reason: 'cancelled' };
  }

  const historySignal = input.signal ?? new AbortController().signal;
  await input.takePendingInput?.();
  const compactFirst = iteration === 1 && input.compactFirst === true;
  const executionModelContext = await loadWorkflowModelContext(context, {
    policy: state.compaction,
    compactFirst,
    pendingMessageId: input.backgroundDelivery?.occurrenceId ?? input.persistedUserMessage?.messageId ?? input.userMessage?.messageId,
    conversationId: input.conversationId,
    signal: historySignal,
    definitionId: state.definitionId ?? definition.id,
    definition,
    route: modelRoute,
    recentTurnsToKeep: options.autoCompact?.recentTurnsToKeep ?? 32,
    maxContextBytes: modelContextByteBudget(options.autoCompact),
    onCompactionContinuationNeeded: options.autoCompact?.scheduleContinuation,
  });
  const rawHistory = executionModelContext.messages;
  const history = rawHistory;

  const runtimeAgent = context.resolveAgentRuntimeView
    ? await context.resolveAgentRuntimeView(input.conversationId, history)
    : ({ id: input.conversationId, messages: history } as AgentInstanceModel);

  if (state.compaction?.onToolResult) context = Object.assign({}, context, { [observeToolResult]: state.compaction.onToolResult });
  const hookContext: DefineToolWorkflowContext = {
    ...context,
    operationSignal: input.signal,
    agent: runtimeAgent,
    persistAgentMessage: async (message) => {
      const messageParts = buildCanonicalChatMessageParts({
        role: message.role,
        content: message.content,
        parts: message.parts,
        reasoning_content: message.reasoning_content,
        toolCalls: message.toolCalls,
        attachments: message.attachments,
        detailRef: message.detailRef,
        metadata: message.metadata,
      });
      const messageProjection = projectChatMessageParts(messageParts);
      const canonicalMessage: ChatMessage = {
        messageId: message.messageId,
        turnId: message.turnId,
        conversationId: message.conversationId,
        originNodeId: message.originNodeId,
        originSequence: message.originSequence,
        timestamp: message.timestamp,
        lamportClock: message.lamportClock,
        role: message.role,
        content: message.content,
        parts: messageParts,
        ...(messageProjection.toolCalls === undefined ? {} : { toolCalls: messageProjection.toolCalls }),
        ...(messageProjection.attachments === undefined ? {} : { attachments: messageProjection.attachments }),
        ...(messageProjection.reasoning_content === undefined ? {} : { reasoning_content: messageProjection.reasoning_content }),
        ...(message.detailRef === undefined ? {} : { detailRef: message.detailRef }),
        ...(message.contentType === undefined ? {} : { contentType: message.contentType }),
        ...(message.hidden === undefined ? {} : { hidden: message.hidden }),
        ...(message.duration === undefined ? {} : { duration: message.duration }),
        ...(message.metadata === undefined ? {} : { metadata: message.metadata }),
      };
      const localNodeId = requireLocalNodeId(context);
      const originNodeId = canonicalMessage.originNodeId?.trim() || localNodeId;
      if (originNodeId !== localNodeId && !isPositiveSafeInteger(message.originSequence)) {
        throw new Error(
          `Remote plugin message from ${originNodeId} must provide a positive originSequence`,
        );
      }
      if (originNodeId === localNodeId) {
        const persisted = await appendLocalMessageEvent(context, {
          conversationId: canonicalMessage.conversationId,
          timestamp: canonicalMessage.timestamp,
          message: {
            messageId: canonicalMessage.messageId,
            turnId: canonicalMessage.turnId,
            role: canonicalMessage.role,
            content: canonicalMessage.content,
            parts: canonicalMessage.parts,
            ...(canonicalMessage.toolCalls === undefined ? {} : { toolCalls: canonicalMessage.toolCalls }),
            ...(canonicalMessage.attachments === undefined ? {} : { attachments: canonicalMessage.attachments }),
            ...(canonicalMessage.detailRef === undefined ? {} : { detailRef: canonicalMessage.detailRef }),
            ...(canonicalMessage.reasoning_content === undefined
              ? {}
              : { reasoning_content: canonicalMessage.reasoning_content }),
            ...(canonicalMessage.contentType === undefined ? {} : { contentType: canonicalMessage.contentType }),
            ...(canonicalMessage.hidden === undefined ? {} : { hidden: canonicalMessage.hidden }),
            ...(canonicalMessage.duration === undefined ? {} : { duration: canonicalMessage.duration }),
            ...(canonicalMessage.metadata === undefined ? {} : { metadata: canonicalMessage.metadata }),
          },
        });
        Object.assign(message, persisted);
      } else {
        if (
          !isPositiveSafeInteger(canonicalMessage.originSequence) ||
          !isPositiveSafeInteger(canonicalMessage.lamportClock)
        ) {
          throw new Error(`Remote plugin message from ${originNodeId} has invalid causal identity`);
        }
        await context.storage.insertEventsIfAbsent([messageToConversationEvent(canonicalMessage)]);
      }
    },
  };

  yield {
    type: 'thinking',
    data: {
      status: 'calling-llm',
      conversationId: input.conversationId,
      messageCount: history.length,
      iteration,
    },
  };

  // Prompt plugins may inspect the live agent (for example Desktop's
  // persistent goal tool). Give prompt concatenation the same enriched
  // context used by response hooks instead of the host-only base context.
  const { prepared } = await prepareWorkflowModelRequest(
    hookContext,
    { ...executionModelContext, messages: history },
    {
      conversationId: input.conversationId,
      stream: true,
      signal: historySignal,
      policy: state.compaction,
      compactFirst,
    },
  );
  // Include the iteration so rounds started within the same millisecond keep
  // distinct message identity; otherwise a later round replaces an earlier
  // round's assistant message and duplicate-output detection misfires.
  const assistantMessageId = `${input.conversationId}:a:${input.runId ?? input.persistedUserMessage?.turnId ?? 'standalone'}:${iteration}`;
  const assistantTurnId = input.backgroundDelivery?.occurrenceId ?? input.userMessage?.turnId ?? input.userMessage?.messageId;
  if (!assistantTurnId) throw new Error('Assistant message requires a turnId');
  const assistantTimestamp = Date.now();
  const assistantOriginNodeId = requireLocalNodeId(context);
  const updateAssistantView = (message: ChatMessage) => {
    const existingIndex = hookContext.agent.messages.findIndex(
      (item) => item.messageId === message.messageId,
    );
    if (existingIndex >= 0) {
      hookContext.agent.messages[existingIndex] = message;
    } else {
      hookContext.agent.messages.push(message);
    }
  };
  const removeTransientAssistantView = () => {
    const existingIndex = hookContext.agent.messages.findIndex(
      (item) => item.messageId === assistantMessageId,
    );
    if (
      existingIndex >= 0 &&
      hookContext.agent.messages[existingIndex]?.metadata?.transientStream !== undefined
    ) {
      hookContext.agent.messages.splice(existingIndex, 1);
    }
  };
  const transientPublisher = new TransientMessagePublisher(
    updateAssistantView,
    context.onTransientMessage,
    (error) => context.logger?.warn?.('[agentToolLoop] transient message subscriber failed:', error),
    input.signal,
  );
  const streamAccumulator = new NativeModelStreamAccumulator();
  let assembledStream: ReturnType<NativeModelStreamAccumulator['finalize']>;
  let assistantMessage: ChatMessage;
  let durableAssistantPersisted = false;
  try {
    context.onModelRequest?.({ conversationId: input.conversationId, request: prepared.request, provenance: prepared.provenance });
    for await (const chunk of streamLlm(prepared.route.provider, prepared.request)) {
      input.signal?.throwIfAborted();
      if (input.runId ? context.runCancellation?.has(input.runId) === true : false) {
        throw new DOMException('Agent turn cancelled', 'AbortError');
      }
      const previousTransientVersion = streamAccumulator.transientVersion;
      streamAccumulator.apply(chunk);
      if (streamAccumulator.transientVersion !== previousTransientVersion) {
        // Defer snapshot construction until the publisher's time/budget gate.
        // This avoids joining accumulated text once per provider token.
        transientPublisher.offer(() =>
          createTransientAssistantMessage({
            snapshot: streamAccumulator.transientSnapshot(),
            messageId: assistantMessageId,
            turnId: assistantTurnId,
            conversationId: input.conversationId,
            originNodeId: assistantOriginNodeId,
            timestamp: assistantTimestamp,
          })
        );
      }
      // Conversation stores are append-only. Keep streaming partials in the
      // in-memory agent view/UI only; persist the immutable final message once.
      yield { type: 'message', data: chunk };
    }
    // A durable storage projection replaces the last partial. Do not also send
    // the completed message through the transient channel.
    transientPublisher.stop();
    assembledStream = streamAccumulator.finalize();
  } catch (error) {
    transientPublisher.stop();
    removeTransientAssistantView();
    throw error;
  }
  const assistantText = assembledStream.assistantText;
  const assistantReasoning = assembledStream.assistantReasoning;
  const nativeCalls: Array<ToolCallingMatch & { found: true }> = assembledStream.nativeCalls.map(
    (call) => ({
      found: true,
      toolCallId: call.toolCallId,
      toolId: call.toolName,
      parameters: call.input,
      originalText: '',
    }),
  );

  input.signal?.throwIfAborted();

  // Text tool tags are an explicit provider protocol. Never infer or parse
  // them unless the host opted in; native provider-issued calls remain the
  // preferred source when both forms are present.
  const textToolCalls = nativeCalls.length === 0 && options.textToolCallProtocolEnabled === true
    ? matchAllToolCallings(assistantText)
    : { calls: [], parallel: false };
  const parsedTextCalls = textToolCalls.calls.map((call, callIndex) => ({
    ...call,
    toolCallId: `${assistantMessageId}:text:${callIndex}`,
  }));
  const calls = normalizePendingToolCalls(
    nativeCalls.length > 0 ? nativeCalls : parsedTextCalls,
  );
  const parallel = nativeCalls.length > 0 ? nativeCalls.length > 1 : textToolCalls.parallel;
  input.signal?.throwIfAborted();
  try {
    assistantMessage = await appendLocalMessageEvent(context, {
      conversationId: input.conversationId,
      timestamp: assistantTimestamp,
      message: {
        messageId: assistantMessageId,
        turnId: assistantTurnId,
        role: 'assistant',
        content: assistantText,
        parts: [
          ...(assistantReasoning.length === 0
            ? []
            : [{ type: 'reasoning' as const, text: assistantReasoning }]),
          ...(assistantText.length === 0 ? [] : [{ type: 'text' as const, text: assistantText }]),
          ...calls.map((call) => ({
            type: 'tool-call' as const,
            toolCallId: call.toolCallId!,
            toolName: call.toolId,
            arguments: call.parameters,
          })),
        ],
        toolCalls: calls.map((call) => ({
          id: call.toolCallId!,
          toolName: call.toolId,
          arguments: call.parameters,
        })),
        ...(assistantReasoning.length === 0 ? {} : { reasoning_content: assistantReasoning }),
        ...(calls.length === 0 && assembledStream.usage === undefined
          ? {}
          : {
            metadata: {
              ...(calls.length === 0 ? {} : { containsToolCall: true }),
              ...(assembledStream.usage === undefined
                ? {}
                : { modelUsage: assembledStream.usage }),
            },
          }),
      },
    });
    durableAssistantPersisted = true;
  } catch (error) {
    removeTransientAssistantView();
    throw error;
  } finally {
    transientPublisher.stop();
    if (!durableAssistantPersisted) removeTransientAssistantView();
  }
  input.signal?.throwIfAborted();
  updateAssistantView(assistantMessage);

  const progress = await evaluateBatchProgress(context, input, state, calls, hookContext);
  if (progress.blocked) {
    for (const [index, call] of calls.entries()) {
      await persistToolResult(context, input.conversationId, assistantTurnId, `${input.runId ?? assistantTurnId}:${iteration}`, index, call, {
        text: progress.message,
        isError: true,
      });
    }
    for (const call of calls) {
      yield { type: 'tool', data: { toolId: call.toolId, parameters: call.parameters, parallel, result: progress.message, isError: true } };
    }
    yield finishAgentToolLoopThinking(state, 'error', {
      status: 'blocked',
      conversationId: input.conversationId,
      reason: progress.message,
    });
    return { action: 'stop', reason: 'error' };
  }

  // Response plugins can execute tools themselves. Gate the canonical batch
  // before either dispatcher sees it, and never ask twice on registry fallback.
  if (calls.length && !enableToolLoop) {
    markAgentToolLoopStop(state, 'completed');
    return { action: 'stop', reason: 'completed' };
  }
  const allowedCalls = calls.length
    ? yield* gateToolCallsWithPreToolUse(
      context,
      options,
      state.definitionId ?? definition.id,
      input.conversationId,
      assistantTurnId,
      input.runId ?? assistantTurnId,
      `${input.runId ?? assistantTurnId}:${iteration}`,
      calls,
      input.signal,
      prepared.acceptsCall,
    )
    : [];
  if (calls.length && !allowedCalls.length) return { action: 'continue' };
  // Tool result steps arrive only after dispatch. Mark the admitted batch
  // before either the plugin or registry executor can block.
  if (allowedCalls.length) yield { type: 'thinking', data: { status: 'executing-tools' } };
  const extensions = scopedTools(context, input.conversationId);
  const { toolPolicy, contributions, workflowInputs } = definition;
  const { hooks, pluginConfigs } = await createHooksWithPlugins(toolPolicy, context);
  const hasPlugins = pluginConfigs.length > 0;
  if (hasPlugins) {
    const responseCompletePayload: AIResponseContext = {
      workflowContext: hookContext,
      toolPolicy,
      contributions,
      workflowInputs,
      response: { status: 'done', content: assistantText },
      toolCalls: allowedCalls.filter(call => !extensions?.has(call.toolId) && call.toolId !== RUN_TOOL_SCRIPT_ID),
      isParallel: parallel,
      requestId: input.runId,
      actions: {},
    };
    await runResponseCompleteHooks(hooks, responseCompletePayload);

    // The assistant message is already durable. Hooks can request the next turn, not replace its text.
    let postProcessTarget: YieldNextRoundTarget | undefined;
    for (const toolConfig of pluginConfigs) {
      const postProcess: PostProcessContext = {
        workflowContext: hookContext,
        toolPolicy,
        contributions,
        workflowInputs,
        messages: hookContext.agent.messages,
        prompts: [],
        toolConfig,
        llmResponse: assistantText,
        metadata: {},
        actions: {},
      };
      await runPostProcessHooks(hooks, postProcess);
      postProcessTarget = postProcess.actions?.yieldNextRoundTo ?? postProcessTarget;
    }
    const yieldTarget = responseCompletePayload.actions?.yieldNextRoundTo ?? postProcessTarget;

    if (yieldTarget === 'human') {
      const notExecuted = allowedCalls.filter(call => nativeCalls.length > 0 && !toolCallHandledInAgentMessages(hookContext.agent.messages, assistantText, call));
      for (const [index, call] of notExecuted.entries()) {
        input.signal?.throwIfAborted();
        const result = 'Not executed: the agent yielded for human input. Request this action again after human input if it is still needed.';
        const toolMessage = await appendLocalMessageEvent(context, {
          conversationId: input.conversationId,
          message: {
            messageId: `${assistantMessageId}:human-yield:${index}`,
            turnId: assistantTurnId,
            role: 'tool',
            content: result,
            parts: [{
              type: 'tool-result',
              toolCallId: call.toolCallId!,
              toolName: call.toolId,
              parameters: call.parameters,
              result,
              isError: true,
            }],
            metadata: { isToolResult: true, isError: true, toolId: call.toolId, humanYieldNotExecuted: true },
          },
        });
        hookContext.agent.messages.push(toolMessage);
        yield { type: 'tool', data: { toolId: call.toolId, parameters: call.parameters, parallel, result, isError: true } };
      }
      yield finishAgentToolLoopThinking(state, 'completed', {
        status: 'input-required',
        conversationId: input.conversationId,
      });
      return { action: 'stop', reason: 'completed' };
    }
    if (yieldTarget === 'self' && calls.length === 0) {
      return { action: 'continue' };
    }
  }

  if (calls.length === 0) {
    markAgentToolLoopStop(state, 'completed');
    return { action: 'stop', reason: 'completed', finalMessageId: assistantMessageId };
  }

  const pending = allowedCalls.filter(
    (call) => !toolCallHandledInAgentMessages(hookContext.agent.messages, assistantText, call),
  );

  if (pending.length === 0) {
    if (context.backgroundTasks?.consumeYield(input.conversationId, input.runId)) {
      markAgentToolLoopStop(state, 'completed');
      return { action: 'stop', reason: 'completed' };
    }
    if (hasPlugins && calls.length > 0) {
      return { action: 'continue' };
    }
    markAgentToolLoopStop(state, 'completed');
    return { action: 'stop', reason: 'completed' };
  }

  if (!fallbackRegistry && hasPlugins && pending.some(call => call.toolId !== RUN_TOOL_SCRIPT_ID && !extensions?.has(call.toolId))) {
    if (nativeCalls.length > 0) throw new Error('Tool plugins did not complete all requested tool calls');
    return { action: 'continue' };
  }

  const interaction = { awaitingAnswer: false, failed: false };
  const execute = createToolScriptExecutor({
    context: hookContext,
    parentMessage: assistantMessage,
    definition,
    tools: prepared.executionTools,
    scriptTools: prepared.scriptTools,
    interaction,
  });
  yield* runRegistryToolCalls({
    executeCall: async (call, invocation) => {
      const result = await execute(call, invocation);
      if (result.isError) interaction.failed = true;
      return result;
    },
    context,
    agentToolLoopOptions: options,
    conversationId: input.conversationId,
    turnId: assistantTurnId,
    messageIdentity: `${input.runId ?? assistantTurnId}:${iteration}`,
    calls: pending,
    parallel,
    signal: input.signal,
    runId: input.runId,
  });

  const requestedYield = context.backgroundTasks?.consumeYield(input.conversationId, input.runId);
  if (interaction.awaitingAnswer) {
    yield finishAgentToolLoopThinking(state, 'completed', { status: 'input-required', conversationId: input.conversationId });
    return { action: 'stop', reason: 'completed' };
  }
  if (checkpointOptions?.enabled) {
    const checkpointStore = checkpointOptions.store;
    if (!checkpointStore) {
      throw checkpointFailure(
        new Error('session checkpoint store is required when checkpointing is enabled'),
        false,
      );
    }
    try {
      const checkpointHistory = (
        await loadAgentExecutionModelContext(context, {
          conversationId: input.conversationId,
          signal: historySignal,
          definitionId: state.definitionId ?? definition.id,
          definition,
          route: modelRoute,
          recentTurnsToKeep: options.autoCompact?.recentTurnsToKeep ?? 32,
          maxContextBytes: modelContextByteBudget(options.autoCompact),
          onCompactionContinuationNeeded: options.autoCompact?.scheduleContinuation,
        })
      ).messages;
      await checkpointStore.saveCheckpoint(input.conversationId, checkpointHistory);
    } catch (error) {
      throw checkpointFailure(error, true);
    }
  }

  if (requestedYield && !interaction.failed) {
    markAgentToolLoopStop(state, 'completed');
    return { action: 'stop', reason: 'completed' };
  }
  return { action: 'continue' };
}

function previousToolProgressObservation(
  messages: readonly ChatMessage[],
): Array<{ content: string; isError: boolean; toolResults: unknown[] }> | undefined {
  let currentAssistantIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'assistant') {
      currentAssistantIndex = index;
      break;
    }
  }
  if (currentAssistantIndex <= 0) return undefined;
  const results: Array<{ content: string; isError: boolean; toolResults: unknown[] }> = [];
  for (let index = currentAssistantIndex - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== 'tool') break;
    results.push({
      content: message.content,
      isError: message.metadata?.isError === true,
      toolResults: message.parts
        .filter((part) => part.type === 'tool-result')
        .map((part) => ({
          isError: part.isError === true,
          result: part.result,
          toolName: part.toolName,
        })),
    });
  }
  return results.length === 0 ? undefined : results.reverse();
}

function modelContextByteBudget(
  autoCompact: NonNullable<WorkflowContext['agentToolLoop']>['autoCompact'] | undefined,
): number {
  if (autoCompact) {
    const maximumTokens = autoCompact.maxTokens ?? 128_000;
    if (Number.isSafeInteger(maximumTokens) && maximumTokens > 0) {
      return Math.max(1024, Math.min(4 * 1024 * 1024, Math.ceil(maximumTokens * 3.5)));
    }
  }
  return 4 * 1024 * 1024;
}

export async function stopAgentToolLoopTurn(
  context: WorkflowContext,
  input: AgentLoopInput,
  state: AgentToolLoopState,
  reason?: AgentStopData['reason'],
): Promise<void> {
  // A workflow review can still be stopped after the model finished its reply.
  if (reason && !state.agentStopped) state.stopReason = reason;
  const hooks = context.hooks;
  if (
    state.agentStarted &&
    !state.agentStopped &&
    state.stopReason &&
    hooks?.hasHooks('AgentStop')
  ) {
    state.agentStopped = true;
    await hooks.executeHooks('AgentStop', context, {
      conversationId: input.conversationId,
      reason: state.stopReason,
    });
  }
}
