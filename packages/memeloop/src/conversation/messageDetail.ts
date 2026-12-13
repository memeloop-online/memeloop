import type { ChatMessage } from './types.js';

/** Host-to-UI detail pages have a smaller budget than full-content/export streams. */
export const MESSAGE_DETAIL_PAGE_MAX_BYTES = 32 * 1024;
export const MESSAGE_DETAIL_FIELDS = ['parts', 'toolCalls', 'attachments', 'reasoning_content'] as const;
export type MessageDetailField = typeof MESSAGE_DETAIL_FIELDS[number];
export type MessageDetailIdentity = Pick<ChatMessage, 'conversationId' | 'messageId' | 'turnId' | 'originNodeId' | 'originSequence' | 'timestamp' | 'lamportClock'>;
export interface MessageDetailSelection {
  toolInput?: { callId?: string; name: string; index: number };
  toolResult?: boolean;
  omittedFields?: readonly MessageDetailField[];
}
export interface MessageDetailPageRequest extends MessageDetailSelection {
  identity: MessageDetailIdentity;
  cursor?: string;
  maxBytes: number;
}
export interface MessageDetailTextPage {
  text: string;
  itemCount: number;
  truncated: boolean;
  nextCursor?: string;
}
export interface MessageDetailByteSpan {
  offset: number;
  length: number;
}
export interface MessageDetailTextIndex {
  version: 1;
  content: MessageDetailByteSpan;
  fields: Partial<Record<MessageDetailField, MessageDetailByteSpan>>;
  tools: Array<MessageDetailByteSpan & { name: string; callId?: string }>;
}

/** Shared by the Web/Native argument view and durable host detail projections. */
export function formatToolArguments(value: unknown): string {
  function lines(input: unknown, padding: string, label = ''): string[] {
    const prefix = padding + (label ? `${label}: ` : '');
    if (input == null || input === '') return [];
    if (typeof input === 'string' || typeof input === 'number' || typeof input === 'boolean') return [`${prefix}${input}`];
    if (typeof input !== 'object') return [];
    const entries = Array.isArray(input)
      ? input.flatMap((item, index) => lines(item, padding + '  ', String(index + 1)))
      : Object.entries(input).flatMap(([key, item]) => lines(item, label ? padding + '  ' : padding, key));
    return label && entries.length ? [`${padding}${label}:`, ...entries] : entries;
  }
  return lines(value, '').join('\n');
}

/** Small messages use the bounded compatibility reader; hidden receipts never need display copies. */
export function shouldIndexMessageDetail(message: Pick<ChatMessage, 'hidden'>, canonicalBytes: number): boolean {
  return message.hidden !== true && canonicalBytes > MESSAGE_DETAIL_PAGE_MAX_BYTES - 1024;
}

/** Build once while the canonical message is already resident for event projection. */
export function createMessageDetailTextProjection(message: ChatMessage): { bytes: Uint8Array; index: MessageDetailTextIndex } {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let length = 0;
  const append = (text: string): MessageDetailByteSpan => {
    const bytes = encoder.encode(text);
    const span = { offset: length, length: bytes.byteLength };
    length += bytes.byteLength;
    chunks.push(bytes);
    return span;
  };
  const index: MessageDetailTextIndex = { version: 1, content: append(message.content), fields: {}, tools: [] };
  for (const field of MESSAGE_DETAIL_FIELDS) {
    if (message[field] !== undefined) index.fields[field] = append(JSON.stringify({ [field]: message[field] }, null, 2).slice(2, -2));
  }
  for (const part of message.parts) {
    if (part.type !== 'tool-call' && part.type !== 'tool-result') continue;
    index.tools.push({
      ...append(formatToolArguments(part.type === 'tool-call' ? part.arguments : part.parameters)),
      name: part.toolName,
      ...(part.toolCallId === undefined ? {} : { callId: part.toolCallId }),
    });
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, index };
}

export interface MessageDetailTextSource {
  length: number;
  /** Returns only the requested bytes. Never materialize an entire message here. */
  read(offset: number, maxBytes: number): Promise<Uint8Array>;
}

/** Portable byte paging for Desktop, Web and Native storage adapters. */
export async function readMessageDetailTextPage(
  sources: readonly MessageDetailTextSource[],
  scope: string,
  request: Pick<MessageDetailPageRequest, 'cursor' | 'maxBytes'>,
): Promise<MessageDetailTextPage> {
  if (!Number.isSafeInteger(request.maxBytes) || request.maxBytes < 256 || request.maxBytes > 256 * 1024) throw new RangeError('invalid message detail byte budget');
  const budget = Math.min(request.maxBytes, MESSAGE_DETAIL_PAGE_MAX_BYTES);
  const prefix = `message-detail:v2:${scope}:`;
  let sourceIndex = 0;
  let offset = 0;
  if (request.cursor !== undefined) {
    if (!request.cursor.startsWith(prefix)) throw new Error('message detail cursor does not match its source');
    const match = /^(0|[1-9]\d*):(0|[1-9]\d*)$/.exec(request.cursor.slice(prefix.length));
    if (!match) throw new Error('invalid message detail cursor');
    sourceIndex = Number(match[1]);
    offset = Number(match[2]);
    if (!Number.isSafeInteger(sourceIndex) || !Number.isSafeInteger(offset) || sourceIndex >= sources.length || offset > sources[sourceIndex].length) {
      throw new Error('invalid message detail cursor');
    }
  }
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let readBytes = 0;
  const page = (value: string, index: number, position: number): MessageDetailTextPage => {
    while (index < sources.length && position === sources[index].length) {
      index += 1;
      position = 0;
    }
    const nextCursor = index < sources.length ? `${prefix}${index}:${position}` : undefined;
    return { text: value, itemCount: 1, truncated: nextCursor !== undefined, ...(nextCursor === undefined ? {} : { nextCursor }) };
  };
  while (sourceIndex < sources.length) {
    const source = sources[sourceIndex];
    if (offset === source.length) {
      sourceIndex += 1;
      offset = 0;
      continue;
    }
    const remaining = budget - readBytes;
    if (remaining < 4) break;
    const bytes = await source.read(offset, Math.min(source.length - offset, remaining));
    if (bytes.byteLength === 0 || bytes.byteLength > remaining || offset + bytes.byteLength > source.length) throw new Error('invalid message detail byte range');
    readBytes += bytes.byteLength;
    let end = bytes.byteLength;
    if (offset + end < source.length) {
      let start = end - 1;
      while (start >= 0 && (bytes[start] & 0xC0) === 0x80) start -= 1;
      if (start < 0) throw new Error('message detail offset splits UTF-8');
      const lead = bytes[start];
      const width = lead < 0x80 ? 1 : lead < 0xE0 ? 2 : lead < 0xF0 ? 3 : 4;
      if (start + width > end) end = start;
    }
    const fragment = decoder.decode(bytes.subarray(0, end));
    // Account for JSON escaping and the continuation cursor in the actual wire budget.
    let low = 0;
    let high = fragment.length;
    let take = 0;
    while (low <= high) {
      let candidate = Math.floor((low + high) / 2);
      if (candidate > 0 && /[\uD800-\uDBFF]/u.test(fragment[candidate - 1])) candidate -= 1;
      const nextOffset = offset + encoder.encode(fragment.slice(0, candidate)).byteLength;
      if (encoder.encode(JSON.stringify(page(text + fragment.slice(0, candidate), sourceIndex, nextOffset))).byteLength <= budget) {
        take = candidate;
        low = candidate + (candidate < fragment.length && /[\uD800-\uDBFF]/u.test(fragment[candidate]) ? 2 : 1);
      } else high = candidate - 1;
    }
    if (take === 0 && text.length === 0) throw new RangeError('message detail budget cannot represent a character');
    text += fragment.slice(0, take);
    offset += encoder.encode(fragment.slice(0, take)).byteLength;
    if (take < fragment.length || end < bytes.byteLength) break;
  }
  return page(text, sourceIndex, offset);
}
