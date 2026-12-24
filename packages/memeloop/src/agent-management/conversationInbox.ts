import { graphemeSegments } from 'unicode-segmenter/grapheme';
import { type ChatMessage, conversationEventToMessage } from '../conversation/index.js';
import { sha256HexSync } from '../encoding/sha256.js';
import type { ConversationFullContentMessagePage, FullAgentStorage } from '../storage/ports.js';
import { conversationInboxReceiptId } from './conversationInboxMessage.js';

export interface ConversationInboxReference {
  messageId: string;
  author: string;
  preview: string;
}
export interface ConversationInboxDelivery {
  deliveryId: string;
  sourceConversationId: string;
  sourceTitle: string;
  targetConversationId: string;
  messages: ConversationInboxReference[];
  summary?: string;
  /** Stable semantic send intent, independent of generated summary text. */
  requestDigest?: string;
  sequence: number;
  createdAt: number;
}
export interface ConversationInboxBatch {
  conversationId: string;
  /** Stable identity of a safe model-request boundary, not the whole run. */
  batchId: string;
  createdAt: number;
  deliveries: ConversationInboxDelivery[];
}

/** Implement with indexed SQLite/event queries; do not load or rewrite the entire inbox. */
export interface ConversationInboxStore {
  getDelivery(sourceConversationId: string, deliveryId: string): Promise<ConversationInboxDelivery | undefined>;
  /** Atomic unique(sourceConversationId, deliveryId); return original on identical replay, reject conflicting source IDs/target/summary. */
  appendDeliveryIfAbsent(delivery: Omit<ConversationInboxDelivery, 'sequence'>): Promise<ConversationInboxDelivery>;
  /** Atomically snapshot/claim the oldest pending rows. Persist empty snapshots too; a replay returns that exact batch. */
  freezeBatch(input: { conversationId: string; batchId: string; limit: number; maxBytes: number; createdAt: number }): Promise<ConversationInboxBatch>;
}
export interface ConversationInboxHost {
  /** Existence + access for ONE bound user. Neither tools nor requests may choose another user/principal. */
  canAccessConversation(conversationId: string): Promise<boolean>;
  store: ConversationInboxStore;
  storage:
    & Pick<FullAgentStorage, 'getConversationMeta' | 'getMessageById' | 'getMessagePage' | 'getFullContentMessagePage'>
    & Partial<Pick<FullAgentStorage, 'appendLocalEvent' | 'appendLocalEventsAtomic'>>;
  localNodeId?: string;
  /** Must invoke the host-selected small model, not a truncation fallback. */
  summarizeMessages?: (input: { sourceConversationId: string; messages: readonly ChatMessage[]; signal?: AbortSignal }) => Promise<string>;
  /** Unicode grapheme clusters, default 200. Preview only; never duplicate full source messages in the inbox. */
  previewChars?: number;
  resolveAuthor?: (message: ChatMessage) => string;
  now?: () => number;
}
export interface ConversationInboxSend {
  sourceConversationId: string;
  targetConversationId: string;
  deliveryId: string;
  messageIds?: string[];
  /** Save a new assistant reply in the source conversation before referencing it. Mutually exclusive with messageIds. */
  message?: string;
  summarize?: boolean;
  summary?: string;
  signal?: AbortSignal;
}
export interface ConversationInboxRead {
  conversationId: string;
  /** Include this exact source message, followed by bounded newer history. */
  messageId?: string;
  before?: number;
  after?: number;
  /** Read only the latest N messages when no anchor is given. */
  tail?: number;
  beforeMessageId?: string;
  afterMessageId?: string;
  limit?: number;
}
export interface ConversationInbox {
  /** Translate a host link into identifiers only. Access checks remain in send/readMessages. */
  resolveLink?(value: string): { conversationId: string; messageId?: string } | undefined;
  send(input: ConversationInboxSend): Promise<ConversationInboxDelivery>;
  readMessages(input: ConversationInboxRead): Promise<ConversationFullContentMessagePage>;
  freeze(input: { conversationId: string; batchId: string }): Promise<ConversationInboxBatch>;
}

export const CONVERSATION_INBOX_LIMITS = Object.freeze({
  previewChars: 200,
  maxPreviewChars: 1000,
  references: 8,
  batchSize: 16,
  batchBytes: 65536,
  historyMessages: 32,
  historyBytes: 32768,
});
function identity(value: string): void {
  if (typeof value !== 'string' || !value.trim() || value.length > 256) throw new Error('conversation_inbox_invalid_identity');
}
const previewEncoder = new TextEncoder();
export function clipConversationInboxPreview(value: string, count: number): string {
  let result = '';
  let length = 0;
  let bytes = 0;
  for (const part of graphemeSegments(value)) {
    const size = previewEncoder.encode(part.segment).byteLength;
    if (length++ >= count || bytes + size > 8192) break;
    bytes += size;
    result += part.segment;
  }
  return result;
}
export function sameConversationInboxDeliveryIntent(left: Omit<ConversationInboxDelivery, 'sequence'>, right: Omit<ConversationInboxDelivery, 'sequence'>): boolean {
  if (left.requestDigest || right.requestDigest) return left.requestDigest === right.requestDigest;
  return left.targetConversationId === right.targetConversationId && left.summary === right.summary &&
    JSON.stringify(left.messages.map(message => message.messageId)) === JSON.stringify(right.messages.map(message => message.messageId));
}
function digest(value: unknown): string {
  return sha256HexSync(new TextEncoder().encode(JSON.stringify(value)));
}

export function createConversationInbox(host: ConversationInboxHost): ConversationInbox {
  const previewChars = host.previewChars ?? CONVERSATION_INBOX_LIMITS.previewChars;
  if (!Number.isSafeInteger(previewChars) || previewChars < 1 || previewChars > CONVERSATION_INBOX_LIMITS.maxPreviewChars) {
    throw new Error('conversation_inbox_invalid_preview_limit');
  }
  const authorize = async (conversationId: string) => {
    identity(conversationId);
    if (!await host.canAccessConversation(conversationId)) throw new Error('conversation_inbox_access_denied');
  };
  return {
    async send(request) {
      request.signal?.throwIfAborted();
      const input = { ...request, messageIds: request.messageIds && [...request.messageIds] };
      identity(input.deliveryId);
      if ((input.message === undefined) === (input.messageIds === undefined)) throw new Error('conversation_inbox_choose_message_or_references');
      if (input.message !== undefined && (typeof input.message !== 'string' || !input.message.trim() || new TextEncoder().encode(input.message).byteLength > 32768)) {
        throw new Error('conversation_inbox_invalid_message');
      }
      if (input.messageIds !== undefined) {
        if (
          !Array.isArray(request.messageIds) || input.messageIds.length < 1 || input.messageIds.length > CONVERSATION_INBOX_LIMITS.references ||
          new Set(input.messageIds).size !== input.messageIds.length
        ) throw new Error('conversation_inbox_invalid_references');
        input.messageIds.forEach(identity);
      }
      if (input.summarize !== undefined && typeof input.summarize !== 'boolean') throw new Error('conversation_inbox_invalid_summary');
      if (input.summary !== undefined && (typeof input.summary !== 'string' || new TextEncoder().encode(input.summary).byteLength > 8000 || input.summarize === true)) {
        throw new Error('conversation_inbox_invalid_summary');
      }
      await authorize(input.sourceConversationId);
      await authorize(input.targetConversationId);
      const requestDigest = digest([
        input.sourceConversationId,
        input.targetConversationId,
        input.messageIds ?? null,
        input.message ?? null,
        input.summarize === true,
        input.summary ?? null,
      ]);
      const receipt = await host.storage.getMessageById?.(
        input.targetConversationId,
        conversationInboxReceiptId(input.sourceConversationId, input.deliveryId),
      );
      if (receipt) {
        const delivered = receipt.metadata?.conversationInboxReceipt as ConversationInboxDelivery | undefined;
        if (
          !receipt.hidden || !delivered || delivered.sourceConversationId !== input.sourceConversationId ||
          delivered.deliveryId !== input.deliveryId || delivered.targetConversationId !== input.targetConversationId || delivered.requestDigest !== requestDigest
        ) {
          throw new Error('conversation_inbox_delivery_conflict');
        }
        return structuredClone(delivered);
      }
      const previous = await host.store.getDelivery(input.sourceConversationId, input.deliveryId);
      if (previous) {
        const matches = previous.requestDigest
          ? previous.requestDigest === requestDigest
          : !input.message && !input.summarize && previous.targetConversationId === input.targetConversationId && previous.summary === input.summary &&
            JSON.stringify(previous.messages.map(item => item.messageId)) === JSON.stringify(input.messageIds);
        if (!matches) throw new Error('conversation_inbox_delivery_conflict');
        return structuredClone(previous);
      }
      if (input.summarize && !host.summarizeMessages) throw new Error('conversation_inbox_summarizer_unavailable');
      const source = await host.storage.getConversationMeta(input.sourceConversationId);
      if (!source || !host.storage.getMessageById) throw new Error('conversation_inbox_source_unavailable');
      if (input.message !== undefined) {
        const messageId = 'inbox-reply:' + digest([input.sourceConversationId, input.deliveryId]);
        let reply = await host.storage.getMessageById(input.sourceConversationId, messageId);
        const matchesReply = (value: ChatMessage) =>
          value.content === input.message &&
          (value.metadata?.conversationInboxReply as { requestDigest?: string } | undefined)?.requestDigest === requestDigest;
        if (reply && !matchesReply(reply)) throw new Error('conversation_inbox_delivery_conflict');
        if (!reply) {
          if (!host.localNodeId || !host.storage.appendLocalEvent) throw new Error('conversation_inbox_reply_persistence_unavailable');
          input.signal?.throwIfAborted();
          try {
            const event = await host.storage.appendLocalEvent({
              kind: 'message',
              eventId: messageId,
              conversationId: input.sourceConversationId,
              originNodeId: host.localNodeId,
              timestamp: (host.now ?? Date.now)(),
              message: {
                messageId,
                turnId: messageId,
                role: 'assistant',
                content: input.message,
                parts: [{ type: 'text', text: input.message }],
                metadata: { conversationInboxReply: { requestDigest, deliveryId: input.deliveryId, targetConversationId: input.targetConversationId } },
              },
            });
            if (event.kind !== 'message') throw new Error('conversation_inbox_invalid_reply_event');
            reply = conversationEventToMessage(event);
          } catch (error) {
            reply = await host.storage.getMessageById(input.sourceConversationId, messageId);
            if (!reply || !matchesReply(reply)) throw error;
          }
        }
        input.messageIds = [messageId];
      }
      const messages: ConversationInboxReference[] = [];
      const sources: ChatMessage[] = [];
      for (const messageId of input.messageIds!) {
        const message = await host.storage.getMessageById(input.sourceConversationId, messageId);
        if (!message || message.conversationId !== input.sourceConversationId || message.hidden) throw new Error('conversation_inbox_message_unavailable');
        sources.push(message);
        messages.push({
          messageId,
          author: clipConversationInboxPreview(host.resolveAuthor?.(message) ?? message.role, 200),
          preview: clipConversationInboxPreview(message.content, previewChars),
        });
      }
      input.signal?.throwIfAborted();
      const summary = input.summarize
        ? await host.summarizeMessages!({ sourceConversationId: input.sourceConversationId, messages: sources, signal: input.signal })
        : input.summary;
      if (summary !== undefined && (typeof summary !== 'string' || !summary.trim() || new TextEncoder().encode(summary).byteLength > 8000)) {
        throw new Error('conversation_inbox_invalid_summary');
      }
      input.signal?.throwIfAborted();
      const intended = {
        deliveryId: input.deliveryId,
        sourceConversationId: input.sourceConversationId,
        sourceTitle: clipConversationInboxPreview(source.title, 200),
        targetConversationId: input.targetConversationId,
        messages,
        requestDigest,
        ...(summary === undefined ? {} : { summary }),
        createdAt: (host.now ?? Date.now)(),
      };
      if (new TextEncoder().encode(JSON.stringify(intended)).byteLength > 60000) throw new Error('conversation_inbox_delivery_exceeds_byte_budget');
      const persisted = await host.store.appendDeliveryIfAbsent(intended);
      if (!sameConversationInboxDeliveryIntent(persisted, intended)) throw new Error('conversation_inbox_delivery_conflict');
      return structuredClone(persisted);
    },
    async readMessages({ conversationId, messageId, before, after, tail, beforeMessageId, afterMessageId, limit = CONVERSATION_INBOX_LIMITS.historyMessages }) {
      await authorize(conversationId);
      const validCount = (value: number) => Number.isSafeInteger(value) && value >= 0 && value < CONVERSATION_INBOX_LIMITS.historyMessages;
      if (
        !Number.isSafeInteger(limit) || limit < 1 || limit > CONVERSATION_INBOX_LIMITS.historyMessages ||
        [messageId, beforeMessageId, afterMessageId].filter(value => value !== undefined).length > 1 ||
        (tail !== undefined &&
          (messageId !== undefined || beforeMessageId !== undefined || afterMessageId !== undefined || !Number.isSafeInteger(tail) || tail < 1 ||
            tail > CONVERSATION_INBOX_LIMITS.historyMessages)) ||
        ((before !== undefined || after !== undefined) && messageId === undefined)
      ) throw new Error('conversation_inbox_invalid_page');
      const anchorId = messageId ?? beforeMessageId ?? afterMessageId;
      if (anchorId === undefined) {
        return host.storage.getFullContentMessagePage(conversationId, { limit: tail ?? limit, maxBytes: CONVERSATION_INBOX_LIMITS.historyBytes, direction: 'backward' });
      }
      identity(anchorId);
      const revision = (await host.storage.getMessagePage(conversationId, { limit: 1, maxBytes: CONVERSATION_INBOX_LIMITS.historyBytes })).revision;
      const anchor = await host.storage.getMessageById?.(conversationId, anchorId);
      if (!anchor || anchor.hidden) throw new Error('conversation_inbox_message_unavailable');
      const cursorOf = (message: ChatMessage) => ({
        messageId: message.messageId,
        timestamp: message.timestamp,
        originNodeId: message.originNodeId,
        lamportClock: message.lamportClock,
      });
      const cursor = cursorOf(anchor);
      if (messageId === undefined) {
        return host.storage.getFullContentMessagePage(conversationId, {
          limit,
          maxBytes: CONVERSATION_INBOX_LIMITS.historyBytes,
          expectedRevision: revision,
          ...(beforeMessageId === undefined ? { after: cursor, direction: 'forward' as const } : { before: cursor, direction: 'backward' as const }),
        });
      }
      const beforeCount = before ?? 0;
      const afterCount = after ?? (before === undefined ? limit - 1 : 0);
      if (!validCount(beforeCount) || !validCount(afterCount) || beforeCount + afterCount + 1 > limit) throw new Error('conversation_inbox_invalid_page');
      const anchorBytes = new TextEncoder().encode(JSON.stringify(anchor)).byteLength;
      if (anchorBytes > CONVERSATION_INBOX_LIMITS.historyBytes / 2) throw new Error('conversation_inbox_message_exceeds_read_budget');
      const sideBytes = Math.floor((CONVERSATION_INBOX_LIMITS.historyBytes - anchorBytes) / 2);
      const older = await host.storage.getFullContentMessagePage(conversationId, {
        limit: Math.max(1, beforeCount),
        maxBytes: sideBytes,
        expectedRevision: revision,
        before: cursor,
        direction: 'backward',
      });
      if (older.reset) return older;
      const newer = await host.storage.getFullContentMessagePage(conversationId, {
        limit: Math.max(1, afterCount),
        maxBytes: sideBytes,
        expectedRevision: revision,
        after: cursor,
        direction: 'forward',
      });
      if (newer.reset) return newer;
      const items = [...(beforeCount ? older.items : []), anchor, ...(afterCount ? newer.items : [])];
      return {
        reset: false,
        conversationId,
        revision,
        items,
        startCursor: cursorOf(items[0]),
        endCursor: cursorOf(items[items.length - 1]),
        hasMoreBefore: older.hasMoreBefore || (beforeCount === 0 && older.items.length > 0),
        hasMoreAfter: newer.hasMoreAfter || (afterCount === 0 && newer.items.length > 0),
      };
    },
    async freeze({ conversationId, batchId }) {
      identity(batchId);
      await authorize(conversationId);
      return host.store.freezeBatch({
        conversationId,
        batchId,
        limit: CONVERSATION_INBOX_LIMITS.batchSize,
        maxBytes: CONVERSATION_INBOX_LIMITS.batchBytes,
        createdAt: (host.now ?? Date.now)(),
      });
    },
  };
}
