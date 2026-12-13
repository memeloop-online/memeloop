import { useEffect, useRef, useState } from 'react';
import type { MemeLoopChatAdapter } from '../coreTypes.js';

export type ToolHistory = Pick<
  MemeLoopChatAdapter,
  'conversationId' | 'hasMoreBefore' | 'hasMoreAfter' | 'isLoadingMoreBefore' | 'isLoadingMoreAfter' | 'loadMoreBefore' | 'loadMoreAfter'
>;

/** One edge gesture loads one bounded controller page; unmount cancels it. */
export function useToolHistory(history: ToolHistory | undefined) {
  const active = useRef<AbortController | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    setBusy(false);
    setError(false);
    return () => {
      active.current?.abort();
      active.current = undefined;
    };
  }, [history?.conversationId]);
  const run = (direction: 'before' | 'after', restore?: () => Promise<void>) => {
    const load = direction === 'before' ? history?.loadMoreBefore : history?.loadMoreAfter;
    const hasMore = direction === 'before' ? history?.hasMoreBefore : history?.hasMoreAfter;
    if (!load || !hasMore || active.current || history?.isLoadingMoreBefore || history?.isLoadingMoreAfter) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError(false);
    void Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return load(controller.signal);
    }).then(async () => {
      controller.signal.throwIfAborted();
      await restore?.();
    }).catch(() => {
      if (!controller.signal.aborted) setError(true);
    }).finally(() => {
      if (active.current === controller) {
        active.current = undefined;
        setBusy(false);
      }
    });
  };
  return { run, error, busy: busy || history?.isLoadingMoreBefore === true || history?.isLoadingMoreAfter === true };
}
