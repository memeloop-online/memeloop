import type { ChatMessage } from '../conversation/index.js';
import { sha256HexSync } from '../encoding/sha256.js';
import type { ConversationInbox, ConversationInboxDelivery, ConversationInboxHost } from './conversationInbox.js';

export interface ConversationMentionInput {
  requestId: string;
  sourceConversationId: string;
  recipientConversationIds: readonly string[];
  text: string;
  signal?: AbortSignal;
}

const digest = (value: unknown): string => sha256HexSync(new TextEncoder().encode(JSON.stringify(value)));
const validId = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= 256;
const mentionTextBytes = 16 * 1024;
export function isConversationMentionText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= mentionTextBytes && value.trim().length > 0 && new TextEncoder().encode(value).byteLength <= mentionTextBytes;
}

/** Persist one canonical user source and one stable reference delivery per target.
 * The coordinator serializes calls sharing this request identity before invoking this helper. */
export async function persistConversationMention(
  host: Pick<ConversationInboxHost, 'storage' | 'localNodeId' | 'canAccessConversation' | 'now'> & Pick<ConversationInbox, 'send'>,
  request: ConversationMentionInput,
): Promise<ConversationInboxDelivery[]> {
  request?.signal?.throwIfAborted();
  if (
    !request || !validId(request.requestId) || request.requestId.length > 200 || !validId(request.sourceConversationId) ||
    !Array.isArray(request.recipientConversationIds) || request.recipientConversationIds.length < 1 || request.recipientConversationIds.length > 20 ||
    !request.recipientConversationIds.every(validId)
  ) throw new Error('conversation_inbox_invalid_delivery');
  if (!isConversationMentionText(request.text)) {
    throw new Error('conversation_inbox_invalid_content');
  }
  const input = { ...request, recipientConversationIds: [...new Set(request.recipientConversationIds)].sort() };
  // Check the complete recipient set before writing the source event or the first delivery.
  for (const id of new Set([input.sourceConversationId, ...input.recipientConversationIds])) {
    input.signal?.throwIfAborted();
    if (!await host.canAccessConversation(id) || !await host.storage.getConversationMeta(id)) throw new Error('conversation_inbox_access_denied');
  }
  if (!host.localNodeId || !host.storage.appendLocalEvent || !host.storage.getMessageById) throw new Error('conversation_inbox_mention_persistence_unavailable');
  const messageId = 'mention-' + digest([input.sourceConversationId, input.requestId]);
  const requestDigest = digest([input.sourceConversationId, input.requestId, input.recipientConversationIds, input.text]);
  const matches = (message: ChatMessage | null | undefined) => {
    if (!message || message.role !== 'user' || message.content !== input.text) return false;
    const stored = message.metadata?.conversationMention as { requestDigest?: string } | undefined;
    // Accept matching source roots created by older hosts before mention metadata existed.
    return stored === undefined || stored.requestDigest === requestDigest;
  };
  let existing = await host.storage.getMessageById(input.sourceConversationId, messageId);
  if (existing && !matches(existing)) throw new Error('conversation_inbox_delivery_conflict');
  if (!existing) {
    input.signal?.throwIfAborted();
    try {
      await host.storage.appendLocalEvent({
        kind: 'message',
        eventId: messageId,
        conversationId: input.sourceConversationId,
        originNodeId: host.localNodeId,
        timestamp: (host.now ?? Date.now)(),
        message: {
          messageId,
          turnId: messageId,
          role: 'user',
          content: input.text,
          parts: [{ type: 'text', text: input.text }],
          metadata: { conversationMention: { requestDigest, requestId: input.requestId, recipientConversationIds: input.recipientConversationIds } },
        },
      });
    } catch (error) {
      existing = await host.storage.getMessageById(input.sourceConversationId, messageId);
      if (!existing || !matches(existing)) throw error;
    }
  }
  const deliveries: ConversationInboxDelivery[] = [];
  for (const targetConversationId of input.recipientConversationIds) {
    input.signal?.throwIfAborted();
    deliveries.push(
      await host.send({
        sourceConversationId: input.sourceConversationId,
        targetConversationId,
        deliveryId: 'mention-' + digest([input.sourceConversationId, input.requestId, targetConversationId]),
        messageIds: [messageId],
        signal: input.signal,
      }),
    );
  }
  return deliveries;
}
