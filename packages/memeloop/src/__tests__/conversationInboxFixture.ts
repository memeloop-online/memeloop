import { createRequire } from 'node:module';
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
import { type ConversationInboxHost, createConversationInbox } from '../agent-management/conversationInbox.js';
import { createSqliteConversationInboxStore } from '../agent-management/sqliteConversationInbox.js';
import { createTestStorage } from './testStorage.js';

export function createInboxFixture(previewChars?: number) {
  const database = new DatabaseSync(':memory:');
  const transaction = <T>(work: () => T): T => {
    database.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      database.exec('COMMIT');
      return result;
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  };
  const allowed = new Set(['source', 'target']);
  const storage = createTestStorage(undefined, {
    getConversationMeta: async conversationId =>
      allowed.has(conversationId)
        ? ({
          conversationId,
          definitionId: 'test-agent',
          title: `${conversationId} title`,
          lastMessagePreview: '',
          lastMessageTimestamp: 0,
          messageCount: 0,
          originNodeId: 'node',
          originClock: 0,
          isUserInitiated: true,
        })
        : null,
    getAgentDefinition: async id => ({
      id,
      name: 'Test',
      description: '',
      contributions: { prompts: [{ id: 'system', role: 'system' as const, text: 'Stable system policy' }] },
      toolPolicy: { allowedTools: [] },
      version: '1',
    }),
  });
  const store = createSqliteConversationInboxStore({ database, transaction, principalId: 'user' });
  const host: ConversationInboxHost = { store, storage, localNodeId: 'node', canAccessConversation: async id => allowed.has(id), previewChars, resolveAuthor: () => 'Author' };
  const addSource = async (id: string, content: string) =>
    storage.appendLocalEvent({
      kind: 'message',
      eventId: id,
      conversationId: 'source',
      originNodeId: 'node',
      timestamp: Date.now(),
      message: { messageId: id, turnId: id, role: 'user', content, parts: [{ type: 'text', text: content }] },
    });
  return { database, transaction, storage, store, host, allowed, addSource, inbox: createConversationInbox(host) };
}
