import type { ConversationMessageListProjection } from 'memeloop';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  MEMELOOP_MESSAGE_DETAIL_LIMIT,
  MEMELOOP_MESSAGE_DETAIL_MAX_BYTES,
  type MemeLoopMessageDetailLoader,
  type MemeLoopMessageDetailRequest,
  validateMessageDetailPage,
} from './messageDetail.js';

export interface LoadedMessageDetail {
  pages: readonly string[];
  seenCursors: readonly string[];
  nextCursor?: string;
  terminalTruncated: boolean;
}

/** One bounded read at a time per detail section, shared by Web and Native. */
export function useMessageDetail(input: {
  message: ConversationMessageListProjection;
  load?: MemeLoopMessageDetailLoader;
  toolInput?: MemeLoopMessageDetailRequest['toolInput'];
  toolResult?: boolean;
  active?: boolean;
  autoLoad?: boolean;
  onError?: (error: unknown) => void;
}) {
  const latest = useRef(input);
  latest.current = input;
  const [detail, setDetail] = useState<LoadedMessageDetail | null>(null);
  const detailReference = useRef<LoadedMessageDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const pending = useRef<AbortController | undefined>(undefined);
  const cancel = useCallback(() => {
    pending.current?.abort();
    pending.current = undefined;
    setLoading(false);
  }, []);
  const loadPage = useCallback(async (cursor?: string) => {
    const options = latest.current;
    if (!options.load || pending.current) return;
    const previous = detailReference.current;
    if (cursor !== undefined && (previous?.nextCursor !== cursor || !previous.seenCursors.includes(cursor))) return;
    const request = new AbortController();
    pending.current = request;
    setLoading(true);
    setError(false);
    try {
      const raw = await options.load(options.message, {
        limit: MEMELOOP_MESSAGE_DETAIL_LIMIT,
        maxBytes: MEMELOOP_MESSAGE_DETAIL_MAX_BYTES,
        signal: request.signal,
        ...(cursor === undefined ? {} : { cursor }),
        ...(options.toolInput ? { toolInput: options.toolInput } : {}),
        ...(options.toolResult ? { toolResult: true } : {}),
      });
      if (request.signal.aborted || pending.current !== request) return;
      if (raw === null && cursor !== undefined) throw new TypeError('a detail continuation cannot be empty');
      const page = raw === null ? null : validateMessageDetailPage(raw);
      const seen = cursor === undefined ? [] : previous?.seenCursors ?? [];
      if (page?.nextCursor !== undefined && seen.includes(page.nextCursor)) throw new TypeError('detail continuation cursor repeated');
      const next = {
        pages: page === null ? [] : cursor === undefined ? [page.text] : [...previous!.pages, page.text],
        seenCursors: page?.nextCursor === undefined ? seen : [...seen, page.nextCursor],
        ...(page?.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
        terminalTruncated: page?.truncated === true && page.nextCursor === undefined,
      };
      detailReference.current = next;
      setDetail(next);
    } catch (cause) {
      if (!request.signal.aborted && pending.current === request) {
        setError(true);
        options.onError?.(cause);
      }
    } finally {
      if (pending.current === request) {
        pending.current = undefined;
        setLoading(false);
      }
    }
  }, []);
  const key = JSON.stringify([
    input.message.conversationId,
    input.message.messageId,
    input.message.detailRef?.type,
    input.toolInput?.callId,
    input.toolInput?.name,
    input.toolInput?.index,
    input.toolResult,
  ]);
  const enabled = !!input.load;
  useEffect(() => {
    cancel();
    detailReference.current = null;
    setDetail(null);
    setError(false);
    let mounted = true;
    if (enabled && latest.current.active !== false && latest.current.autoLoad) {
      // Let a StrictMode probe unmount before starting any host I/O.
      queueMicrotask(() => { if (mounted) void loadPage(); });
    }
    return () => {
      mounted = false;
      pending.current?.abort();
      pending.current = undefined;
    };
  }, [key, enabled, input.autoLoad, cancel, loadPage]);
  useEffect(() => {
    if (input.active !== false) return;
    cancel();
    detailReference.current = null;
    setDetail(null);
    setError(false);
  }, [input.active, cancel]);
  return { detail, loading, error, loadPage, cancel };
}
