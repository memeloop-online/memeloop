import { buildConversationMessagePage, type ChatMessage, type ConversationMessagePage } from 'memeloop';

/** Real Core projection of a long conversation whose latest page starts at tool results. */
export function twentyToolHistory(): {
  conversationId: string;
  canonical: ChatMessage[];
  latest: Extract<ConversationMessagePage, { reset: false }>;
  earlier: Extract<ConversationMessagePage, { reset: false }>;
} {
  const conversationId = 'twenty-tool-history';
  const canonical: ChatMessage[] = [];
  function append(turnId: string, role: ChatMessage['role'], content: string, parts: ChatMessage['parts']) {
    const index = canonical.length;
    canonical.push({
      conversationId,
      messageId: `row-${index}`,
      turnId,
      role,
      content,
      parts,
      originNodeId: 'fixture',
      originSequence: index + 1,
      timestamp: index + 1,
      lamportClock: index + 1,
    });
  }
  for (let index = 0; index < 120; index++) append(`row-${index}`, 'user', `Earlier question ${index}`, []);
  append('row-120', 'user', 'Inspect twenty documents', []);
  append(
    'row-120',
    'assistant',
    '',
    Array.from({ length: 20 }, (_, index) => ({ type: 'tool-call' as const, toolCallId: `inspect-${index}`, toolName: 'inspect', arguments: { title: `Document ${index + 1}` } })),
  );
  for (let index = 0; index < 20; index++) {
    append('row-120', 'tool', `Checked document ${index + 1}`, [{
      type: 'tool-result',
      toolCallId: `inspect-${index}`,
      toolName: 'inspect',
      result: `Checked document ${index + 1}`,
    }]);
  }
  append('row-120', 'assistant', 'All twenty documents have been checked.', []);
  const page = (limit: number) => {
    const result = buildConversationMessagePage(canonical, conversationId, { limit, direction: 'backward', maxBytes: 256 * 1024 }, 'fixture-v1');
    if (result.reset) throw new Error('Unexpected reset');
    return result;
  };
  return { conversationId, canonical, latest: page(21), earlier: page(50) };
}
