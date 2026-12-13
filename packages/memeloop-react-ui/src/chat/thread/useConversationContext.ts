import { compareMessageCursor, type ConversationMessageListProjection, type ConversationTimelineMessageEntry, messageCursor } from 'memeloop';
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MemeLoopChatAdapter } from '../coreTypes.js';
import { captureHistoryAnchor, historyAnchorSelector } from './scrollPaging.js';

const CONTEXT_MESSAGE_LIMIT = 8;

/** Fill a short folded window through the visible-message index, never tool-page scans. */
export function useConversationContext(
  adapter: MemeLoopChatAdapter,
  viewport: RefObject<HTMLElement | null>,
  renderedMessages: readonly { metadata?: { custom?: Record<string, unknown> } }[],
  onRestored: (top: number) => void,
  onError: (error: unknown) => void,
) {
  const [layoutRevision, setLayoutRevision] = useState(0);
  const scope = `${adapter.conversationId}:${adapter.timeline?.revision ?? ''}`;
  const [context, setContext] = useState<{ scope: string; items: ConversationMessageListProjection[] }>({ scope, items: [] });
  const attempted = useRef({ scope, ids: new Set<string>() });
  const request = useRef<AbortController | undefined>(undefined);
  const pendingAnchor = useRef<ReturnType<typeof captureHistoryAnchor>>(undefined);
  const latest = useRef({ adapter, onError, onRestored });
  latest.current = { adapter, onError, onRestored };
  if (attempted.current.scope !== scope) attempted.current = { scope, ids: new Set() };
  const items = context.scope === scope ? context.items : [];
  const renderedRows = renderedMessages.flatMap(message => {
    const projected = message.metadata?.custom?.memeloop as ConversationMessageListProjection | undefined;
    return projected ? [projected] : [];
  });
  const first = renderedRows[0];
  const last = renderedRows.at(-1);
  const before = first ? items.filter(message => compareMessageCursor(messageCursor(message), messageCursor(first)) < 0) : [];
  const after = last ? items.filter(message => compareMessageCursor(messageCursor(message), messageCursor(last)) > 0) : [];

  useEffect(() => {
    const current = viewport.current;
    if (!current) return;
    const changed = () => {
      setLayoutRevision(value => value + 1);
    };
    current.addEventListener('toggle', changed, true);
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(changed) : undefined;
    observer?.observe(current);
    return () => {
      current.removeEventListener('toggle', changed, true);
      observer?.disconnect();
    };
  }, [viewport]);

  useEffect(() => () => {
    request.current?.abort();
    request.current = undefined;
  }, [scope]);

  useLayoutEffect(() => {
    const current = viewport.current;
    const anchor = pendingAnchor.current;
    if (!current || !anchor) return;
    pendingAnchor.current = undefined;
    const node = [...current.querySelectorAll<HTMLElement>(historyAnchorSelector)]
      .find(element => (element.dataset.memeloopHistoryAnchor ?? element.dataset.memeloopMessageId) === anchor.key);
    if (node) current.scrollTop += node.getBoundingClientRect().top - current.getBoundingClientRect().top - anchor.pixelOffset;
    latest.current.onRestored(current.scrollTop);
  }, [context, viewport]);

  useEffect(() => {
    const current = viewport.current;
    const { adapter: host } = latest.current;
    const timeline = host.timeline;
    if (!current || !timeline || !host.readTimelineMessage || !first || !last || request.current || attempted.current.ids.size >= CONTEXT_MESSAGE_LIMIT) return;
    if (current.scrollHeight > current.clientHeight + 1 || !current.querySelector('details[data-memeloop-history-anchor]:not([open])')) return;
    const residents = new Set(host.messages.map(message => message.messageId));
    const markers = timeline.items.filter((entry): entry is ConversationTimelineMessageEntry =>
      entry.kind === 'message' && entry.preview.trim().length > 0 && !residents.has(entry.messageId)
    );
    const previous = markers.filter(entry => compareMessageCursor(messageCursor(entry), messageCursor(first)) < 0);
    const next = markers.filter(entry => compareMessageCursor(messageCursor(entry), messageCursor(last)) > 0);
    // A long serial tool run can occupy the entire marker page with empty
    // assistant prefixes. Its durable turn ID still addresses the real question.
    const needsRoot = host.readTurnRoot && !residents.has(first.turnId) && !markers.some(entry => entry.messageId === first.turnId);
    const available = CONTEXT_MESSAGE_LIMIT - (needsRoot ? 1 : 0);
    const beforeLimit = Math.min(previous.length, Math.max(available - next.length, Math.ceil(available / 2)));
    const candidates = [...previous.slice(-beforeLimit), ...next.slice(0, available - beforeLimit)]
      .map(entry => ({ messageId: entry.messageId, read: (signal: AbortSignal) => host.readTimelineMessage!(entry, timeline.revision, signal) }));
    if (needsRoot) candidates.unshift({ messageId: first.turnId, read: signal => host.readTurnRoot!(first.turnId, timeline.revision, signal) });
    const requested = candidates.filter(entry => !attempted.current.ids.has(entry.messageId)).slice(0, CONTEXT_MESSAGE_LIMIT - attempted.current.ids.size);
    if (!requested.length) return;
    const controller = new AbortController();
    request.current = controller;
    for (const entry of requested) attempted.current.ids.add(entry.messageId);
    void Promise.all(requested.map(entry => entry.read(controller.signal))).then(messages => {
      if (controller.signal.aborted || latest.current.adapter.conversationId !== host.conversationId || latest.current.adapter.timeline?.revision !== timeline.revision) return;
      const additions = messages.filter((message): message is ConversationMessageListProjection => message !== undefined);
      if (!additions.length) return;
      pendingAnchor.current = viewport.current ? captureHistoryAnchor(viewport.current, 'before') : undefined;
      setContext(previousContext => ({
        scope,
        items: [...(previousContext.scope === scope ? previousContext.items : []), ...additions]
          .sort((left, right) => compareMessageCursor(messageCursor(left), messageCursor(right))).slice(0, CONTEXT_MESSAGE_LIMIT),
      }));
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) latest.current.onError(error);
    }).finally(() => {
      if (request.current === controller) request.current = undefined;
    });
  }, [adapter.messages, adapter.timeline, first, last, layoutRevision, renderedMessages, scope, viewport]);

  return { before, after, isFilling: () => request.current !== undefined };
}
