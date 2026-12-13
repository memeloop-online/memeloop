import { Alert, Box, Button, CircularProgress, Paper, Typography } from '@mui/material';
import React from 'react';

import { getDisplayTruncation } from '../displayBounds.js';
import type { MemeLoopMessageDetailRequest } from '../messageDetail.js';
import { notifyMemeLoopObserver } from '../observerErrors.js';
import type { MemeLoopChatOperation, MemeLoopMessageProps } from '../types.js';
import { useMessageDetail } from '../useMessageDetail.js';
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
  autoLoad = false,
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
  autoLoad?: boolean;
}) {
  const [expanded, setExpanded] = React.useState(autoLoad);
  const displayTruncation = getDisplayTruncation(message);
  const supported = !!loadMessageDetail && (!!toolInput || !!message.detailRef || displayTruncation?.capability === 'detail');
  const { detail, loading, error, loadPage: readPage, cancel } = useMessageDetail({
    message,
    load: supported ? loadMessageDetail : undefined,
    toolInput,
    toolResult,
    active,
    autoLoad,
    onError: error => {
      notifyMemeLoopObserver(() => onOperationError?.(error, 'load-detail'), 'message.onOperationError', 'load-detail', onObserverError);
    },
  });
  React.useEffect(() => {
    setExpanded(autoLoad);
  }, [message.conversationId, message.messageId, message.detailRef?.type, autoLoad]);
  React.useEffect(() => {
    if (!active) setExpanded(false);
  }, [active]);
  if (!supported) return <>{preview}</>;
  const loadPage = async (cursor?: string) => {
    if (!autoLoad) onActivate?.(message.messageId);
    setExpanded(true);
    await readPage(cursor);
  };
  const handleLoad = (reload = false) => {
    if (!reload && (expanded || loading)) {
      cancel();
      setExpanded(false);
    } else if (detail !== null && !reload) setExpanded(true);
    else void loadPage();
  };

  const detailText = toolInput || toolResult ? [detail?.pages.join('') ?? ''] : detail?.pages ?? [];
  const hasDetailText = detailText.some(Boolean);

  const continuation = detail?.nextCursor !== undefined && expanded && (
    <Button
      size='small'
      onClick={() => void loadPage(detail.nextCursor)}
      disabled={loading}
      sx={{ minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere' }}
    >
      {loading ? <CircularProgress size={14} sx={{ mr: 1 }} /> : null}
      {labels.loadMoreDetails ?? 'Load more details'}
    </Button>
  );

  return (
    <Box>
      {!(expanded && hasDetailText) && preview}
      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, alignItems: 'center', maxWidth: '100%' }}>
        {!autoLoad && (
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
        )}
        {(!autoLoad && detail !== null && expanded || autoLoad && error) && (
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
        {!autoLoad && continuation}
      </Box>
      {autoLoad && loading && detail === null && <CircularProgress size={16} aria-label={labels.loadDetails} sx={{ m: 1 }} />}
      {error && <Alert severity='error' sx={{ mt: 1 }}>{labels.detailLoadFailed}</Alert>}
      {expanded && detail !== null && (
        <Paper variant='outlined' sx={{ mt: 1, p: 1.5, maxWidth: '100%', minWidth: 0, maxHeight: 'min(18rem, 45vh)', overflow: 'auto' }}>
          {hasDetailText
            ? detailText.map((text, index) =>
              text && (
                <Box
                  key={index}
                  sx={{
                    whiteSpace: 'pre-wrap',
                    overflowWrap: 'anywhere',
                    fontFamily: toolInput || toolResult ? 'monospace' : undefined,
                    fontSize: toolInput || toolResult ? '0.8125rem' : undefined,
                    mt: index === 0 ? 0 : 2,
                  }}
                >
                  {renderDetail ? renderDetail(text) : text}
                </Box>
              )
            )
            : <Typography component='div'>{labels.noDetails}</Typography>}
          {detail.terminalTruncated && (
            <Typography component='div' color='text.secondary' sx={{ mt: 2, overflowWrap: 'anywhere' }}>
              {labels.detailTruncated}
            </Typography>
          )}
        </Paper>
      )}
      {autoLoad && continuation}
    </Box>
  );
}
