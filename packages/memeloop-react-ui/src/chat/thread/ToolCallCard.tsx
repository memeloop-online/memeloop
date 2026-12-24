import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutlineOutlined';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutlineOutlined';
import { Box, CircularProgress, styled, Typography } from '@mui/material';
import React, { useState } from 'react';
import type { MemeLoopParticipants } from '../participants.js';
import { ToolConversationIdentity } from './ToolConversationIdentity.js';
import { defaultToolWorkLabels, toolCardTitle } from './toolWorkLabels.js';

import { MarkdownMessage } from '../content/MarkdownMessage.js';
import { hasToolPresentation, MessageText, renderToolPresentation } from '../content/MessageContent.js';
import { getDisplayTruncation } from '../displayBounds.js';
import { formatToolArgumentPreview, formatToolArguments, formatToolResultDetail } from '../toolArguments.js';
import type { MemeLoopMessageProps } from '../types.js';
import { DetailReferencePanel } from './DetailReferencePanel.js';
import { defaultLabels, type MemeLoopMessageLabels } from './MemeLoopMessage.js';
import type { ToolHistory } from './toolHistory.js';
import { ToolHistoryControls } from './ToolHistoryControls.js';
import { toolConversationReferences, type ToolEntry, type ToolWorkNavigation } from './workDisclosureModel.js';

const Card = styled('details')(({ theme }) => ({
  minWidth: 0,
  border: `1px solid ${theme.palette.divider}`,
  borderRadius: theme.shape.borderRadius,
  background: theme.palette.background.paper,
  '& > summary': {
    cursor: 'pointer',
    display: 'flex',
    alignItems: 'center',
    minHeight: 36,
    gap: theme.spacing(1),
    padding: theme.spacing(0.5, 1),
    '&::-webkit-details-marker': { display: 'none' },
    '&:focus-visible': { outline: `2px solid ${theme.palette.primary.main}`, outlineOffset: -2 },
  },
  '&[open] > summary > .tool-chevron': { transform: 'rotate(90deg)' },
}));

const TextPane = styled(Box)(({ theme }) => ({
  minWidth: 0,
  maxHeight: 'min(18rem, 45vh)',
  overflow: 'auto',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  padding: theme.spacing(1, 1.5),
}));

function toolInputSummary(input: string | undefined): string {
  if (input === undefined) return '';
  try {
    const fields = JSON.parse(input) as Record<string, unknown> | null;
    return [fields?.command, fields?.query, fields?.filter, fields?.title, fields?.path]
      .find((value): value is string => typeof value === 'string' && value.length > 0) ?? '';
  } catch {
    return '';
  }
}

type CardProps =
  & Pick<MemeLoopMessageProps, 'loadMessageDetail' | 'toolResultRenderers' | 'onOperationError' | 'onObserverError' | 'onActivateDetailDisplay'>
  & ToolWorkNavigation
  & {
    entry: ToolEntry;
    history?: ToolHistory;
    participants?: MemeLoopParticipants;
    labels?: Partial<MemeLoopMessageLabels>;
    activeDetailMessageId?: string;
    isRunning: boolean;
  };

function isWikiResult(entry: ToolEntry, { row, activity }: ToolEntry['results'][number]) {
  return entry.name === 'wiki-search' && !activity?.isError && row.message.metadata?.isError !== true &&
    row.message.metadata?.originalRole !== 'error' && row.message.content.trim() !== '';
}

/** Keep presentations reachable through both work groups and nested script calls. */
export function hasInlineToolResult(entry: ToolEntry, renderers: CardProps['toolResultRenderers']): boolean {
  return entry.results.some(result => hasToolPresentation(result.row.message, renderers) || isWikiResult(entry, result)) ||
    entry.children?.some(child => hasInlineToolResult(child, renderers)) === true;
}

export function ToolCallCard({
  entry,
  labels: overrides,
  loadMessageDetail,
  toolResultRenderers,
  onOperationError,
  onObserverError,
  onActivateDetailDisplay,
  activeDetailMessageId,
  isRunning,
  onOpenToolConversation,
  history,
  participants,
}: CardProps) {
  const labels = { ...defaultToolWorkLabels, ...defaultLabels, ...overrides };
  const call = entry.call;
  const input = call?.activity ?? entry.results[0]?.activity;
  const [open, setOpen] = useState(false);
  const inline = hasInlineToolResult(entry, toolResultRenderers);
  const formattedInput = open && (input?.input !== undefined
    ? formatToolArgumentPreview(input.input)
    : formatToolArguments(entry.results[0]?.row.message.metadata?.toolParameters));
  const failed = entry.results.some(({ row, activity }) => activity?.isError || row.message.metadata?.isError === true);
  const status = failed
    ? <ErrorOutlineIcon color='error' fontSize='inherit' aria-label={labels.error} />
    : entry.results.length > 0
    ? <CheckCircleOutlineIcon color='success' fontSize='inherit' aria-label={labels.toolOutput} />
    : isRunning
    ? <CircularProgress size={14} aria-label={labels.thinking} />
    : null;
  const inputPreview = formattedInput ? <TextPane sx={{ fontFamily: 'monospace', fontSize: '0.8125rem' }} data-testid='tool-call-input'>{formattedInput}</TextPane> : null;
  const firstResult = entry.results[0]?.row.message;
  const inputMessage = call?.row.message ?? firstResult;
  const references = (inline || open) && toolConversationReferences(entry).map(reference => (
    <ToolConversationIdentity
      key={JSON.stringify(reference)}
      reference={reference}
      participants={participants}
      onOpenToolConversation={onOpenToolConversation}
      onError={onOperationError}
      onObserverError={onObserverError}
    />
  ));
  const children = (visible: boolean) =>
    entry.children?.map(child =>
      hasInlineToolResult(child, toolResultRenderers) === visible && (
        <Box key={child.key} sx={{ paddingInlineStart: 2, paddingBlock: 0.5 }}>
          <ToolCallCard
            entry={child}
            history={history}
            participants={participants}
            labels={labels}
            isRunning={isRunning}
            loadMessageDetail={loadMessageDetail}
            toolResultRenderers={toolResultRenderers}
            onOperationError={onOperationError}
            onObserverError={onObserverError}
            onActivateDetailDisplay={onActivateDetailDisplay}
            activeDetailMessageId={activeDetailMessageId}
            onOpenToolConversation={onOpenToolConversation}
          />
        </Box>
      )
    );

  const details = (
    <Card
      data-testid='tool-disclosure'
      data-memeloop-history-anchor={entry.key}
      data-tool-call-id={call?.activity.callId ?? entry.unloadedCallId}
      data-memeloop-message-id={firstResult?.messageId ?? call?.row.message.messageId}
      data-memeloop-turn-id={firstResult?.turnId ?? call?.row.message.turnId}
      open={open}
      onToggle={event => {
        setOpen(event.currentTarget.open);
      }}
      tabIndex={-1}
    >
      <summary>
        <ChevronRightIcon className='tool-chevron' fontSize='small' color='action' />
        <Typography variant='body2' sx={{ fontWeight: 600 }} noWrap>{toolCardTitle(entry, labels, labels.toolResult)}</Typography>
        <Typography component='span' variant='caption' color='text.secondary' sx={{ flex: 1 }} noWrap>
          {entry.children?.length
            ? '· ' + (history?.hasMoreBefore || history?.hasMoreAfter ? labels.loadedToolCalls(entry.children.length) : labels.directToolCalls(entry.children.length))
            : inline
            ? (open ? labels.hideDetails : labels.showDetails)
            : toolInputSummary(input?.input)}
        </Typography>
        {status}
      </summary>
      {open && (
        <ToolHistoryControls history={entry.unloadedCallId || entry.children?.length ? history : undefined} labels={labels}>
          {(inputPreview || input?.inputTruncated) && (
            <Box role='group' aria-label={labels.toolInput} sx={{ minWidth: 0 }}>
              {inputMessage && input?.inputTruncated
                ? (
                  <DetailReferencePanel
                    message={inputMessage}
                    labels={labels}
                    loadMessageDetail={loadMessageDetail}
                    toolInput={{ name: input.name, callId: input.callId, index: call?.index ?? 0 }}
                    preview={inputPreview}
                    autoLoad
                    renderDetail={text => formatToolArgumentPreview(text)}
                    onOperationError={onOperationError}
                    onObserverError={onObserverError}
                  />
                )
                : inputPreview}
            </Box>
          )}
          {!inline && references}
          {children(false)}
          {entry.results.map(({ row }, resultIndex) => {
            const message = row.message;
            const truncation = getDisplayTruncation(message);
            const preview = (
              <TextPane data-testid='tool-call-result'>
                <MessageText message={message} labels={labels} compact />
              </TextPane>
            );
            return (
              <Box key={`${message.messageId}:${resultIndex}`} sx={{ minWidth: 0 }}>
                <Typography variant='caption' color='text.secondary' sx={{ fontWeight: 600, px: 1.5 }}>{labels.toolOutput}</Typography>
                <DetailReferencePanel
                  message={message}
                  labels={labels}
                  loadMessageDetail={truncation?.contentTruncated ? loadMessageDetail : undefined}
                  toolResult
                  renderDetail={formatToolResultDetail}
                  preview={preview}
                  autoLoad
                  onOperationError={onOperationError}
                  onObserverError={onObserverError}
                />
              </Box>
            );
          })}
        </ToolHistoryControls>
      )}
    </Card>
  );
  if (!inline) return details;
  // The raw disclosure may mount/unmount paged readers, never the form or its draft.
  return (
    <Box sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
      {details}
      {references}
      {children(true)}
      {entry.results.map((result, index) => {
        const message = result.row.message;
        const visual = renderToolPresentation({ message, toolResultRenderers, labels }) ??
          (isWikiResult(entry, result)
            ? (
              <TextPane sx={{ whiteSpace: 'normal' }}>
                <MarkdownMessage text={message.content} streaming={false} />
              </TextPane>
            )
            : null);
        return visual != null && <Box key={`${message.messageId}:${index}`} sx={{ minWidth: 0 }}>{visual}</Box>;
      })}
    </Box>
  );
}
