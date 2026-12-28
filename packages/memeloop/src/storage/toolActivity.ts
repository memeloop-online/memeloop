import type { ChatMessagePart } from '../conversation/types.js';
import { canonicalJsonBytes } from '../encoding/canonicalJson.js';

/** The list shows the answer or quoted messages; navigation and cursors stay in the structured result. */
export function conversationToolDisplayText(parts: readonly ChatMessagePart[]): string | undefined {
  const quotedText = (items: readonly unknown[], field: string) =>
    items.flatMap(item => {
      const text = item && typeof item === 'object' ? Reflect.get(item, field) as unknown : undefined;
      return typeof text === 'string' ? [text] : [];
    }).join('\n\n');
  const outputs: string[] = [];
  for (const part of parts) {
    if (part.type !== 'tool-result') continue;
    const value = part.payload;
    if (part.isError || !value || typeof value !== 'object' || !('conversationRef' in value)) return;
    if ('summary' in value && typeof value.summary === 'string') {
      outputs.push(value.summary);
    } else if (part.toolName === 'conversation-send' && 'delivery' in value && value.delivery && typeof value.delivery === 'object') {
      const delivery = value.delivery;
      if ('summary' in delivery && typeof delivery.summary === 'string') outputs.push(delivery.summary);
      else if ('messages' in delivery && Array.isArray(delivery.messages)) {
        outputs.push(quotedText(delivery.messages, 'preview'));
      }
    } else if (part.toolName === 'conversation-read-messages' && 'items' in value && Array.isArray(value.items)) {
      outputs.push(quotedText(value.items, 'content'));
    } else return;
  }
  return outputs.length ? outputs.join('\n\n') : undefined;
}

/** Optional list-only metadata. Older peers can safely omit this affordance. */
export interface ConversationToolActivity {
  kind: 'call' | 'result';
  name: string;
  callId?: string;
  parentCallId?: string;
  conversationRef?: { conversationId: string; messageId?: string; title?: string };
  input?: string;
  inputTruncated?: true;
  isError?: true;
}

const maximumActivityBytes = 8 * 1024;

function shortText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= limit;
}

function conversationReference(value: unknown): ConversationToolActivity['conversationRef'] {
  if (!value || typeof value !== 'object' || !('conversationId' in value) || !shortText(value.conversationId, 512)) return undefined;
  return {
    conversationId: value.conversationId,
    ...('messageId' in value && shortText(value.messageId, 512) ? { messageId: value.messageId } : {}),
    ...('title' in value && shortText(value.title, 256) ? { title: value.title } : {}),
  };
}

export function readConversationToolActivity(value: unknown): readonly ConversationToolActivity[] {
  if (!Array.isArray(value) || value.length > 16) return [];
  try {
    canonicalJsonBytes(value, { maxBytes: maximumActivityBytes, maxDepth: 3, maxNodes: 150 });
  } catch {
    return [];
  }
  const result: ConversationToolActivity[] = [];
  for (const item of value as unknown[]) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const row = item as Record<string, unknown>;
    if (
      (row.kind !== 'call' && row.kind !== 'result') ||
      typeof row.name !== 'string' || row.name.length === 0 || row.name.length > 512 ||
      (row.callId !== undefined && (typeof row.callId !== 'string' || row.callId.length > 512)) ||
      (row.input !== undefined && (typeof row.input !== 'string' || row.input.length > 2048)) ||
      (row.inputTruncated !== undefined && row.inputTruncated !== true) ||
      (row.isError !== undefined && row.isError !== true)
    ) return [];
    const reference = conversationReference(row.conversationRef);
    result.push({
      kind: row.kind,
      name: row.name,
      ...(row.callId === undefined ? {} : { callId: row.callId }),
      ...(shortText(row.parentCallId, 512) ? { parentCallId: row.parentCallId } : {}),
      ...(reference ? { conversationRef: reference } : {}),
      ...(row.input === undefined ? {} : { input: row.input }),
      ...(row.inputTruncated === true ? { inputTruncated: true } : {}),
      ...(row.isError === true ? { isError: true } : {}),
    });
  }
  return result;
}

export function projectConversationToolActivity(parts: readonly ChatMessagePart[], includeInput = true): readonly ConversationToolActivity[] {
  const result: ConversationToolActivity[] = [];
  for (const part of parts) {
    if (part.type !== 'tool-call' && part.type !== 'tool-result') continue;
    const parameters = part.type === 'tool-call' ? part.arguments : part.parameters;
    let input: string | undefined;
    let inputTruncated = false;
    if (parameters !== undefined && !includeInput) inputTruncated = true;
    if (parameters !== undefined && includeInput) {
      try {
        input = new TextDecoder().decode(canonicalJsonBytes(parameters, { maxBytes: 2048, maxDepth: 16, maxNodes: 500 }));
      } catch {
        // Do not serialize an unbounded input just to obtain a preview.
        inputTruncated = true;
      }
    }
    const reference = part.type === 'tool-result'
      ? conversationReference(part.payload && typeof part.payload === 'object' && 'conversationRef' in part.payload ? part.payload.conversationRef : undefined) ??
        (part.detailRef?.type === 'agent-run' ? conversationReference(part.detailRef) : undefined)
      : undefined;
    const item: ConversationToolActivity = {
      kind: part.type === 'tool-call' ? 'call' : 'result',
      name: part.toolName,
      ...(part.toolCallId ? { callId: part.toolCallId } : {}),
      ...(part.parentCallId ? { parentCallId: part.parentCallId } : {}),
      ...(reference ? { conversationRef: reference } : {}),
      ...(input === undefined ? {} : { input }),
      ...(inputTruncated ? { inputTruncated: true } : {}),
      ...(part.type === 'tool-result' && part.isError ? { isError: true } : {}),
    };
    const candidate = readConversationToolActivity([...result, item]);
    if (candidate.length === 0) break;
    result.push(item);
  }
  return result;
}
