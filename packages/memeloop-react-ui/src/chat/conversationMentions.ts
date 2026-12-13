/** A host-authorized search result. Titles are display/search text, never routing keys. */
export interface MentionableConversation {
  conversationId: string;
  title: string;
}

export interface ConversationMentionPort {
  /** Return at most limit conversations the current user may message. */
  search(input: { query: string; limit: number; signal: AbortSignal }): Promise<readonly MentionableConversation[]>;
  /** Reauthorize every ID, persist idempotently, then wake idle recipients or queue for a safe turn boundary. */
  deliver(input: {
    requestId: string;
    sourceConversationId: string;
    recipientConversationIds: readonly string[];
    text: string;
  }): Promise<void>;
  createRequestId(): string;
}

export interface ConversationMentionQuery {
  start: number;
  query: string;
}

/** Only an explicit trailing @ token opens autocomplete; email addresses do not. */
export function findConversationMentionQuery(text: string): ConversationMentionQuery | undefined {
  const match = /(?:^|\s)@([^@\n]{0,120})$/.exec(text);
  if (!match) return undefined;
  return { start: text.length - match[1].length - 1, query: match[1] };
}

export function boundedMentionResults(results: readonly MentionableConversation[], sourceConversationId: string): MentionableConversation[] {
  const seen = new Set<string>();
  return results.filter(item => {
    if (!item.conversationId || item.conversationId === sourceConversationId || seen.has(item.conversationId)) return false;
    seen.add(item.conversationId);
    return true;
  }).slice(0, 20);
}
