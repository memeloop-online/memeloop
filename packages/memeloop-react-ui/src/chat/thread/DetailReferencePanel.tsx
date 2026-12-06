import { Alert, Box, Button, CircularProgress, Paper, Typography } from '@mui/material';
import React from 'react';

import { getDisplayTruncation } from '../displayBounds.js';
import { MEMELOOP_MESSAGE_DETAIL_LIMIT, MEMELOOP_MESSAGE_DETAIL_MAX_BYTES, type MemeLoopMessageDetailRequest, validateMessageDetailPage } from '../messageDetail.js';
import { notifyMemeLoopObserver } from '../observerErrors.js';
import type { MemeLoopChatOperation, MemeLoopMessageProps } from '../types.js';
import type { MemeLoopMessageLabels } from './MemeLoopMessage.js';

export function DetailReferencePanel({
  message,
  loadMessageDetail,
  labels,
  onOperationError,
  onObserverError,
  active = true,
  onActivate,
  preview,
  toolInput,
  toolResult,
  renderDetail,
}: {
  message: MemeLoopMessageProps['message'];
  loadMessageDetail?: MemeLoopMessageProps['loadMessageDetail'];
  labels: MemeLoopMessageLabels;
  onOperationError?: (error: unknown, operation: MemeLoopChatOperation) => void;
  onObserverError?: MemeLoopMessageProps['onObserverError'];
  active?: boolean;
  onActivate?: (messageId: string) => void;
  preview?: React.ReactNode;
  toolInput?: MemeLoopMessageDetailRequest['toolInput'];
  toolResult?: boolean;
  renderDetail?: (text: string) => React.ReactNode;
}) {
  const [expanded, setExpanded] = React.useState(false);
  const [loading, setLoading] = React.useState(false);
  const [detail, setDetail] = React.useState<
    Readonly<{
      pages: readonly string[];
      /** Cursors already offered by a validated page. Kept only to reject loops. */
      seenCursors: readonly string[];
      nextCursor?: string;
      terminalTruncated: boolean;
    }> | null
  >(null);
  const [error, setError] = React.useState<string | null>(null);
  const generationReference = React.useRef(0);
  const controllerReference = React.useRef<AbortController | undefined>(undefined);

  React.useEffect(() => {
    generationReference.current += 1;
    controllerReference.current?.abort();
    controllerReference.current = undefined;
    setExpanded(false);
    setLoading(false);
    setDetail(null);
    setError(null);
    return () => {
      generationReference.current += 1;
      controllerReference.current?.abort();
      controllerReference.current = undefined;
    };
  }, [message.detailRef?.type, message.messageId]);

  React.useEffect(() => {
    if (active) return;
    generationReference.current += 1;
    controllerReference.current?.abort();
    controllerReference.current = undefined;
    setExpanded(false);
    setLoading(false);
    setDetail(null);
    setError(null);
  }, [active]);

  const displayTruncation = getDisplayTruncation(message);
  if (!loadMessageDetail || (!toolInput && !message.detailRef && displayTruncation?.capability !== 'detail')) return <>{preview}</>;

  const loadPage = async (cursor?: string) => {
    const previous = detail;
    if (
      cursor !== undefined && (
        previous === null || previous.nextCursor !== cursor || !previous.seenCursors.includes(cursor)
      )
    ) return;
    onActivate?.(message.messageId);
    generationReference.current += 1;
    const generation = generationReference.current;
    controllerReference.current?.abort();
    const controller = new AbortController();
    controllerReference.current = controller;
    setLoading(true);
    setError(null);
    try {
      const raw = await loadMessageDetail(message, {
        limit: MEMELOOP_MESSAGE_DETAIL_LIMIT,
        maxBytes: MEMELOOP_MESSAGE_DETAIL_MAX_BYTES,
        ...(cursor === undefined ? {} : { cursor }),
        signal: controller.signal,
        ...(toolInput ? { toolInput } : {}),
        ...(toolResult ? { toolResult } : {}),
      });
      if (controller.signal.aborted || generation !== generationReference.current) return;
      if (raw === null && cursor !== undefined) {
        throw new TypeError('a detail continuation cannot be empty');
      }
      const page = raw === null ? null : validateMessageDetailPage(raw);
      const nextCursor = page?.nextCursor;
      // A reload starts a fresh cursor chain. Continuations must never cycle
      // within the chain that is currently on screen.
      const seenCursors = cursor === undefined ? [] : previous?.seenCursors ?? [];
      if (nextCursor !== undefined && seenCursors.includes(nextCursor)) {
        throw new TypeError('detail continuation cursor repeated');
      }
      setDetail({
        pages: page === null ? [] : cursor === undefined ? [page.text] : [...previous!.pages, page.text],
        seenCursors: nextCursor === undefined ? seenCursors : [...seenCursors, nextCursor],
        ...(nextCursor === undefined ? {} : { nextCursor }),
        terminalTruncated: page?.truncated === true && nextCursor === undefined,
      });
      setExpanded(true);
    } catch (error) {
      if (controller.signal.aborted || generation !== generationReference.current) return;
      setError(labels.detailLoadFailed);
      notifyMemeLoopObserver(
        () => onOperationError?.(error, 'load-detail'),
        'message.onOperationError',
        'load-detail',
        onObserverError,
      );
    } finally {
      if (generation === generationReference.current) {
        setLoading(false);
        if (controllerReference.current === controller) controllerReference.current = undefined;
      }
    }
  };

  const handleLoad = (reload = false) => {
    if (!reload && (expanded || loading)) {
      generationReference.current += 1;
      controllerReference.current?.abort();
      controllerReference.current = undefined;
      setLoading(false);
      setExpanded(false);
      setError(null);
      return;
    }
    if (detail !== null && !reload) {
      setExpanded(previous => !previous);
      return;
    }
    void loadPage();
  };

  const detailText = toolInput || toolResult ? [detail?.pages.join('') ?? ''] : detail?.pages ?? [];
  const hasDetailText = detailText.some(Boolean);

  return (
    <Box>
      {!(expanded && hasDetailText) && preview}
      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, alignItems: 'center', maxWidth: '100%' }}>
        <Button
          size='small'
          variant={toolInput || toolResult ? 'text' : 'outlined'}
          onClick={() => {
            handleLoad();
          }}
          sx={{ minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere' }}
        >
          {loading ? <CircularProgress size={14} sx={{ mr: 1 }} /> : null}
          {expanded || loading ? labels.hideDetails : toolInput || toolResult ? labels.showDetails : detail === null ? labels.loadDetails : labels.showDetails}
        </Button>
        {detail !== null && expanded && (
          <Button
            size='small'
            onClick={() => {
              handleLoad(true);
            }}
            disabled={loading}
            sx={{ minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere' }}
          >
            {labels.reloadDetails}
          </Button>
        )}
        {detail?.nextCursor !== undefined && expanded && (
          <Button
            size='small'
            onClick={() => void loadPage(detail.nextCursor)}
            disabled={loading}
            sx={{ minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere' }}
          >
            {loading ? <CircularProgress size={14} sx={{ mr: 1 }} /> : null}
            {labels.loadMoreDetails ?? 'Load more details'}
          </Button>
        )}
      </Box>
      {error && <Alert severity='error' sx={{ mt: 1 }}>{error}</Alert>}
      {expanded && detail !== null && (
        <Paper variant='outlined' sx={{ mt: 1, p: 1.5, maxWidth: '100%', minWidth: 0, maxHeight: 'min(18rem, 45vh)', overflow: 'auto' }}>
          {hasDetailText
            ? detailText.map((text, index) =>
              text && <Box key={index} sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', mt: index === 0 ? 0 : 2 }}>{renderDetail ? renderDetail(text) : text}</Box>
            )
            : <Typography component='div'>{labels.noDetails}</Typography>}
          {detail.terminalTruncated && (
            <Typography component='div' color='text.secondary' sx={{ mt: 2, overflowWrap: 'anywhere' }}>
              {labels.detailTruncated}
            </Typography>
          )}
        </Paper>
      )}
    </Box>
  );
}
