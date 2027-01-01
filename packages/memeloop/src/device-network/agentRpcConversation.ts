import type { ConversationMeta } from '../sync/protocol.js';

// Only the synced user selection is public. The executor's effective policy,
// workflow inputs and other per-device overrides stay in local storage.
export const conversationFields = [
  'conversationId',
  'definitionId',
  'executionPeerId',
  'folder',
  'wiki',
  'resources',
  'lifecycle',
  'title',
  'shortName',
  'avatar',
  'lastMessagePreview',
  'lastMessageTimestamp',
  'messageCount',
  'originNodeId',
  'originClock',
  'isUserInitiated',
  'disabledTools',
] as const satisfies readonly (keyof ConversationMeta)[];

export type RpcConversationMeta = Pick<ConversationMeta, typeof conversationFields[number]>;

export function projectRpcConversation(meta: ConversationMeta): RpcConversationMeta {
  const entries = [];
  for (const field of conversationFields) {
    const property = Object.getOwnPropertyDescriptor(meta, field);
    if (!property) continue;
    if (!('value' in property)) throw new Error('invalid_conversation_metadata');
    if (property.value !== undefined) entries.push([field, property.value]);
  }
  return Object.fromEntries(entries) as RpcConversationMeta;
}
