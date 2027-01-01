import { conversationGetTool, conversationUpdateTool } from 'memeloop';
import { statSync } from 'node:fs';
import path from 'node:path';
import type { SQLiteAgentStorage } from '../storage/sqliteStorage.js';
import type { OwnedToolRegistry } from './ownedToolRegistry.js';

export function registerConversationTools(
  registry: OwnedToolRegistry,
  nodeId: string,
  storage: Pick<SQLiteAgentStorage, 'getConversationMeta'> & Partial<Pick<SQLiteAgentStorage, 'updateConversationFromTool'>>,
  defaults: { folder: string; wiki?: string },
  cleanup: Array<() => void>,
  resolveFolder: (conversationId: string) => Promise<string>,
) {
  cleanup.push(registry.registerOwnedTool(
    conversationGetTool.toolId,
    async (input, invocation) => {
      if (!invocation?.conversationId) throw new Error('A current conversation is required');
      conversationGetTool.parameters.parse(input);
      invocation.signal?.throwIfAborted();
      const meta = await storage.getConversationMeta(invocation.conversationId);
      if (!meta) throw new Error('Conversation is unavailable');
      const { conversationId, title, shortName, folder, wiki, resources, executionPeerId } = meta;
      return {
        result: {
          conversationId,
          nodeId,
          title,
          defaults,
          ...(executionPeerId && { executionPeerId }),
          ...(shortName && { shortName }),
          ...(resources !== undefined && { resources }),
          folder: folder?.nodeId === nodeId ? folder.path : null,
          wiki: wiki?.nodeId === nodeId ? wiki.workspaceId : null,
          ...(folder && folder.nodeId !== nodeId && { remoteFolder: folder }),
          ...(wiki && wiki.nodeId !== nodeId && { remoteWiki: wiki }),
        },
      };
    },
    conversationGetTool.parameters,
    'read',
  ));
  const update = storage.updateConversationFromTool?.bind(storage);
  if (!update) return;
  cleanup.push(registry.registerOwnedTool(
    conversationUpdateTool.toolId,
    async (input, invocation) => {
      if (!invocation?.conversationId) throw new Error('A current conversation is required');
      invocation.signal?.throwIfAborted();
      const { folder, wiki, ...metadata } = conversationUpdateTool.parameters.parse(input);
      const directory = folder && (path.isAbsolute(folder) ? path.normalize(folder) : path.resolve(await resolveFolder(invocation.conversationId), folder));
      if (directory && !statSync(directory).isDirectory()) throw new Error('Not a directory');
      return update(invocation.conversationId, nodeId, {
        ...metadata,
        ...(folder !== undefined && { folder: directory ? { nodeId, path: directory } : null }),
        ...(wiki !== undefined && { wiki: wiki === null ? null : { nodeId, workspaceId: wiki } }),
      }, invocation.signal);
    },
    conversationUpdateTool.parameters,
    'update',
  ));
}
