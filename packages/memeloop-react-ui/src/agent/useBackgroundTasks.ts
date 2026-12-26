import { useCallback, useEffect, useRef, useState } from 'react';
import { type BackgroundTaskFilter, getBackgroundTaskLabels } from './backgroundTaskLabels.js';
import { type BackgroundTaskPage, type BackgroundTaskViewerProps, presentBackgroundTask, taskTime } from './backgroundTaskView.js';

interface Page extends BackgroundTaskPage {
  cursors: string[];
  syncedAt: number;
  cached?: boolean;
}

const limit = 20;
const refreshDelay = 4000;

/** Keep only the current page and the opaque cursors needed to go back. */
export function useBackgroundTasks({ client, conversationId, locale, source, onOpenChild }: BackgroundTaskViewerProps, visible: boolean) {
  const labels = getBackgroundTaskLabels(locale);
  const [page, setPage] = useState<Page>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'unavailable' | 'unconfirmed' | 'openFailed'>();
  const [selection, setSelection] = useState<string>();
  const [confirmRevision, setConfirmRevision] = useState<number>();
  const [filter, setFilter] = useState<BackgroundTaskFilter>('all');
  const [query, setQuery] = useState('');
  const [interruptedPoll, setInterruptedPoll] = useState<number>();
  const inFlight = useRef<'silent' | 'user' | undefined>(undefined);
  const scope = useRef(0);
  const wasVisible = useRef(visible);

  // A late poll must not change the revision being confirmed or replace a newly selected page.
  const interruptPoll = useCallback(() => {
    if (inFlight.current === 'silent') {
      // The transport cannot abort: defer further polling until this request settles.
      setInterruptedPoll(scope.current);
      scope.current++;
      inFlight.current = undefined;
    }
  }, []);

  const load = useCallback(async (cursors: string[], mode: 'initial' | 'refresh' | 'navigate' | 'silent' = 'refresh') => {
    if (mode === 'navigate') interruptPoll();
    if (inFlight.current) return;
    const generation = scope.current;
    inFlight.current = mode === 'silent' ? 'silent' : 'user';
    if (mode !== 'silent') {
      setBusy(true);
      setConfirmRevision(undefined);
      setError(undefined);
    }
    if (mode === 'initial' && client.readCachedTasks) {
      void client.readCachedTasks(conversationId).then(cached => {
        if (cached && generation === scope.current && cached.items.every(task => task.conversationId === conversationId)) {
          setPage(current => current ?? { ...cached, cursors: [], cached: true });
        }
      }).catch(() => undefined);
    }
    try {
      const cursor = cursors.at(-1);
      const result = await client.listBackgroundTasks(conversationId, cursor ? { cursor, limit } : { limit });
      if (generation !== scope.current) return;
      if (result.items.some(task => task.conversationId !== conversationId) || (result.nextCursor && cursors.includes(result.nextCursor))) {
        throw new Error('Invalid background task page');
      }
      setError(undefined);
      setPage({ ...result, cursors, syncedAt: Date.now() });
      setSelection(id => result.items.some(task => task.taskId === id) ? id : undefined);
    } catch {
      if (generation === scope.current) setError('unavailable');
    } finally {
      if (generation === scope.current) {
        inFlight.current = undefined;
        if (mode !== 'silent') setBusy(false);
      } else if (mode === 'silent') {
        setInterruptedPoll(current => current === generation ? undefined : current);
      }
    }
  }, [client, conversationId, interruptPoll]);

  useEffect(() => {
    setPage(undefined);
    setSelection(undefined);
    setInterruptedPoll(undefined);
    void load([], 'initial');
    return () => {
      scope.current++;
      inFlight.current = undefined;
    };
  }, [load]);

  const refresh = useCallback(() => load(page?.cursors ?? []), [load, page]);
  const tasks = page?.items.map(task => presentBackgroundTask(task, labels, locale)) ?? [];
  const selected = tasks.find(item => item.task.taskId === selection);
  const stale = page?.cached || error === 'unavailable' || error === 'unconfirmed';
  const canCancel = selected?.canCancel && !stale && !busy;
  const confirming = confirmRevision !== undefined && confirmRevision === selected?.task.revision;
  useEffect(() => {
    const resumed = visible && !wasVisible.current;
    wasVisible.current = visible;
    if (!visible || busy || confirming || interruptedPoll !== undefined) return;
    if (resumed) {
      void load(page?.cursors ?? [], 'silent');
      return;
    }
    if (error || page?.cached || !page?.items.some(task => task.state === 'active' || task.state === 'stopping')) return;
    // A successful response replaces `page` and schedules the next tick, even on slow hosts.
    const timer = setTimeout(() => void load(page.cursors, 'silent'), refreshDelay);
    return () => {
      clearTimeout(timer);
    };
  }, [visible, busy, confirming, interruptedPoll, error, page, load]);

  const select = (id?: string) => {
    setSelection(id);
    setConfirmRevision(undefined);
    if (error === 'openFailed') setError(undefined);
  };

  async function cancel() {
    if (!selected || !canCancel) return;
    interruptPoll();
    if (inFlight.current) return;
    const { task } = selected;
    if (!confirming) {
      setConfirmRevision(task.revision);
      return;
    }
    const generation = scope.current;
    inFlight.current = 'user';
    setBusy(true);
    setConfirmRevision(undefined);
    setError(undefined);
    try {
      const receipt = await client.cancelBackgroundTask(conversationId, task.taskId, task.revision);
      if (generation !== scope.current) return;
      if (receipt.conversationId !== conversationId || receipt.taskId !== task.taskId || receipt.revision < task.revision) {
        throw new Error('Invalid cancellation receipt');
      }
      setPage(current =>
        current && {
          ...current,
          items: current.items.map(item => item.taskId === task.taskId ? receipt : item),
        }
      );
    } catch {
      if (generation === scope.current) setError('unconfirmed');
    } finally {
      if (generation === scope.current) {
        inFlight.current = undefined;
        setBusy(false);
      }
    }
  }

  const needle = query.trim().toLocaleLowerCase();
  const items = tasks.filter(item => (filter === 'all' || item.group === filter) && [item.title, item.kind, item.status].some(text => text.toLocaleLowerCase().includes(needle)));
  const child = selected?.task.kind === 'agent' ? selected.task.childConversationId : undefined;
  const repairCount = tasks.filter(item => item.group === 'repair').length;
  const more = page?.nextCursor ? '+' : '';
  const nextCursor = page?.nextCursor;
  return {
    labels,
    busy,
    selected,
    select,
    items,
    filter,
    setFilter,
    query,
    setQuery,
    confirming,
    canCancel,
    cancel,
    refresh,
    keep: () => {
      setConfirmRevision(undefined);
    },
    error: error && labels[error],
    count: page && !stale && !page.cursors.length ? `${tasks.length}${more}${repairCount ? ` · ${labels.filter.repair} ${repairCount}${more}` : ''}` : undefined,
    source: source && !tasks.some(item => item.task.ownerNodeId === source) ? `${labels.source}: ${source}` : undefined,
    synced: page && `${labels.synced} ${taskTime(page.syncedAt, locale)}`,
    empty: page && !busy && !stale && !items.length ? (tasks.length || page.cursors.length || page.nextCursor ? labels.noMatch : labels.empty) : undefined,
    previous: page?.cursors.length ? () => load(page.cursors.slice(0, -1), 'navigate') : undefined,
    next: page && nextCursor ? () => load([...page.cursors, nextCursor], 'navigate') : undefined,
    pageIndex: page?.cursors.length ?? 0,
    openChild: child && selected && onOpenChild && !busy && !stale
      ? (close: () => void) =>
        onOpenChild(child, selected.title).then(close, () => {
          setError('openFailed');
        })
      : undefined,
  };
}
