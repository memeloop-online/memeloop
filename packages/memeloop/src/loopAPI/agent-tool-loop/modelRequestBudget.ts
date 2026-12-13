import type { PromptPreviewEntryProvenance } from '../../agent-management/types.js';
import type { ChatMessage } from '../../conversation/index.js';
import type { ResolvedAgentModelRoute } from '../../llm/prepareModelRequest.js';
import type { PortableLlmMessage, PortableLlmRequest } from '../../llm/request.js';

const encoder = new TextEncoder();

/** Token estimates describe one outgoing request, never cumulative billed usage. */
export function estimateMessageTokens(message: PortableLlmMessage): number {
  const text = JSON.stringify(message, (_key, value: unknown) => value instanceof Uint8Array ? undefined : value);
  let bytes = encoder.encode(text).byteLength;
  if (Array.isArray(message.content)) {
    for (const part of message.content) {
      // Do not stringify image bytes as millions of numeric keys. Exact vision
      // tokens depend on the provider's scaling and tiling policy.
      if (part.type === 'image') bytes += 3_584;
      else if (part.type === 'file' && part.data.type === 'bytes') bytes += part.data.bytes.byteLength;
    }
  }
  return Math.ceil(bytes / 3.5);
}

export function estimateRequestTokens(request: PortableLlmRequest): number {
  const schemaBytes = encoder.encode(JSON.stringify({ tools: request.tools, output: request.output })).byteLength;
  return request.messages.reduce((count, message) => count + estimateMessageTokens(message), Math.ceil(schemaBytes / 3.5));
}

export function modelInputBudget(
  route: ResolvedAgentModelRoute,
  configuredWindow?: number,
  requestedOutput = route.parameters.maxOutputTokens,
): number | undefined {
  const window = route.limit?.context ?? configuredWindow;
  if (window === undefined) return route.limit?.input;
  const reserve = Math.min(
    route.limit?.output ?? Infinity,
    requestedOutput ?? Math.min(8192, Math.ceil(window / 10)),
  );
  return Math.max(0, Math.min(route.limit?.input ?? Infinity, window - reserve));
}

/**
 * There may be no older turn to compact. In that case bound only the wire
 * result bodies, leaving the user, attachments, call ID and entire batch intact.
 * A reference always points back to the unmodified, durable result message.
 */
export function fitOversizedToolResults(
  request: PortableLlmRequest,
  provenance: readonly PromptPreviewEntryProvenance[],
  history: readonly ChatMessage[],
  budget: number,
): PortableLlmRequest {
  if (estimateRequestTokens(request) <= budget) return request;
  const sources = new Map(history.map(item => [item.messageId, item]));
  const messages = request.messages.map((message, index): PortableLlmMessage => {
    if (message.role !== 'tool') return message;
    const source = sources.get(provenance[index]?.messageId ?? '');
    if (!source) return message;
    const content = message.content.map(part => {
      const saved = source.parts.find(item => item.type === 'tool-result' && item.toolCallId === part.toolCallId);
      const detail = saved?.type === 'tool-result' ? saved.detailRef ?? source.detailRef : source.detailRef;
      const reference = JSON.stringify({ messageId: source.messageId, toolCallId: part.toolCallId, detail });
      const value = typeof part.output.value === 'string' ? part.output.value : JSON.stringify(part.output.value);
      const preview = `${value.slice(0, 256)}\n[Result shortened to fit this request. Full result: ${reference}]`;
      if (preview.length >= value.length) return part;
      return {
        ...part,
        output: { type: part.output.type.startsWith('error') ? 'error-text' as const : 'text' as const, value: preview },
      };
    });
    return { ...message, content };
  });
  return { ...request, messages };
}
