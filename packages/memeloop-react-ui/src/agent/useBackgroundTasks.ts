import { useCallback, useEffect, useRef, useState } from 'react';
import { type BackgroundTaskFilter, getBackgroundTaskLabels } from './backgroundTaskLabels.js';
import { type BackgroundTaskPage, type BackgroundTaskViewerProps, presentBackgroundTask, taskTime } from './backgroundTaskView.js';

interface Page extends BackgroundTaskPage {
  cursors: string[];
  syncedAt: number;
  cached?: boolean;
}

const limit = 20;

/** Keep only the current page and the opaque cursors needed to go back. */
export function useBackgroundTasks({ client, conversationId, locale, source, onOpenChild }: BackgroundTaskViewerProps) {
  const labels = getBackgroundTaskLabels(locale);
  const [page, setPage] = useState<Page>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'unavailable' | 'unconfirmed' | 'openFailed'>();
  const [selection, setSelection] = useState<string>();
  const [confirmRevision, setConfirmRevision] = useState<number>();
  const [filter, setFilter] = useState<BackgroundTaskFilter>('all');
  const [query, setQuery] = useState('');
  const inFlight = useRef(false);
  const scope = useRef(0);

  const load = useCallback(async (cursors: string[], initial = false) => {
    if (inFlight.current) return;
    const generation = scope.current;
    inFlight.current = true;
    setBusy(true);
    setConfirmRevision(undefined);
    setError(undefined);
    if (initial && client.readCachedTasks) {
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
      setPage({ ...result, cursors, syncedAt: Date.now() });
      setSelection(id => result.items.some(task => task.taskId === id) ? id : undefined);
    } catch {
      if (generation === scope.current) setError('unavailable');
    } finally {
      if (generation === scope.current) {
        inFlight.current = false;
        setBusy(false);
      }
    }
  }, [client, conversationId]);

  useEffect(() => {
    setPage(undefined);
    setSelection(undefined);
    void load([], true);
    return () => {
      scope.current++;
      inFlight.current = false;
    };
  }, [load]);

  const refresh = useCallback(() => load(page?.cursors ?? []), [load, page]);
  const tasks = page?.items.map(task => presentBackgroundTask(task, labels, locale)) ?? [];
  const selected = tasks.find(item => item.task.taskId === selection);
  const stale = page?.cached || error === 'unavailable' || error === 'unconfirmed';
  const canCancel = selected?.canCancel && !stale && !busy;
  const confirming = confirmRevision !== undefined && confirmRevision === selected?.task.revision;
  const select = (id?: string) => {
    setSelection(id);
    setConfirmRevision(undefined);
    if (error === 'openFailed') setError(undefined);
  };

  async function cancel() {
    if (!selected || !canCancel || inFlight.current) return;
    const { task } = selected;
    if (!confirming) {
      setConfirmRevision(task.revision);
      return;
    }
    const generation = scope.current;
    inFlight.current = true;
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
        inFlight.current = false;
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
    previous: page?.cursors.length ? () => load(page.cursors.slice(0, -1)) : undefined,
    next: page && nextCursor ? () => load([...page.cursors, nextCursor]) : undefined,
    pageIndex: page?.cursors.length ?? 0,
    openChild: child && selected && onOpenChild && !busy && !stale
      ? (close: () => void) =>
        onOpenChild(child, selected.title).then(close, () => {
          setError('openFailed');
        })
      : undefined,
  };
}
