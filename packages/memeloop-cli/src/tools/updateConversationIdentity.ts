import { conversationIdentityTool } from 'memeloop';
import type { SQLiteAgentStorage } from '../storage/sqliteStorage.js';
import type { OwnedToolRegistry } from './ownedToolRegistry.js';

const { toolId, parameters } = conversationIdentityTool;

export function registerConversationIdentityTool(
  registry: OwnedToolRegistry,
  nodeId: string,
  update: SQLiteAgentStorage['updateConversationIdentityFromTool'],
) {
  return registry.registerOwnedTool(
    toolId,
    (input, invocation) => {
      if (!invocation?.conversationId) throw new Error('A current conversation is required');
      invocation.signal?.throwIfAborted();
      return update(invocation.conversationId, nodeId, parameters.parse(input), invocation.signal);
    },
    parameters,
    'update',
  );
}
