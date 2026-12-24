import { type ChatMessage, getContextCompactionBoundary, isContextCompactionSummary } from '../../conversation/index.js';
import type { PreparedModelRequest } from '../../llm/prepareModelRequest.js';
import type { AgentFrameworkContext } from '../../types.js';
import { BoundedModelContextError, compactModelContextPrefix, loadBoundedModelContext } from './boundedModelContext.js';
import { createDefaultCompactionPolicy } from './defaultWorkflow.js';
import {
  type AgentExecutionModelContext,
  loadAgentExecutionModelContext,
  type LoadAgentExecutionModelContextOptions,
  type PreparedAgentExecutionModelRequest,
  prepareLoadedAgentExecutionModelRequest,
  type PrepareLoadedAgentExecutionModelRequestOptions,
} from './executionModelContext.js';
import { summarizeModelContextPages, summarizePreparedRequest } from './modelContextSummarizer.js';
import { estimateMessageTokens, estimateRequestTokens, fitOversizedToolResults, modelInputBudget } from './modelRequestBudget.js';

type HandoffMode = 'current' | 'free' | 'hot' | 'knowledge';

/** Installed on turn state by the workflow, not inferred from a send-mode ID. */
export interface WorkflowCompactionPolicy {
  readonly threshold?: number;
  readonly target: number;
  /** A minimal handoff uses the last safe cut, preserving pending inputs and the active tool batch. */
  readonly retention?: Readonly<Partial<Record<HandoffMode, 'minimal' | 'target'>>>;
  readonly manualModel?: 'current' | 'free';
  readonly noteHandoff?: boolean;
  readonly decide: (facts: { used: number; budget?: number; manual: boolean; knowledgeAvailable: boolean }) => HandoffMode | undefined;
  readonly instruction: (facts: { mode: HandoffMode; keepIndex?: number; firstRetained?: string; toolCallId?: string }) => string;
  readonly recovery: (reference: string) => string;
}

interface WorkflowOptions {
  policy?: WorkflowCompactionPolicy;
  compactFirst?: boolean;
}

/** An idle edit has no pending user message. Never create a synthetic turn to force a summary. */
export async function compactBeforeEdit(
  context: AgentFrameworkContext,
  options: { conversationId: string; definitionId: string; signal: AbortSignal },
): Promise<void> {
  const { conversationId, definitionId, signal } = options;
  const loaded = await loadAgentExecutionModelContext(context, { conversationId, signal, keepToolBatches: true });
  if (loaded.definitionId !== definitionId) throw new Error('Conversation identity changed');
  const { scriptReference, loopId } = loaded.definition;
  if (
    (loopId && loopId !== 'agent-tool-loop') || (scriptReference &&
      (scriptReference.kind !== 'builtin' || scriptReference.id !== 'builtin:agent-tool-loop/default'))
  ) {
    throw new Error('The selected workflow does not support an idle handoff');
  }
  if (loaded.hasUncoveredPrefix) throw new BoundedModelContextError('CONTEXT_BUDGET_EXCEEDED');
  const prefix = uncoveredPrefix(loaded.messages, loaded.messages.length);
  if (!prefix.some(message => !isContextCompactionSummary(message))) return;
  const policy = createDefaultCompactionPolicy(await context.getWorkflowSettings?.(loaded.definition));
  const mode = policy.decide({ used: 0, manual: true, knowledgeAvailable: false });
  if (!mode) throw new BoundedModelContextError('CONTEXT_COMPACTION_FAILED');
  const { prepared } = await prepareLoadedAgentExecutionModelRequest(context, loaded, { conversationId, signal, stream: true });
  const instruction = policy.instruction({ mode });
  const budget = modelInputBudget(prepared.route, context.agentToolLoop?.autoCompact?.maxTokens);
  const fits = budget === undefined || estimateRequestTokens(prepared.request) + estimateMessageTokens({ role: 'user', content: instruction }) <= budget;
  await compactModelContextPrefix({
    storage: context.storage,
    conversationId,
    localNodeId: context.localNodeId ?? '',
    signal,
    summarize: async (messages, summarySignal) => {
      if (mode === 'free' && context.resolveSmallModelRoute) {
        return summarizeModelContextPages(await context.resolveSmallModelRoute(), messages, summarySignal, instruction);
      }
      return fits
        ? summarizePreparedRequest(prepared, instruction, summarySignal)
        : summarizeModelContextPages(prepared.route, messages, summarySignal, instruction);
    },
  }, prefix);
}

function checkBudget(compiled: PreparedAgentExecutionModelRequest, budget?: number): PreparedAgentExecutionModelRequest {
  const { prepared, messages } = compiled;
  if (budget === undefined || estimateRequestTokens(prepared.request) <= budget) return compiled;
  const request = fitOversizedToolResults(prepared.request, prepared.provenance, messages, budget);
  if (estimateRequestTokens(request) > budget) throw new BoundedModelContextError('CONTEXT_BUDGET_EXCEEDED');
  return { ...compiled, prepared: { ...prepared, request } };
}

export async function loadWorkflowModelContext(
  context: AgentFrameworkContext,
  options: LoadAgentExecutionModelContextOptions & WorkflowOptions & { pendingMessageId?: string },
): Promise<AgentExecutionModelContext> {
  if (!options.policy) return loadAgentExecutionModelContext(context, { ...options, workMode: 'foreground' });
  // The host's approximate token count is not the storage envelope. A short
  // conversation may span many pages, without needing a semantic summary.
  const loadOptions = { ...options, maxContextBytes: undefined, workMode: undefined, keepToolBatches: true };
  let loaded = await loadAgentExecutionModelContext(context, loadOptions);
  const policy = options.policy;
  const manual = options.compactFirst === true;
  const mode = manual ? policy.decide({ used: 0, manual, knowledgeAvailable: false }) : undefined;
  const budget = modelInputBudget(loaded.route, context.agentToolLoop?.autoCompact?.maxTokens);
  const pendingIndex = manual
    ? loaded.messages.findIndex(message => message.messageId === options.pendingMessageId && isUserRoot(message))
    : -1;
  if (manual && pendingIndex < 0) throw new BoundedModelContextError('CONTEXT_COMPACTION_FAILED');
  if ((manual && pendingIndex > 0 || loaded.hasUncoveredPrefix) && budget !== undefined) {
    // Do not pay for catch-up or a cold summary when even the fixed prompt
    // and pending input alone cannot fit on the execution route.
    const messages = manual
      ? loaded.messages.slice(pendingIndex)
      : loaded.messages.filter(message => message.role === 'user').slice(-1);
    const minimum = await prepareLoadedAgentExecutionModelRequest(context, { ...loaded, messages }, { ...options, stream: true });
    checkBudget(minimum, budget);
  }
  let smallRoute: ReturnType<NonNullable<AgentFrameworkContext['resolveSmallModelRoute']>> | undefined;
  const summaryRoute = () =>
    mode === 'free' && context.resolveSmallModelRoute
      ? (smallRoute ??= context.resolveSmallModelRoute())
      : loaded.route;
  if (loaded.hasUncoveredPrefix) {
    // More than the hard in-memory envelope. Bound the catch-up independently
    // of the next model window and never drop the pending turn.
    if (!loaded.messages.some(isUserRoot)) throw new BoundedModelContextError('CONTEXT_BUDGET_EXCEEDED');
    const route = await summaryRoute();
    const instruction = policy.instruction({ mode: mode ?? 'hot' });
    const snapshot = await loadBoundedModelContext({
      ...loadOptions,
      storage: context.storage,
      localNodeId: context.localNodeId ?? '',
      summarize: (page, signal) => summarizeModelContextPages(route, page, signal, instruction),
      workMode: 'foreground',
    });
    loaded = { ...loaded, messages: snapshot.messages, hasUncoveredPrefix: false };
  }
  if (!manual || !mode) return loaded;
  const cut = loaded.messages.findIndex(message => message.messageId === options.pendingMessageId && isUserRoot(message));
  if (cut < 0) throw new BoundedModelContextError('CONTEXT_COMPACTION_FAILED');
  const prefix = uncoveredPrefix(loaded.messages, cut);
  if (!prefix.some(message => !isContextCompactionSummary(message))) return loaded;
  const instruction = policy.instruction({ mode });
  const route = await summaryRoute();
  const summary = await compactModelContextPrefix(
    {
      storage: context.storage,
      conversationId: options.conversationId,
      localNodeId: context.localNodeId ?? '',
      signal: options.signal,
      summarize: (messages, signal) => summarizeModelContextPages(route, messages, signal, instruction),
    },
    prefix,
    loaded.messages[cut],
  );
  return { ...loaded, messages: [summary, ...loaded.messages.slice(cut)] };
}

function isUserRoot(message: ChatMessage): boolean {
  return message.role === 'user' && message.turnId === message.messageId && message.metadata?.conversationInbox === undefined;
}

/** Do not advance coverage twice for a user root rehydrated across a long tool turn. */
function uncoveredPrefix(messages: readonly ChatMessage[], cut: number): ChatMessage[] {
  const summaries = messages.filter(isContextCompactionSummary);
  return messages.slice(0, cut).filter(message =>
    !isUserRoot(message) || !summaries.some(summary => message.originSequence <= (getContextCompactionBoundary(summary)?.coveredVersion[message.originNodeId] ?? 0))
  );
}

function chooseBoundary(
  loaded: PreparedAgentExecutionModelRequest,
  tokensToRemove: number,
): number {
  const { messages, prepared } = loaded;
  const costs = new Map(prepared.provenance.map((source, index) => [source.messageId, estimateMessageTokens(prepared.request.messages[index])]));
  let removed = 0;
  let lastCut = -1;
  let hasRawPrefix = false;
  let sawBatch = false;
  let activeRootCost = 0;
  const latestUser = messages.reduce((last, message, index) => isUserRoot(message) && message.metadata?.supplementToRunId === undefined ? index : last, -1);
  for (const [index, message] of messages.entries()) {
    // Newly delivered supplements and inbox messages must reach the ordinary
    // request verbatim, even though storage gives each supplement a user root.
    if (index > latestUser && message.role === 'user') break;
    const cost = costs.get(message.messageId) ?? 0;
    if (isUserRoot(message)) {
      sawBatch = false;
      activeRootCost = cost;
      if (hasRawPrefix) {
        lastCut = index;
        if (removed >= tokensToRemove) return index;
      }
    }
    if (index > latestUser && message.role === 'assistant' && message.parts.some(part => part.type === 'tool-call' && part.parentCallId === undefined)) {
      if (sawBatch && hasRawPrefix) {
        lastCut = index;
        if (removed - activeRootCost >= tokensToRemove) return index;
      }
      sawBatch = true;
    }
    removed += cost;
    hasRawPrefix ||= !isContextCompactionSummary(message);
  }
  return lastCut;
}

/** Only the active iteration may call a provider or write a handoff. */
export async function prepareWorkflowModelRequest(
  context: AgentFrameworkContext,
  loaded: AgentExecutionModelContext,
  options: PrepareLoadedAgentExecutionModelRequestOptions & WorkflowOptions,
): Promise<PreparedAgentExecutionModelRequest> {
  const compiled = await prepareLoadedAgentExecutionModelRequest(context, loaded, { ...options, deferToolResultFitting: true });
  const { policy, conversationId, signal } = options;
  const { prepared, messages } = compiled;
  const budget = modelInputBudget(prepared.route, context.agentToolLoop?.autoCompact?.maxTokens);
  if (!policy || options.compactFirst) return checkBudget(compiled, budget);
  const used = estimateRequestTokens(prepared.request);
  const mode = policy.decide({ used, budget, manual: false, knowledgeAvailable: context.workflowKnowledge !== undefined });
  if (!mode) return checkBudget(compiled, budget);
  const target = policy.retention?.[mode] === 'minimal' ? 0 : policy.target;
  const cut = chooseBoundary(compiled, used - (budget ?? used) * target);
  if (cut < 0) return checkBudget(compiled, budget);
  const activeRoot = messages.find(message => isUserRoot(message) && message.messageId === messages[cut].turnId);
  const prefix = uncoveredPrefix(messages, cut);
  const firstRetained = messages[cut];
  const root = activeRoot && activeRoot !== firstRetained ? [activeRoot] : [];
  const retained = [...root, ...messages.slice(cut)];
  if (budget !== undefined && used > budget) {
    const minimum = await prepareLoadedAgentExecutionModelRequest(context, { ...loaded, messages: retained }, options);
    checkBudget(minimum, budget);
  }
  const keepIndex = prepared.provenance.findIndex(entry => entry.messageId === firstRetained.messageId);
  const knowledge = mode === 'knowledge' ? context.workflowKnowledge : undefined;
  const instruction = policy.instruction({
    mode,
    keepIndex,
    firstRetained: firstRetained.content.slice(0, 96),
    toolCallId: firstRetained.parts.find(part => part.type === 'tool-call')?.toolCallId,
  });
  const summary = await compactModelContextPrefix(
    {
      storage: context.storage,
      conversationId,
      localNodeId: context.localNodeId ?? '',
      signal,
      summarize: async (selected, summarySignal) => {
        const extra = estimateMessageTokens({ role: 'user', content: instruction });
        const projected = new Set(prepared.provenance.map(entry => entry.messageId));
        let hot: PreparedModelRequest | undefined = selected.every(message => projected.has(message.messageId)) ? prepared : undefined;
        if (hot && budget !== undefined && used + extra > budget) {
          // The newest input may itself push us over the limit. Cut only the
          // complete retained suffix, never a tool-call/result pair.
          hot = { route: prepared.route, request: { ...prepared.request, messages: prepared.request.messages.slice(0, keepIndex) } };
          if (estimateRequestTokens(hot.request) + extra > budget) hot = undefined;
        }
        const route = mode === 'free' && context.resolveSmallModelRoute ? await context.resolveSmallModelRoute() : prepared.route;
        const text = hot && keepIndex > 0 && (mode === 'hot' || mode === 'knowledge')
          ? await summarizePreparedRequest(hot, instruction, summarySignal)
          : await summarizeModelContextPages(route, selected, summarySignal, policy.instruction({ mode }));
        if (!knowledge) return text;
        summarySignal.throwIfAborted();
        const endpoint = selected.at(-1)!;
        const title = `Memeloop/${conversationId}/${endpoint.originNodeId}-${endpoint.originSequence}-${endpoint.messageId}`;
        const reference = await knowledge.writeAndRead({ conversationId, title, text, signal: summarySignal });
        summarySignal.throwIfAborted();
        if (!reference.trim()) throw new BoundedModelContextError('CONTEXT_COMPACTION_FAILED');
        return policy.recovery(reference);
      },
    },
    prefix,
    firstRetained,
  );
  const next = { ...loaded, messages: [summary, ...retained] };
  return checkBudget(await prepareLoadedAgentExecutionModelRequest(context, next, options), budget);
}
