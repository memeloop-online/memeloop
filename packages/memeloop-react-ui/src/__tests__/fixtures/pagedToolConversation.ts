import {
  type AgentConversationClient,
  agentConversationPageOptionsToStorage,
  type AgentInstanceClient,
  AgentSessionController,
  buildConversationMessagePage,
  type ChatMessage,
  storagePageToAgentConversationPage,
} from 'memeloop';
import { vi } from 'vitest';

/** Canonical rows, Core projection, opaque cursors and bounded session residency. */
export function pagedToolConversation(children = 32, includeParentResult = true) {
  const conversationId = 'paged-script';
  const messages: ChatMessage[] = [];
  const append = (role: ChatMessage['role'], content: string, parts: ChatMessage['parts']) => {
    const index = messages.length;
    messages.push({
      messageId: index === 0 ? 'opening' : 'row-' + String(index),
      turnId: 'opening',
      conversationId,
      originNodeId: 'node',
      originSequence: index + 1,
      timestamp: index + 1,
      lamportClock: index + 1,
      role,
      content,
      parts,
    });
  };
  append('user', 'Run the script', [{ type: 'text', text: 'Run the script' }]);
  append('assistant', '', [{ type: 'tool-call', toolCallId: 'script', toolName: 'script', arguments: { code: 'bounded loop' } }]);
  for (let index = 0; index < children; index++) {
    append('assistant', '', [{ type: 'tool-call', toolCallId: 'child-' + String(index), parentCallId: 'script', toolName: 'inspect', arguments: { index } }]);
    append('tool', 'Result ' + String(index), [{
      type: 'tool-result',
      toolCallId: 'child-' + String(index),
      parentCallId: 'script',
      toolName: 'inspect',
      result: 'Result ' + String(index),
    }]);
  }
  if (includeParentResult) append('tool', 'Script completed', [{ type: 'tool-result', toolCallId: 'script', toolName: 'script', result: 'Script completed' }]);
  append('assistant', 'Finished', [{ type: 'text', text: 'Finished' }]);
  const getMessagePage = vi.fn<AgentConversationClient['getMessagePage']>(async (_id, options, callOptions) => {
    callOptions?.signal?.throwIfAborted();
    const page = buildConversationMessagePage(messages, conversationId, agentConversationPageOptionsToStorage(options), 'revision-1');
    // Match the JSON transport boundary used by real host clients.
    const wirePage = JSON.parse(JSON.stringify(page)) as typeof page;
    return storagePageToAgentConversationPage(conversationId, wirePage, options);
  });
  const instances: AgentInstanceClient = {
    createAgent: async id => ({ id }),
    fetchAgent: async id => ({ id, agentDefId: 'definition', name: 'Script', status: { state: 'idle' }, created: new Date(0), closed: false, volatile: false, preview: false }),
    updateAgent: async () => {
      throw new Error('Not used');
    },
    cancelAgent: async () => {},
    deleteAgent: async () => {},
    subscribeToUpdates: () => () => {},
    getAgentFrameworkId: async () => 'framework',
    getFrameworkConfigSchema: async () => ({}),
  };
  const conversation: AgentConversationClient = {
    getMessagePage,
    getMessageWindowAround: async () => {
      throw new Error('Unexpected seek');
    },
    getTurnDetail: async () => {
      throw new Error('Unexpected full turn read');
    },
    sendMessage: async () => {},
    subscribeToMessages: () => () => {},
    deleteTurn: async () => {
      throw new Error('Not used');
    },
    retryTurn: async () => {
      throw new Error('Not used');
    },
  };
  const controller = new AgentSessionController({ agentInstanceClient: instances, conversationClient: conversation, maxResidentMessages: 50 });
  return { messages, conversationId, controller, getMessagePage };
}
