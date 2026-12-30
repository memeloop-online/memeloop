import { type ChatMessage, type ChatToolResultPart, getContextCompactionBoundary, isContextCompactionSummary } from '../../conversation/index.js';
import type { PreparedModelRequest, ResolvedAgentModelRoute } from '../../llm/prepareModelRequest.js';
import { flattenPrompts } from '../../promptUtilities/promptConcat.js';
import type { WorkflowContext } from '../../types.js';
import { BoundedModelContextError, compactModelContextPrefix, loadBoundedModelContext } from './boundedModelContext.js';
import {
  type AgentExecutionModelContext,
  loadAgentExecutionModelContext,
  type LoadAgentExecutionModelContextOptions,
  type PreparedAgentExecutionModelRequest,
  prepareLoadedAgentExecutionModelRequest,
  type PrepareLoadedAgentExecutionModelRequestOptions,
} from './executionModelContext.js';
import { resolveIdleCompaction } from './idleCompaction.js';
import { summarizeModelContextPages, summarizePreparedRequest } from './modelContextSummarizer.js';
import { estimateMessageTokens, estimateRequestTokens, fitOversizedToolResults, modelInputBudget } from './modelRequestBudget.js';

/** A workflow can use the cached request, project a prefix onto a different
 * model, or supply its own recovery text without calling a model at all. */
export interface ContextSlice {
  readonly messages: readonly ChatMessage[];
  readonly keepIndex?: number;
  readonly smallModel?: () => Promise<ResolvedAgentModelRoute>;
  prompt(slot: string): string;
  prefix(instruction: string): Promise<string | undefined>;
  pages(instruction: string, route?: ResolvedAgentModelRoute): Promise<string>;
}

type Render = (slice: ContextSlice) => Promise<string>;
type ContextDecision =
  | { type: 'append'; text: string; slot?: string }
  | { type: 'replace'; target: number; resumePrompt?: string; render: Render }
  | undefined;

/** Installed on turn state by the workflow, not inferred from a send-mode ID. */
export interface WorkflowCompactionPolicy {
  readonly manual?: Render;
  readonly overflow?: Render;
  readonly onToolResult?: (result: Readonly<ChatToolResultPart>) => void;
  readonly decide: (facts: {
    used: number;
    budget?: number;
    hasTool(name: string): boolean;
    toolInputSchema?(name: string): Readonly<Record<string, unknown>> | undefined;
    fits(text: string): boolean;
    prompt(slot: string): string;
  }) => ContextDecision | Promise<ContextDecision>;
}

function promptReader({ definition }: AgentExecutionModelContext) {
  return (slot: string) => {
    const trees = definition.contributions?.promptTrees;
    if (!trees || !Object.hasOwn(trees, slot)) return '';
    return flattenPrompts(trees[slot]).map(message => message.content).join('\n');
  };
}

function createSlice(
  context: WorkflowContext,
  loaded: AgentExecutionModelContext,
  messages: readonly ChatMessage[],
  signal: AbortSignal,
  prepared?: PreparedModelRequest,
  keepIndex?: number,
): ContextSlice {
  const { route } = loaded;
  const budget = modelInputBudget(route, context.agentToolLoop?.autoCompact?.maxTokens);
  return {
    messages,
    prompt: promptReader(loaded),
    keepIndex,
    smallModel: context.resolveSmallModelRoute?.bind(context),
    async prefix(instruction) {
      if (!prepared || (keepIndex !== undefined && keepIndex <= 0)) return undefined;
      const fits = (request: PreparedModelRequest['request']) =>
        budget === undefined ||
        estimateRequestTokens(request) + estimateMessageTokens({ role: 'user', content: instruction }) <= budget;
      // The wire format may split or coalesce messages. Do not ask a model to
      // infer a numeric boundary; send precisely the cached prefix being replaced.
      // An idle edit replaces the entire old context; it has no retained tail.
      const request = keepIndex === undefined ? prepared.request : { ...prepared.request, messages: prepared.request.messages.slice(0, keepIndex) };
      if (fits(request)) return summarizePreparedRequest({ ...prepared, request }, instruction, signal);
      return undefined;
    },
    pages: (instruction, selected = route) => summarizeModelContextPages(selected, messages, signal, instruction),
  };
}

interface WorkflowOptions {
  policy?: WorkflowCompactionPolicy;
  compactFirst?: boolean;
}

/** An idle edit has no pending user message. Never create a synthetic turn to force a summary. */
export async function compactBeforeEdit(
  context: WorkflowContext,
  options: { conversationId: string; definitionId: string; signal: AbortSignal },
): Promise<void> {
  const { conversationId, definitionId, signal } = options;
  const loaded = await loadAgentExecutionModelContext(context, { conversationId, signal, keepToolBatches: true });
  if (loaded.definitionId !== definitionId) throw new Error('Conversation identity changed');
  const { manual } = await resolveIdleCompaction(context, loaded.definition, conversationId);
  if (!manual) throw new Error('The selected workflow does not support an idle handoff');
  if (loaded.hasUncoveredPrefix) throw new BoundedModelContextError('CONTEXT_BUDGET_EXCEEDED');
  const prefix = uncoveredPrefix(loaded.messages, loaded.messages.length);
  if (!prefix.some(message => !isContextCompactionSummary(message))) return;
  const { prepared } = await prepareLoadedAgentExecutionModelRequest(context, loaded, { conversationId, signal, stream: true });
  await compactModelContextPrefix({
    storage: context.storage,
    conversationId,
    localNodeId: context.localNodeId ?? '',
    signal,
    summarize: (messages, summarySignal) => manual(createSlice(context, loaded, messages, summarySignal, prepared)),
  }, prefix);
}

function checkBudget(compiled: PreparedAgentExecutionModelRequest, budget?: number, used?: number): PreparedAgentExecutionModelRequest {
  const { prepared, messages } = compiled;
  if (budget === undefined) return compiled;
  const request = fitOversizedToolResults(prepared.request, prepared.provenance, messages, budget, used);
  if (request === prepared.request) return compiled;
  if (estimateRequestTokens(request) > budget) throw new BoundedModelContextError('CONTEXT_BUDGET_EXCEEDED');
  return { ...compiled, prepared: { ...prepared, request } };
}

export async function loadWorkflowModelContext(
  context: WorkflowContext,
  options: LoadAgentExecutionModelContextOptions & WorkflowOptions & { pendingMessageId?: string },
): Promise<AgentExecutionModelContext> {
  // The host's approximate token count is not the storage envelope. A short
  // conversation may span many pages, without needing a semantic summary.
  const loadOptions = { ...options, maxContextBytes: undefined, workMode: undefined, keepToolBatches: true };
  let loaded = await loadAgentExecutionModelContext(context, loadOptions);
  const policy = options.policy;
  const manual = options.compactFirst === true;
  const render = manual ? policy?.manual : policy?.overflow;
  if (manual && !render) throw new BoundedModelContextError('CONTEXT_COMPACTION_FAILED');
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
  if (loaded.hasUncoveredPrefix) {
    // More than the hard in-memory envelope. Bound the catch-up independently
    // of the next model window and never drop the pending turn.
    if (!loaded.messages.some(isUserRoot)) throw new BoundedModelContextError('CONTEXT_BUDGET_EXCEEDED');
    if (!render) throw new BoundedModelContextError('CONTEXT_BUDGET_EXCEEDED');
    const snapshot = await loadBoundedModelContext({
      ...loadOptions,
      storage: context.storage,
      localNodeId: context.localNodeId ?? '',
      summarize: (page, signal) => render(createSlice(context, loaded, page, signal)),
      workMode: 'foreground',
    });
    loaded = { ...loaded, messages: snapshot.messages, hasUncoveredPrefix: false };
  }
  if (!manual || !render) return loaded;
  const cut = loaded.messages.findIndex(message => message.messageId === options.pendingMessageId && isUserRoot(message));
  if (cut < 0) throw new BoundedModelContextError('CONTEXT_COMPACTION_FAILED');
  const prefix = uncoveredPrefix(loaded.messages, cut);
  if (!prefix.some(message => !isContextCompactionSummary(message))) return loaded;
  const summary = await compactModelContextPrefix(
    {
      storage: context.storage,
      conversationId: options.conversationId,
      localNodeId: context.localNodeId ?? '',
      signal: options.signal,
      summarize: (messages, signal) => render(createSlice(context, loaded, messages, signal)),
    },
    prefix,
    loaded.messages[cut],
  );
  return { ...loaded, messages: [summary, ...loaded.messages.slice(cut)] };
}

function resetBoundary(messages: PreparedAgentExecutionModelRequest['messages']): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === 'tool' && message.parts.some(part => part.type === 'tool-result' && part.parentCallId === undefined)) {
      return index + 1;
    }
  }
  return -1;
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

// Keep the same transient user prefix across tool steps of this workflow only.
const resumeByPolicy = new WeakMap<WorkflowCompactionPolicy, { summaryId: string; text: string }>();

/** Only the active iteration may call a provider or write a handoff. */
export async function prepareWorkflowModelRequest(
  context: WorkflowContext,
  loaded: AgentExecutionModelContext,
  options: PrepareLoadedAgentExecutionModelRequestOptions & WorkflowOptions,
): Promise<PreparedAgentExecutionModelRequest> {
  const compiled = await prepareLoadedAgentExecutionModelRequest(context, loaded, { ...options, deferToolResultFitting: true });
  const { policy, conversationId, signal } = options;
  const { prepared, messages } = compiled;
  const budget = modelInputBudget(prepared.route, context.agentToolLoop?.autoCompact?.maxTokens);
  const resume = policy && resumeByPolicy.get(policy);
  if (resume && messages[0]?.messageId === resume.summaryId) {
    const first = prepared.request.messages.findIndex(message => message.role !== 'system');
    appendPrompt(compiled, resume.text, undefined, first < 0 ? undefined : first);
  }
  if (!policy || options.compactFirst) return checkBudget(compiled, budget);
  const used = estimateRequestTokens(prepared.request);
  const permittedTool = (name: string) => prepared.executionTools.find(tool => tool.name === name && prepared.acceptsCall(name));
  const decision = await policy.decide({
    used,
    budget,
    prompt: promptReader(loaded),
    hasTool: name => Boolean(permittedTool(name)),
    toolInputSchema: name => {
      const schema = permittedTool(name)?.inputSchema;
      return schema && structuredClone(schema);
    },
    fits: text => budget === undefined || used + estimateMessageTokens({ role: 'user', content: text }) <= budget,
  });
  signal.throwIfAborted();
  if (!decision) return checkBudget(compiled, budget, used);
  if (decision.type === 'append') {
    appendPrompt(compiled, decision.text, decision.slot);
    return checkBudget(compiled, budget);
  }
  const cut = decision.target === 0 ? resetBoundary(messages) : chooseBoundary(compiled, used - (budget ?? used) * decision.target);
  if (cut < 0) return checkBudget(compiled, budget, used);
  const activeRoot = decision.target === 0 ? undefined : messages.find(message => isUserRoot(message) && message.messageId === messages[cut].turnId);
  const prefix = uncoveredPrefix(messages, cut);
  const firstRetained = messages[cut];
  const root = activeRoot && activeRoot !== firstRetained ? [activeRoot] : [];
  const retained = [...root, ...messages.slice(cut)];
  if (budget !== undefined && used > budget) {
    const minimum = await prepareLoadedAgentExecutionModelRequest(context, { ...loaded, messages: retained }, options);
    checkBudget(minimum, budget);
  }
  const keepIndex = firstRetained ? prepared.provenance.findIndex(entry => entry.messageId === firstRetained.messageId) : undefined;
  const projected = new Set(prepared.provenance.map(entry => entry.messageId));
  const summary = await compactModelContextPrefix(
    {
      storage: context.storage,
      conversationId,
      localNodeId: context.localNodeId ?? '',
      signal,
      summarize: (selected, summarySignal) =>
        decision.render(createSlice(
          context,
          loaded,
          selected,
          summarySignal,
          keepIndex !== undefined && keepIndex > 0 && selected.every(message => projected.has(message.messageId)) ? prepared : undefined,
          keepIndex,
        )),
    },
    prefix,
    firstRetained,
  );
  const next = { ...loaded, messages: [summary, ...retained] };
  const reset = await prepareLoadedAgentExecutionModelRequest(context, next, options);
  if (decision.target === 0 && decision.resumePrompt && reset.prepared.request.messages.every(message => message.role === 'system')) {
    resumeByPolicy.set(policy, { summaryId: summary.messageId, text: decision.resumePrompt });
    appendPrompt(reset, decision.resumePrompt);
  }
  return checkBudget(reset, budget);
}

function appendPrompt({ prepared }: PreparedAgentExecutionModelRequest, text: string, slot?: string, index = prepared.request.messages.length) {
  // A workflow reminder is part of this request, not a synthetic user turn.
  const messages = [...prepared.request.messages];
  messages.splice(index, 0, { role: 'user', content: text });
  prepared.request = { ...prepared.request, messages };
  prepared.provenance.splice(index, 0, { source: 'prompt', ...(slot && { promptPath: [{ id: 'promptTrees' }, { id: slot }] }) });
}
