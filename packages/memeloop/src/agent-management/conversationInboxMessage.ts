import type { ConversationMessagePayload } from '../conversation/events.js';
import { sha256HexSync } from '../encoding/sha256.js';
import type { FullAgentStorage } from '../storage/ports.js';
import type { ConversationInboxBatch } from './conversationInbox.js';

/** Identical visible text/reference metadata for idle wake roots and busy model-request boundaries. */
export function projectConversationInboxBatch(
  batch: ConversationInboxBatch,
  messageId = 'inbox:' + JSON.stringify([batch.conversationId, batch.batchId]),
): ConversationMessagePayload {
  const references = batch.deliveries.map(({ deliveryId, sourceConversationId, sourceTitle, messages, summary }) => ({
    deliveryId,
    sourceConversationId,
    sourceTitle,
    messages,
    ...(summary === undefined ? {} : { summary }),
  }));
  const content = references.map(reference => reference.summary ?? reference.messages.map(message => message.preview).join('\n\n')).join('\n\n');
  return { messageId, turnId: messageId, role: 'user', content, parts: [{ type: 'text', text: content }], metadata: { conversationInbox: { batchId: batch.batchId, references } } };
}

/** Existing hidden message events carry receipts through ordinary history synchronization. */
export function conversationInboxReceiptId(sourceConversationId: string, deliveryId: string): string {
  return 'inbox-receipt:' + sha256HexSync(new TextEncoder().encode(JSON.stringify([sourceConversationId, deliveryId])));
}

/** The visible frozen root and its indexed receipts must become durable together. */
export async function persistConversationInboxBatch(
  storage: Pick<FullAgentStorage, 'appendLocalEventsAtomic'>,
  batch: ConversationInboxBatch,
  messageId: string,
  originNodeId: string,
): Promise<void> {
  const root = projectConversationInboxBatch(batch, messageId);
  const messages: ConversationMessagePayload[] = [
    root,
    ...batch.deliveries.map(delivery => ({
      messageId: conversationInboxReceiptId(delivery.sourceConversationId, delivery.deliveryId),
      turnId: messageId,
      role: 'agent' as const,
      hidden: true,
      content: '',
      parts: [],
      metadata: { conversationInboxReceipt: structuredClone(delivery) },
    })),
  ];
  await storage.appendLocalEventsAtomic(messages.map(message => ({
    kind: 'message' as const,
    eventId: message.messageId,
    conversationId: batch.conversationId,
    originNodeId,
    timestamp: batch.createdAt,
    message,
  })));
}
