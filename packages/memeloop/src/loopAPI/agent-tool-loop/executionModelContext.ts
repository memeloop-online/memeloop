import type { PromptPreviewEntryProvenance } from '../../agent-management/types.js';
import type { AgentDefinition } from '../../agent/types.js';
import type { ChatMessage, ContextCompactionProgress } from '../../conversation/index.js';
import { type PreparedModelRequest, type ResolvedAgentModelRoute, resolveExecutionModelRoute } from '../../llm/prepareModelRequest.js';
import type { DefineToolAgentFrameworkContext } from '../../tools/types.js';
import type { AgentFrameworkContext } from '../../types.js';
import { type ContextCompactionWorkBudget, loadBoundedModelContext } from './boundedModelContext.js';
import { summarizeModelContext } from './modelContextSummarizer.js';
import { inferDefinitionId, prepareAgentModelRequest, resolveAgentDefinitionModel } from './modelMessages.js';
import { fitOversizedToolResults, modelInputBudget } from './modelRequestBudget.js';

export interface LoadAgentExecutionModelContextOptions {
  conversationId: string;
  signal: AbortSignal;
  /** Optional already-fenced values held by an active run generation. */
  definitionId?: string;
  definition?: AgentDefinition;
  route?: ResolvedAgentModelRoute;
  recentTurnsToKeep?: number;
  maxContextBytes?: number;
  keepToolBatches?: boolean;
  /** Explicitly run a legacy bounded compaction slice. Omit for a read-only load. */
  workMode?: 'foreground' | 'background';
  /** Optional tighter limits for this slice; Core hard caps both values. */
  workBudget?: Partial<ContextCompactionWorkBudget>;
  /** Notify the host that a later bounded slice should be enqueued. */
  onCompactionContinuationNeeded?: (progress: Readonly<ContextCompactionProgress>) => void;
}

export interface AgentExecutionModelContext {
  definitionId: string;
  definition: AgentDefinition;
  route: ResolvedAgentModelRoute;
  /** Persistent, bounded context after all retained summary controls are applied. */
  messages: ChatMessage[];
  hasUncoveredPrefix?: boolean;
}

export interface PrepareAgentExecutionModelRequestOptions extends LoadAgentExecutionModelContextOptions {
  stream: boolean;
  inputText?: string;
}

export interface PrepareLoadedAgentExecutionModelRequestOptions {
  conversationId: string;
  stream: boolean;
  signal: AbortSignal;
  inputText?: string;
  /** A workflow may compact the full prefix before applying last-resort result shortening. */
  deferToolResultFitting?: boolean;
}

export interface PreparedAgentExecutionModelRequest extends AgentExecutionModelContext {
  prepared: PreparedModelRequest & { provenance: PromptPreviewEntryProvenance[] };
}

/**
 * Resolve the same exact model route and persistent bounded context used by a
 * real AgentToolLoop iteration. Preview hosts call this function directly;
 * they never provide their own summarizer or load a resident UI snapshot.
 */
export async function loadAgentExecutionModelContext(
  context: AgentFrameworkContext,
  options: LoadAgentExecutionModelContextOptions,
): Promise<AgentExecutionModelContext> {
  const { conversationId, signal } = options;
  signal.throwIfAborted();
  const durableDefinitionId = options.definitionId ??
    await inferDefinitionId(context.storage, conversationId);
  signal.throwIfAborted();
  const definition = options.definition ??
    await resolveAgentDefinitionModel(context, durableDefinitionId, {
      conversationId,
      signal,
    });
  signal.throwIfAborted();
  if (!definition || definition.id !== durableDefinitionId) {
    throw new Error(`agent definition '${durableDefinitionId}' was not found`);
  }
  const route = options.route ?? await resolveExecutionModelRoute(context, definition, conversationId);
  const snapshot = await loadBoundedModelContext({
    storage: context.storage,
    conversationId,
    localNodeId: requireExecutionLocalNodeId(context.localNodeId),
    signal,
    keepToolBatches: options.keepToolBatches,
    ...(options.workMode === undefined ? {} : {
      summarize: (summaryMessages: readonly ChatMessage[], summarySignal: AbortSignal) => summarizeModelContext(route, summaryMessages, summarySignal),
    }),
    ...(options.recentTurnsToKeep === undefined
      ? {}
      : { recentTurnsToKeep: options.recentTurnsToKeep }),
    ...(options.maxContextBytes === undefined
      ? {}
      : { maxContextBytes: options.maxContextBytes }),
    ...(options.workMode === undefined ? {} : { workMode: options.workMode }),
    ...(options.workBudget === undefined ? {} : { workBudget: options.workBudget }),
    ...(options.workMode === undefined || options.onCompactionContinuationNeeded === undefined
      ? {}
      : { onCompactionContinuationNeeded: options.onCompactionContinuationNeeded }),
  });
  signal.throwIfAborted();
  return {
    definitionId: durableDefinitionId,
    definition,
    route,
    messages: snapshot.messages,
    ...(snapshot.hasUncoveredPrefix ? { hasUncoveredPrefix: true } : {}),
  };
}

/** Read-only preview, even when callers reuse a foreground/background options object. */
export async function prepareAgentExecutionModelRequest(
  context: AgentFrameworkContext,
  options: PrepareAgentExecutionModelRequestOptions,
): Promise<PreparedAgentExecutionModelRequest> {
  const loaded = await loadAgentExecutionModelContext(context, { ...options, workMode: undefined });
  return prepareLoadedAgentExecutionModelRequest(context, loaded, options);
}

/** Prepare an already fenced load result without re-resolving its route. */
export async function prepareLoadedAgentExecutionModelRequest(
  context: AgentFrameworkContext,
  loaded: AgentExecutionModelContext,
  options: PrepareLoadedAgentExecutionModelRequestOptions,
): Promise<PreparedAgentExecutionModelRequest> {
  options.signal.throwIfAborted();
  const runtimeAgent = context.resolveAgentRuntimeView
    ? await context.resolveAgentRuntimeView(options.conversationId, loaded.messages)
    : undefined;
  options.signal.throwIfAborted();
  const requestContext: AgentFrameworkContext = runtimeAgent === undefined
    ? { ...context, operationSignal: options.signal }
    : { ...context, operationSignal: options.signal, agent: runtimeAgent } as DefineToolAgentFrameworkContext;
  const prepared = await prepareAgentModelRequest(
    requestContext,
    loaded.definition,
    loaded.messages,
    {
      route: loaded.route,
      conversationId: options.conversationId,
      stream: options.stream,
      signal: options.signal,
      ...(options.inputText === undefined ? {} : { inputText: options.inputText }),
    },
  );
  options.signal.throwIfAborted();
  const budget = modelInputBudget(loaded.route, context.agentToolLoop?.autoCompact?.maxTokens);
  if (!options.deferToolResultFitting && budget !== undefined && prepared.request.messages.some(message => message.role === 'tool')) {
    prepared.request = fitOversizedToolResults(prepared.request, prepared.provenance, loaded.messages, budget);
  }
  return { ...loaded, prepared };
}

function requireExecutionLocalNodeId(localNodeId: string | undefined): string {
  const normalized = localNodeId?.trim();
  if (!normalized) throw new Error('localNodeId is required for model context compaction');
  return normalized;
}
