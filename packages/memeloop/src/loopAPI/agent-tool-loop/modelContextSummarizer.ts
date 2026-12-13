import type { ChatMessage } from '../../conversation/index.js';
import { type PreparedModelRequest, prepareModelRequest, type ResolvedAgentModelRoute } from '../../llm/prepareModelRequest.js';
import { BOUNDED_MODEL_CONTEXT_LIMITS, BoundedModelContextError } from './boundedModelContext.js';
import { streamLlm } from './llmStream.js';
import { estimateRequestTokens, modelInputBudget } from './modelRequestBudget.js';
import { NativeModelStreamAccumulator } from './nativeStreamAccumulator.js';
import { buildSemanticModelContextSummaryPrompt, SemanticModelContextProjectionError } from './semanticModelContextProjection.js';

const summaryTextEncoder = new TextEncoder();

/** Exact-route bounded summarizer for explicit legacy compaction slices. */
export async function summarizeModelContext(
  route: ResolvedAgentModelRoute,
  messages: readonly ChatMessage[],
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const prompt = buildSemanticModelContextSummaryPrompt(messages);
  const prepared = prepareModelRequest({
    route,
    conversationId: messages[0].conversationId,
    messages: [{
      role: 'user',
      content: prompt,
    }],
    stream: true,
    toolChoice: 'none',
    signal,
  });
  return collectSummary(prepared, signal);
}

/** Preserve the entire compiled provider prefix, including goals, tool schemas and cache key. */
export async function summarizePreparedRequest(
  prepared: PreparedModelRequest,
  instruction: string,
  signal: AbortSignal,
): Promise<string> {
  const request = {
    ...prepared.request,
    messages: [...prepared.request.messages, { role: 'user' as const, content: instruction }],
  };
  return collectSummary({ ...prepared, request }, signal);
}

/** Cold compaction sends only the selected prefix. Fold pages into one durable result. */
export async function summarizeModelContextPages(
  route: ResolvedAgentModelRoute,
  messages: readonly ChatMessage[],
  signal: AbortSignal,
  instruction: string,
): Promise<string> {
  const maxOutputTokens = Math.min(
    4096,
    route.limit?.output ?? Infinity,
    route.parameters.maxOutputTokens ?? Infinity,
    route.limit?.context ? Math.ceil(route.limit.context / 10) : Infinity,
  );
  const summaryRoute = { ...route, parameters: { ...route.parameters, maxOutputTokens } };
  const budget = modelInputBudget(summaryRoute) ?? Infinity;
  let prior: ChatMessage | undefined;
  let offset = 0;
  for (let call = 0; offset < messages.length; call += 1) {
    signal.throwIfAborted();
    if (call >= BOUNDED_MODEL_CONTEXT_LIMITS.maximumProviderCallsPerSlice) {
      throw new BoundedModelContextError('CONTEXT_BUDGET_EXCEEDED');
    }
    let count = Math.min(messages.length - offset, BOUNDED_MODEL_CONTEXT_LIMITS.candidateMessages);
    let prepared: PreparedModelRequest | undefined;
    while (count > 0) {
      const page = messages.slice(offset, offset + count);
      if (prior) page.unshift(prior);
      try {
        const candidate = prepareModelRequest({
          route: summaryRoute,
          conversationId: messages[offset].conversationId,
          messages: [{ role: 'user', content: buildSemanticModelContextSummaryPrompt(page, instruction) }],
          stream: true,
          toolChoice: 'none',
          signal,
        });
        if (estimateRequestTokens(candidate.request) <= budget) {
          prepared = candidate;
          break;
        }
      } catch (error) {
        if (!(error instanceof SemanticModelContextProjectionError) || error.code === 'INVALID_SOURCE') throw error;
      }
      count = Math.floor(count / 2);
    }
    if (!prepared) throw new BoundedModelContextError('CONTEXT_BUDGET_EXCEEDED');
    const content = await collectSummary(prepared, signal);
    const source = messages[offset];
    prior = {
      conversationId: source.conversationId,
      messageId: source.messageId,
      turnId: source.turnId,
      originNodeId: source.originNodeId,
      originSequence: source.originSequence,
      timestamp: source.timestamp,
      lamportClock: source.lamportClock,
      role: 'assistant',
      content,
      parts: [{ type: 'text', text: content }],
      metadata: { compacted: true },
    };
    offset += count;
  }
  if (!prior) throw new BoundedModelContextError('CONTEXT_COMPACTION_FAILED');
  return prior.content;
}

async function collectSummary(prepared: PreparedModelRequest, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const linked = createLinkedAbortController(signal);
  const timeout = setTimeout(() => {
    linked.controller.abort(new Error('context summary timed out'));
  }, 120_000);
  let summaryBytes = 0;
  const accumulator = new NativeModelStreamAccumulator();
  try {
    for await (const part of streamLlm(prepared.route.provider, { ...prepared.request, signal: linked.controller.signal })) {
      linked.controller.signal.throwIfAborted();
      if (part.type === 'finish' && ['length', 'content-filter', 'error', 'tool-calls', 'cancelled'].includes(part.finishReason)) {
        throw new Error('context summarizer did not finish its handoff');
      }
      accumulator.apply(part);
      if (part.type === 'text-delta') {
        summaryBytes += summaryTextEncoder.encode(part.text).byteLength;
        if (summaryBytes > BOUNDED_MODEL_CONTEXT_LIMITS.maximumSummaryBytes) {
          linked.controller.abort(new Error('context summary exceeded its byte budget'));
          throw new Error('context summary exceeded its byte budget');
        }
      }
    }
  } finally {
    clearTimeout(timeout);
    linked.dispose();
  }
  linked.controller.signal.throwIfAborted();
  const result = accumulator.finalize();
  if (result.nativeCalls.length > 0) throw new Error('context summarizer returned a tool call');
  const summary = result.assistantText;
  if (summary.trim().length < 10) throw new Error('context summarizer returned no usable summary');
  return summary;
}

function createLinkedAbortController(parent: AbortSignal): {
  controller: AbortController;
  dispose(): void;
} {
  const controller = new AbortController();
  const abortFromParent = () => {
    controller.abort(parent.reason);
  };
  if (parent.aborted) abortFromParent();
  else parent.addEventListener('abort', abortFromParent, { once: true });
  return {
    controller,
    dispose: () => {
      parent.removeEventListener('abort', abortFromParent);
    },
  };
}
