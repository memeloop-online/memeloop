import type { BuiltinToolImpl } from './types.js';

export const CONVERSATION_SEND_TOOL_ID = 'conversation-send';
export const CONVERSATION_READ_TOOL_ID = 'conversation-read-messages';
export const conversationSendSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    conversationId: { type: 'string', description: 'An accessible conversation ID or host-supported deep link. A message link addresses its containing conversation.' },
    deliveryId: { type: 'string', description: 'Stable delivery identity; reuse for retries.' },
    message: { type: 'string', description: 'Write a new reply in this conversation and deliver its stable source reference. Choose message or messageIds.' },
    summarize: { type: 'boolean', description: 'Ask the host-selected small model to summarize source messages. Default false uses short previews.' },
    messageIds: {
      type: 'array',
      items: { type: 'string' },
      minItems: 1,
      maxItems: 8,
      description: 'Existing source message IDs in the current conversation. Recipients receive references and short previews.',
    },
    summary: { type: 'string', maxLength: 2000, description: 'Optional concise summary of the referenced messages.' },
  },
  required: ['conversationId', 'deliveryId'],
  oneOf: [{ required: ['message'], not: { required: ['messageIds'] } }, { required: ['messageIds'], not: { required: ['message'] } }],
} as const;
export const conversationReadSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    conversationId: { type: 'string', description: 'An accessible conversation ID or host-supported deep link. A message link supplies the messageId anchor.' },
    messageId: { type: 'string', description: 'Include this exact source message and bounded subsequent history.' },
    before: { type: 'integer', minimum: 0, maximum: 31, description: 'Number of messages before messageId, including neither the anchor nor newer messages.' },
    after: { type: 'integer', minimum: 0, maximum: 31, description: 'Number of messages after the same messageId.' },
    tail: { type: 'integer', minimum: 1, maximum: 32, description: 'Read only the latest N messages without an anchor.' },
    beforeMessageId: { type: 'string' },
    afterMessageId: { type: 'string' },
    limit: { type: 'integer', minimum: 1, maximum: 32 },
  },
  required: ['conversationId'],
} as const;

export const conversationSendImpl: BuiltinToolImpl = async (arguments_, context) => {
  context.operationSignal?.throwIfAborted();
  if (!context.conversationInbox || !context.activeToolConversationId) throw new Error('conversation_inbox_host_unavailable');
  if (
    typeof arguments_.conversationId !== 'string' || typeof arguments_.deliveryId !== 'string' ||
    (arguments_.messageIds !== undefined && (!Array.isArray(arguments_.messageIds) || arguments_.messageIds.some(id => typeof id !== 'string'))) ||
    (arguments_.message !== undefined && typeof arguments_.message !== 'string') || (arguments_.summarize !== undefined && typeof arguments_.summarize !== 'boolean') ||
    (arguments_.summary !== undefined && typeof arguments_.summary !== 'string')
  ) throw new Error('conversation_inbox_invalid_send');
  const delivery = await context.conversationInbox.send({
    sourceConversationId: context.activeToolConversationId,
    targetConversationId: context.conversationInbox.resolveLink?.(arguments_.conversationId)?.conversationId ?? arguments_.conversationId,
    deliveryId: arguments_.deliveryId,
    messageIds: arguments_.messageIds as string[] | undefined,
    message: arguments_.message,
    summarize: arguments_.summarize,
    signal: context.operationSignal,
    summary: arguments_.summary,
  });
  return { result: { conversationRef: { conversationId: delivery.targetConversationId }, delivery } };
};
export const conversationReadImpl: BuiltinToolImpl = async (arguments_, context) => {
  context.operationSignal?.throwIfAborted();
  if (!context.conversationInbox || !context.activeToolConversationId) throw new Error('conversation_inbox_host_unavailable');
  if (
    typeof arguments_.conversationId !== 'string' || ['before', 'after', 'tail'].some(key => arguments_[key] !== undefined && typeof arguments_[key] !== 'number') ||
    (arguments_.messageId !== undefined && typeof arguments_.messageId !== 'string') ||
    (arguments_.beforeMessageId !== undefined && typeof arguments_.beforeMessageId !== 'string') ||
    (arguments_.afterMessageId !== undefined && typeof arguments_.afterMessageId !== 'string') || (arguments_.limit !== undefined && typeof arguments_.limit !== 'number')
  ) throw new Error('conversation_inbox_invalid_page');
  const target = context.conversationInbox.resolveLink?.(arguments_.conversationId);
  if (target?.messageId && arguments_.messageId !== undefined && target.messageId !== arguments_.messageId) {
    throw new Error('conversation_inbox_conflicting_anchor');
  }
  const conversationId = target?.conversationId ?? arguments_.conversationId;
  const messageId = target?.messageId ?? arguments_.messageId;
  const page = await context.conversationInbox.readMessages({
    conversationId,
    messageId,
    before: arguments_.before as number | undefined,
    after: arguments_.after as number | undefined,
    tail: arguments_.tail as number | undefined,
    beforeMessageId: arguments_.beforeMessageId,
    afterMessageId: arguments_.afterMessageId,
    limit: arguments_.limit,
  });
  return {
    result: {
      conversationRef: {
        conversationId,
        ...(messageId || arguments_.beforeMessageId || arguments_.afterMessageId
          ? { messageId: messageId ?? arguments_.beforeMessageId ?? arguments_.afterMessageId }
          : {}),
      },
      ...page,
    },
  };
};
