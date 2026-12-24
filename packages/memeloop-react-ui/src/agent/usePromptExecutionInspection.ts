import {
  MAX_PROMPT_PREVIEW_AUDIT_DETAIL_CHUNK_BYTES,
  MAX_PROMPT_PREVIEW_AUDIT_PAGE_BYTES,
  MAX_PROMPT_PREVIEW_AUDIT_PAGE_ENTRIES,
  type PromptPreviewAuditDetailTarget,
} from 'memeloop';
import { useCallback, useEffect, useRef, useState } from 'react';
import { type PromptExecutionInspectorProps, promptInspectorLabels } from './promptInspection.js';
import { comparePromptRequests, type PromptRequestComparison } from './promptRequestComparison.js';

function useRequestComparison({ audit, controller, comparison }: PromptExecutionInspectorProps, labels: ReturnType<typeof promptInspectorLabels>) {
  const [result, setResult] = useState<'pending' | 'error' | 'unavailable' | PromptRequestComparison>();
  const active = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    setResult(undefined);
    return () => {
      active.current?.abort();
      active.current = undefined;
    };
  }, [audit, comparison?.current]);

  if (!comparison) return undefined;
  const toggle = async () => {
    if (active.current) {
      active.current.abort();
      active.current = undefined;
      setResult(undefined);
      return;
    }
    const operation = new AbortController();
    const { signal } = operation;
    active.current = operation;
    setResult('pending');
    try {
      const other = await comparison.loadOther(signal);
      if (!other) {
        if (!signal.aborted) setResult('unavailable');
        return;
      }
      // A remote read may settle long after cancellation. Don't keep the
      // temporary session alive while waiting for its reply.
      const release = () => {
        other.release();
      };
      if (signal.aborted) {
        release();
        return;
      }
      signal.addEventListener('abort', release, { once: true });
      try {
        const current = { audit, controller };
        const summary = comparison.current === 'next'
          ? await comparePromptRequests(other, current, signal)
          : await comparePromptRequests(current, other, signal);
        if (!signal.aborted) setResult(summary);
      } finally {
        signal.removeEventListener('abort', release);
        if (!signal.aborted) release();
      }
    } catch {
      if (!signal.aborted) setResult('error');
    } finally {
      if (active.current === operation) active.current = undefined;
    }
  };

  return {
    toggle,
    action: result === 'pending' ? labels.cancelComparison : labels.compare,
    error: result === 'error',
    text: typeof result === 'object'
      ? labels.comparisonSummary(result)
      : result === 'pending'
      ? labels.comparing
      : result === 'unavailable'
      ? labels.unavailable
      : result === 'error'
      ? labels.comparisonError
      : undefined,
  };
}

export function usePromptExecutionInspection(props: PromptExecutionInspectorProps) {
  const { audit, controller } = props;
  const labels = promptInspectorLabels(props);
  const comparison = useRequestComparison(props, labels);
  const [page, setPage] = useState(audit.initialPage);
  const [detail, setDetail] = useState<{
    target: PromptPreviewAuditDetailTarget;
    text: string;
    nextCursor?: string;
  }>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const generation = useRef(0);

  useEffect(() => {
    generation.current += 1;
    setPage(audit.initialPage);
    setDetail(undefined);
    setLoading(false);
    setError(false);
    return () => {
      generation.current += 1;
    };
  }, [audit]);

  const closeDetail = useCallback(() => {
    generation.current += 1;
    setDetail(undefined);
    setLoading(false);
    setError(false);
  }, []);

  const loadPage = useCallback(async (direction: 'before' | 'after') => {
    const cursor = direction === 'before' ? page.previousCursor : page.nextCursor;
    if (!cursor) return;
    const current = ++generation.current;
    setLoading(true);
    setError(false);
    try {
      const next = await controller.getAuditPage({
        mode: direction,
        cursor,
        sessionId: audit.sessionId,
        expectedRevision: audit.revision,
        limit: MAX_PROMPT_PREVIEW_AUDIT_PAGE_ENTRIES,
        maxBytes: MAX_PROMPT_PREVIEW_AUDIT_PAGE_BYTES,
      });
      if (current !== generation.current) return;
      setPage(next);
      setDetail(undefined);
    } catch {
      if (current === generation.current) setError(true);
    } finally {
      if (current === generation.current) setLoading(false);
    }
  }, [audit, controller, page]);

  const loadDetail = useCallback(async (target: PromptPreviewAuditDetailTarget, cursor?: string) => {
    const current = ++generation.current;
    setLoading(true);
    setError(false);
    // Keep the list and scroll position available for a local, immediate Back.
    setDetail(previous => cursor ? previous : { target, text: '' });
    try {
      const chunk = await controller.getAuditDetail({
        sessionId: audit.sessionId,
        expectedRevision: audit.revision,
        target,
        ...(cursor === undefined ? {} : { cursor }),
        maxBytes: MAX_PROMPT_PREVIEW_AUDIT_DETAIL_CHUNK_BYTES,
      });
      if (current !== generation.current) return;
      setDetail({
        target,
        text: new TextDecoder().decode(chunk.canonicalUtf8),
        nextCursor: chunk.nextCursor,
      });
    } catch {
      if (current === generation.current) setError(true);
    } finally {
      if (current === generation.current) setLoading(false);
    }
  }, [audit, controller]);

  const entries = page.items;
  const shown = page.sampled || !entries.length ? entries.length : `${entries[0].entryIndex + 1}–${entries.at(-1)!.entryIndex + 1}`;
  const pageLabel = page.hasMoreBefore || page.hasMoreAfter ? `${shown} / ${page.totalEntries}` : undefined;
  return { labels, comparison, page, pageLabel, detail, loading, error, loadPage, loadDetail, closeDetail };
}
