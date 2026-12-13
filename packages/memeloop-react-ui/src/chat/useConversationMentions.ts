import { useEffect, useRef, useState } from 'react';
import { boundedMentionResults, type ConversationMentionPort, findConversationMentionQuery, type MentionableConversation } from './conversationMentions.js';

/** Shared Web/Native recipient state and race-safe title search. */
export function useConversationMentions(conversationId: string, port: ConversationMentionPort | undefined, text: string) {
  const [selected, setSelected] = useState<readonly MentionableConversation[]>([]);
  const [results, setResults] = useState<readonly MentionableConversation[]>([]);
  const [error, setError] = useState<unknown>();
  const [dismissed, setDismissed] = useState<string>();
  const generation = useRef({ conversationId });
  const delivery = useRef<{ key: string; requestId: string } | undefined>(undefined);
  if (generation.current.conversationId !== conversationId) {
    generation.current = { conversationId };
    delivery.current = undefined;
    setSelected([]);
    setResults([]);
    setError(undefined);
    setDismissed(undefined);
  }
  const query = port && text !== dismissed ? findConversationMentionQuery(text) : undefined;
  const queryText = query?.query;
  useEffect(() => {
    const abort = new AbortController();
    const current = generation.current;
    setResults([]);
    setError(undefined);
    if (!port || queryText === undefined) {
      return () => {
        abort.abort();
      };
    }
    void port.search({ query: queryText, limit: 20, signal: abort.signal }).then(found => {
      if (!abort.signal.aborted && generation.current === current) setResults(boundedMentionResults(found, conversationId));
    }).catch((reason: unknown) => {
      if (!abort.signal.aborted && generation.current === current) setError(reason);
    });
    return () => {
      abort.abort();
    };
  }, [conversationId, port, queryText]);

  return {
    selected,
    results,
    error,
    open: query !== undefined,
    dismiss: () => {
      setDismissed(text);
      setResults([]);
    },
    select: (item: MentionableConversation): string => {
      if (!query || !results.some(result => result.conversationId === item.conversationId)) return text;
      setSelected(current => current.length >= 20 || current.some(value => value.conversationId === item.conversationId) ? current : [...current, item]);
      setResults([]);
      return text.slice(0, query.start);
    },
    remove: (id: string) => {
      setSelected(current => current.filter(item => item.conversationId !== id));
    },
    send: async (message: string): Promise<boolean> => {
      if (selected.length === 0) return false;
      if (!port) throw new Error('Conversation inbox delivery is unavailable');
      if (!message.trim()) throw new Error('Enter a message to deliver');
      const current = generation.current;
      const recipientConversationIds = selected.map(item => item.conversationId);
      const key = JSON.stringify([conversationId, recipientConversationIds, message]);
      if (delivery.current?.key !== key) delivery.current = { key, requestId: port.createRequestId() };
      await port.deliver({ requestId: delivery.current.requestId, sourceConversationId: conversationId, recipientConversationIds, text: message });
      if (generation.current === current) {
        setSelected(current => current.filter(item => !recipientConversationIds.includes(item.conversationId)));
        delivery.current = undefined;
      }
      return true;
    },
  };
}
