import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutlineOutlined';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutlineOutlined';
import { Box, CircularProgress, styled, Typography } from '@mui/material';
import React, { useState } from 'react';
import type { MemeLoopParticipants } from '../participants.js';
import { ToolConversationIdentity } from './ToolConversationIdentity.js';
import { defaultToolWorkLabels, toolCardTitle } from './toolWorkLabels.js';

import { MarkdownMessage } from '../content/MarkdownMessage.js';
import { MessageContent } from '../content/MessageContent.js';
import { getDisplayTruncation } from '../displayBounds.js';
import { formatToolArgumentPreview, formatToolArguments, formatToolResultDetail } from '../toolArguments.js';
import type { MemeLoopMessageProps } from '../types.js';
import { DetailReferencePanel } from './DetailReferencePanel.js';
import { defaultLabels, type MemeLoopMessageLabels } from './MemeLoopMessage.js';
import type { ToolHistory } from './toolHistory.js';
import { ToolHistoryControls } from './ToolHistoryControls.js';
import { toolConversationReferences, type ToolEntry, toolNeedsReply, type ToolWorkNavigation } from './workDisclosureModel.js';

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
  const [manualOpen, setManualOpen] = useState<boolean>();
  const open = manualOpen ?? toolNeedsReply(entry);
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

  return (
    <Card
      data-testid='tool-disclosure'
      data-memeloop-history-anchor={entry.key}
      data-tool-call-id={call?.activity.callId ?? entry.unloadedCallId}
      data-memeloop-message-id={firstResult?.messageId ?? call?.row.message.messageId}
      data-memeloop-turn-id={firstResult?.turnId ?? call?.row.message.turnId}
      open={open}
      onToggle={event => {
        const expanded = event.currentTarget.open;
        if (expanded !== open) setManualOpen(expanded);
      }}
      tabIndex={-1}
    >
      <summary>
        <ChevronRightIcon className='tool-chevron' fontSize='small' color='action' />
        <Typography variant='body2' sx={{ fontWeight: 600 }} noWrap>{toolCardTitle(entry, labels, labels.toolResult)}</Typography>
        <Typography component='span' variant='caption' color='text.secondary' sx={{ flex: 1 }} noWrap>
          {entry.children?.length
            ? '· ' + (history?.hasMoreBefore || history?.hasMoreAfter ? labels.loadedToolCalls(entry.children.length) : labels.directToolCalls(entry.children.length))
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
          {toolConversationReferences(entry).map(reference => (
            <ToolConversationIdentity
              key={JSON.stringify(reference)}
              reference={reference}
              participants={participants}
              onOpenToolConversation={onOpenToolConversation}
              onError={onOperationError}
              onObserverError={onObserverError}
            />
          ))}
          {entry.children?.map(child => (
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
          ))}
          {entry.results.map(({ row, activity }, resultIndex) => {
            const message = row.message;
            const truncation = getDisplayTruncation(message);
            // A complete presentation owns the interaction even when its raw JSON is paged.
            const hasPresentation = message.presentations?.some(item =>
              !item.truncated && item.payload !== undefined && (item.toolName === 'ask-question' || toolResultRenderers?.[item.toolName])
            );
            const renderResult = entry.name === 'wiki-search' && !activity?.isError && message.metadata?.isError !== true
              ? (body: string) => (
                <Box sx={{ whiteSpace: 'normal' }}>
                  <MarkdownMessage text={body} streaming={false} />
                </Box>
              )
              : undefined;
            const preview = (
              <TextPane data-testid='tool-call-result'>
                {renderResult
                  ? renderResult(message.content)
                  : <MessageContent message={message} toolResultRenderers={toolResultRenderers} labels={labels} compact />}
              </TextPane>
            );
            return (
              <Box key={`${message.messageId}:${resultIndex}`} sx={{ minWidth: 0 }}>
                <Typography variant='caption' color='text.secondary' sx={{ fontWeight: 600, px: 1.5 }}>{labels.toolOutput}</Typography>
                <DetailReferencePanel
                  message={message}
                  labels={labels}
                  loadMessageDetail={truncation?.contentTruncated && !hasPresentation ? loadMessageDetail : undefined}
                  toolResult
                  renderDetail={renderResult ?? formatToolResultDetail}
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
}
