import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import LibraryBooksIcon from '@mui/icons-material/LibraryBooks';
import { Alert, Box, Button, Chip, CircularProgress, Collapse, Paper, styled } from '@mui/material';
import React, { useMemo } from 'react';
import { type AttachmentActionLabels, AttachmentFiles } from '../AttachmentFiles.js';
import { hasVisibleMessageBody } from '../messageIdentityVisibility.js';
import { isIncomingConversationMessage, resolveMessageParticipants } from '../participants.js';
import { DetailReferencePanel } from './DetailReferencePanel.js';
import { MessageEditor, type MessageEditorLabels } from './MessageEditor.js';
import { MessageToolbar } from './MessageToolbar.js';
import { ParticipantIdentity } from './ParticipantIdentity.js';
import type { ToolWorkLabels } from './toolWorkLabels.js';
import { isToolMessage } from './workDisclosureModel.js';

import { MessageContent } from '../content/MessageContent.js';
import type { MessageContentLabels } from '../content/MessageContent.js';
import type { MemeLoopChatOperation } from '../coreTypes.js';
import { getDisplayTruncation, resolveDisplayTruncationAction } from '../displayBounds.js';
import { MEMELOOP_REASONING_PAGE_MAX_BYTES, messageReasoningProjection, validateMessageReasoningPage } from '../messageReasoning.js';
import { notifyMemeLoopObserver } from '../observerErrors.js';
import type { MemeLoopMessageProps, WikiTiddlerClickData } from '../types.js';
import {
  imageAttachmentReferences,
  isAttachmentOnlyDelivery,
  isSafeRasterImageMimeType,
  MEMELOOP_VISIBLE_ATTACHMENT_MAX_BYTES,
  MEMELOOP_VISIBLE_ATTACHMENT_MAX_COUNT,
  messageHydrationIdentity,
  messageHydrationRevision,
  messageNeedsVisibleAttachmentHydration,
} from '../visibleAttachmentHydration.js';
import type { MemeLoopVisibleAttachmentHydrationResult } from '../visibleAttachmentHydration.js';
import { subscribeVisibleAttachmentHydration } from '../visibleAttachmentHydrationStore.js';

// ── Helpers ──────────────────────────────────────────────────────────────────

class MemeLoopAttachmentCleanupError extends Error {
  public readonly name = 'MemeLoopAttachmentCleanupError';
  public readonly code = 'attachment-preview-revoke-failed' as const;

  public constructor(cause: unknown) {
    super('attachment-preview-revoke-failed', { cause });
  }
}

/**
 * Calculate whether a message should appear "expired" / grayed-out based on its
 * `duration` metadata. A duration of 0 means always expired; a positive number
 * means expired after that many messages have passed.
 */
function isMessageExpired(
  message: { duration?: number | null },
  messageIndex: number,
  totalMessages: number,
): boolean {
  if (message.duration === undefined || message.duration === null) return false;
  if (message.duration === 0) return true;
  return totalMessages - 1 - messageIndex >= message.duration;
}

// ── Image attachment ─────────────────────────────────────────────────────────

function ImagePreview(
  { alt, file, onError, onObserverError }: { alt: string; file: unknown; onError?: (error: Error) => void; onObserverError?: MemeLoopMessageProps['onObserverError'] },
) {
  const [preview, setPreview] = React.useState<Readonly<{ file: File; url: string }> | undefined>();

  React.useEffect(() => {
    setPreview(undefined);
    if (
      typeof File === 'undefined' || !(file instanceof File) ||
      !isSafeRasterImageMimeType(file.type) || typeof URL.createObjectURL !== 'function'
    ) return;
    try {
      const objectUrl = URL.createObjectURL(file);
      setPreview({ file, url: objectUrl });
      return () => {
        revokePreviewUrls([{ url: objectUrl }], onError, onObserverError);
      };
    } catch (error) {
      // A local composer preview is optional, but hosts still need an
      // observable operation failure when allocation is denied.
      setPreview(undefined);
      notifyMemeLoopObserver(
        () => onError?.(error instanceof Error ? error : new Error('attachment preview could not be created')),
        'attachment-preview.onError',
        'load-visible-attachments',
        onObserverError,
      );
    }
  }, [file, onError, onObserverError]);

  const url = preview && preview.file === file ? preview.url : undefined;
  if (!url) return null;

  return (
    <Box
      component='img'
      src={url}
      alt={alt}
      data-testid='message-image-attachment'
      sx={{
        maxWidth: '100%',
        maxHeight: 300,
        borderRadius: 1,
        mb: 1,
        display: 'block',
        cursor: 'default',
      }}
    />
  );
}

function HydratedImagePreviews({
  alt,
  hydration,
  onError,
  onObserverError,
}: {
  alt: string;
  hydration: MemeLoopVisibleAttachmentHydrationResult | null;
  onError: (error: unknown) => void;
  onObserverError?: MemeLoopMessageProps['onObserverError'];
}) {
  const [previews, setPreviews] = React.useState<readonly { key: string; name: string; url: string }[]>([]);

  React.useEffect(() => {
    const created: Array<{ key: string; name: string; url: string }> = [];
    try {
      if (typeof URL.createObjectURL === 'function') {
        for (const attachment of hydration?.attachments ?? []) {
          if (attachment.source.kind !== 'bytes') continue;
          // Use an exact ArrayBuffer copy. It keeps SharedArrayBuffer and mutable
          // host views outside Blob/object-URL lifetime.
          const bytes = new Uint8Array(attachment.source.data);
          const url = URL.createObjectURL(new Blob([bytes.buffer], { type: attachment.reference.mimeType }));
          created.push({ key: attachment.reference.contentHash, name: attachment.reference.filename, url });
        }
      }
      setPreviews(created);
    } catch (error) {
      revokePreviewUrls(created, onError, onObserverError);
      setPreviews([]);
      notifyMemeLoopObserver(
        () => {
          onError(error);
        },
        'attachment-preview.onError',
        'load-visible-attachments',
        onObserverError,
      );
      return;
    }
    return () => {
      revokePreviewUrls(created, onError, onObserverError);
    };
  }, [hydration, onError, onObserverError]);

  if (previews.length === 0) return null;
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, mb: 1 }}>
      {previews.map(preview => (
        <Box
          key={preview.key}
          component='img'
          src={preview.url}
          alt={`${alt}: ${preview.name}`}
          data-testid='message-image-attachment'
          sx={{ maxWidth: '100%', maxHeight: 300, borderRadius: 1, display: 'block', cursor: 'default' }}
        />
      ))}
    </Box>
  );
}

function revokePreviewUrls(
  previews: readonly { url: string }[],
  onError?: (error: Error) => void,
  onObserverError?: MemeLoopMessageProps['onObserverError'],
): void {
  for (const preview of previews) {
    try {
      URL.revokeObjectURL(preview.url);
    } catch (error) {
      const cleanupError = new MemeLoopAttachmentCleanupError(error);
      notifyMemeLoopObserver(
        () => onError?.(cleanupError),
        'attachment-preview.revokeObjectURL',
        'load-visible-attachments',
        onObserverError,
      );
    }
  }
}

function useVisibleAttachmentHydration(
  message: MemeLoopMessageProps['message'],
  loader: MemeLoopMessageProps['loadVisibleAttachments'],
  residentRevision: string | undefined,
  enabled: boolean,
  onError: MemeLoopMessageProps['onAttachmentHydrationError'],
  onObserverError: MemeLoopMessageProps['onObserverError'],
) {
  const rootReference = React.useRef<HTMLDivElement>(null);
  const [visible, setVisible] = React.useState(() => typeof IntersectionObserver === 'undefined');
  const [hydration, setHydration] = React.useState<MemeLoopVisibleAttachmentHydrationResult | null>(null);
  const [attempt, retry] = React.useReducer((value: number) => value + 1, 0);
  const [error, setError] = React.useState<Error | null>(null);
  const reportError = React.useCallback((value: unknown) => {
    const normalized = value instanceof Error ? value : new Error('attachment hydration failed');
    setError(normalized);
    notifyMemeLoopObserver(() => onError?.(normalized), 'attachment-hydration.onError', 'load-visible-attachments', onObserverError);
  }, [onError, onObserverError]);

  React.useEffect(() => {
    if (!enabled) {
      setVisible(false);
      return;
    }
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const node = rootReference.current;
    if (!node) return;
    const observer = new IntersectionObserver(entries => {
      setVisible(entries.some(entry => entry.target === node && entry.isIntersecting));
    }, { threshold: 0 });
    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, [enabled, message.messageId]);

  React.useEffect(() => {
    setHydration(null);
    setError(null);
    if (!loader || !enabled || !visible) return;
    const identity = messageHydrationIdentity(message);
    const revision = messageHydrationRevision(message, residentRevision);
    const references = imageAttachmentReferences(message);
    return subscribeVisibleAttachmentHydration(
      loader,
      {
        message,
        identity,
        revision,
        references,
        referencesOmitted: references.length === 0 && messageNeedsVisibleAttachmentHydration(message),
        maxCount: MEMELOOP_VISIBLE_ATTACHMENT_MAX_COUNT,
        maxBytes: MEMELOOP_VISIBLE_ATTACHMENT_MAX_BYTES,
      },
      {
        result: value => {
          setHydration(value);
        },
        error: reportError,
      },
    );
  }, [attempt, enabled, loader, message, reportError, residentRevision, visible]);

  const current = enabled && visible && hydration?.revision === messageHydrationRevision(message, residentRevision) ? hydration : null;
  return { error, hydration: current, reportError, retry, rootReference };
}

// ── Wiki tiddler attachment ──────────────────────────────────────────────────

type WikiTiddlerChip = WikiTiddlerClickData;

function WikiTiddlerChips({
  tiddlers,
  onTiddlerClick,
}: {
  tiddlers: readonly WikiTiddlerChip[];
  onTiddlerClick?: (tiddler: WikiTiddlerClickData) => void;
}) {
  if (tiddlers.length === 0) return null;

  return (
    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, mb: 1 }}>
      {tiddlers.map((tiddler, index) => (
        <Chip
          key={index}
          icon={<LibraryBooksIcon />}
          label={`${tiddler.workspaceName}: ${tiddler.tiddlerTitle}`}
          size='small'
          data-testid={`wiki-tiddler-chip-message-${index}`}
          sx={{ maxWidth: 300, cursor: onTiddlerClick ? 'pointer' : undefined }}
          title={tiddler.renderedContent
            ? tiddler.renderedContent.substring(0, 100) + '...'
            : tiddler.tiddlerTitle}
          onClick={onTiddlerClick && tiddler.workspaceId
            ? () => {
              onTiddlerClick({
                workspaceId: tiddler.workspaceId,
                workspaceName: tiddler.workspaceName,
                tiddlerTitle: tiddler.tiddlerTitle,
                ...(tiddler.renderedContent === undefined ? {} : { renderedContent: tiddler.renderedContent }),
                ...(tiddler.contentProjection === undefined ? {} : { contentProjection: tiddler.contentProjection }),
              });
            }
            : undefined}
        />
      ))}
    </Box>
  );
}

// ── Utilities for reading attachments from ChatMessage metadata ───────────────

function getFileAttachment(message: { metadata?: Record<string, unknown> }): unknown {
  return message.metadata?.file;
}

function isWikiTiddlerContentProjection(value: unknown): value is NonNullable<WikiTiddlerClickData['contentProjection']> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const candidate = value as Partial<NonNullable<WikiTiddlerClickData['contentProjection']>>;
    const originalUtf8Bytes = candidate.originalUtf8Bytes;
    const includedUtf8Bytes = candidate.includedUtf8Bytes;
    if (
      typeof candidate.truncated !== 'boolean' ||
      typeof originalUtf8Bytes !== 'number' ||
      !Number.isSafeInteger(originalUtf8Bytes) ||
      originalUtf8Bytes < 0 ||
      typeof includedUtf8Bytes !== 'number' ||
      !Number.isSafeInteger(includedUtf8Bytes) ||
      includedUtf8Bytes < 0 ||
      includedUtf8Bytes > originalUtf8Bytes
    ) return false;
    return candidate.code === undefined || candidate.code === 'ATTACHMENT_CONTENT_TRUNCATED';
  } catch {
    return false;
  }
}

function toWikiTiddlerChip(value: unknown): WikiTiddlerChip | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  try {
    const candidate = value as Partial<WikiTiddlerChip>;
    if (
      typeof candidate.workspaceId !== 'string' ||
      typeof candidate.workspaceName !== 'string' ||
      typeof candidate.tiddlerTitle !== 'string'
    ) return undefined;
    const renderedContent = candidate.renderedContent;
    if (renderedContent !== undefined && typeof renderedContent !== 'string') return undefined;
    const contentProjection = candidate.contentProjection;
    if (contentProjection !== undefined && !isWikiTiddlerContentProjection(contentProjection)) return undefined;
    return Object.freeze({
      workspaceId: candidate.workspaceId,
      workspaceName: candidate.workspaceName,
      tiddlerTitle: candidate.tiddlerTitle,
      ...(renderedContent === undefined ? {} : { renderedContent }),
      ...(contentProjection === undefined ? {} : { contentProjection }),
    });
  } catch {
    return undefined;
  }
}

function getWikiTiddlers(message: { metadata?: Record<string, unknown> }): readonly WikiTiddlerChip[] {
  const raw = message.metadata?.wikiTiddlers;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(item => {
    const chip = toWikiTiddlerChip(item);
    return chip === undefined ? [] : [chip];
  });
}

// ── Styled components ────────────────────────────────────────────────────────

const Root = styled(Box, {
  shouldForwardProp: (property) => property !== '$isUser',
})<{ $isUser: boolean }>`
  display: flex;
  gap: 12px;
  max-width: ${(props) => (props.$isUser ? '80%' : '100%')};
  align-self: ${(props) => (props.$isUser ? 'flex-end' : 'stretch')};
  min-width: 0;
  &:focus {
    outline: 2px solid ${(props) => props.theme.palette.primary.main};
    outline-offset: 2px;
    border-radius: 8px;
  }

  [data-testid='message-toolbar'] {
    opacity: 0;
    pointer-events: none;
  }
  &:hover [data-testid='message-toolbar'],
  &:focus-within [data-testid='message-toolbar'] {
    opacity: 1;
    pointer-events: auto;
  }
  @media (hover: none) {
    [data-testid='message-toolbar'] {
      opacity: 1;
      pointer-events: auto;
    }
  }

  @container memeloop-chat (max-width: 480px) {
    gap: 6px;
    max-width: 100%;

    .MuiAvatar-root {
      width: 24px;
      height: 24px;
    }
  }
`;

const ExpiredRoot = styled(Box)`
  opacity: 0.5;
  transition: opacity 0.3s ease-in-out;
`;

const UserBubble = styled(Paper, {
  shouldForwardProp: property => property !== '$editing',
})<{ $editing?: boolean }>`
  background-color: ${(props) => props.$editing ? props.theme.palette.background.paper : props.theme.palette.primary.main};
  color: ${(props) => props.$editing ? props.theme.palette.text.primary : props.theme.palette.primary.contrastText};
  padding: 12px 16px;
  border-radius: 12px;
`;

const AgentContainer = styled(Box, {
  shouldForwardProp: (property) => property !== '$expired',
})<{ $expired?: boolean }>`
  flex: 1;
  min-width: 0;
  padding: 4px 0;
  opacity: ${(props) => (props.$expired ? 0.6 : 1)};
  transition: opacity 0.3s ease-in-out;
`;

export interface MemeLoopMessageLabels extends MessageContentLabels, Partial<ToolWorkLabels>, AttachmentActionLabels {
  workSteps?: (count: number) => string;
  toolSteps?: (count: number) => string;
  toolOutput?: string;
  toolInput?: string;
  editing?: Partial<MessageEditorLabels>;
  attachmentAlt: string;
  attachmentLoadFailed: string;
  noDetails: string;
  loadDetails: string;
  reloadDetails: string;
  /** Label for fetching the next bounded detail page when a cursor is present. */
  loadMoreDetails?: string;
  hideDetails: string;
  showDetails: string;
  detailTruncated: string;
  detailLoadFailed: string;
  exportFullMessage: string;
  reasoning: string;
  thinking: string;
  showReasoning: string;
  hideReasoning: string;
  loadMoreReasoning: string;
  reasoningLoadFailed: string;
}

export const defaultLabels: MemeLoopMessageLabels = {
  attachmentAlt: 'Attachment',
  attachmentLoadFailed: 'Attachment preview could not be loaded.',
  noDetails: 'No details available.',
  loadDetails: 'Load details',
  reloadDetails: 'Reload details',
  loadMoreDetails: 'Load more details',
  hideDetails: 'Hide details',
  showDetails: 'Show details',
  detailTruncated: 'Only a bounded detail fragment is shown. Export the conversation for complete content.',
  detailLoadFailed: 'Details could not be loaded.',
  exportFullMessage: 'Export full message',
  reasoning: 'Reasoning',
  thinking: 'Thinking…',
  showReasoning: 'Show reasoning',
  hideReasoning: 'Hide reasoning',
  loadMoreReasoning: 'Load more reasoning',
  reasoningLoadFailed: 'Reasoning could not be loaded.',
  error: 'Error',
  toolResult: 'Tool result',
  toolOutput: 'Result',
  toolInput: 'Command / arguments',
  toolCall: toolName => `Tool call: ${toolName}`,
  truncated: (count, capability) =>
    `Message shortened for display (${String(count)} characters).${
      capability === 'detail' ? ' View details for complete content.' : capability === 'export' ? ' Export for complete content.' : ''
    }`,
  askQuestion: {
    answerPlaceholder: 'Your answer…',
    submit: 'Submit',
    confirmSelection: 'Confirm selection',
    answered: 'Answered',
  },
};

function ReasoningPanel({
  message,
  isStreaming,
  loadMessageReasoning,
  onOperationError,
  onObserverError,
  labels,
}: {
  message: MemeLoopMessageProps['message'];
  isStreaming: boolean;
  loadMessageReasoning?: MemeLoopMessageProps['loadMessageReasoning'];
  onOperationError?: (error: unknown, operation: MemeLoopChatOperation) => void;
  onObserverError?: MemeLoopMessageProps['onObserverError'];
  labels: MemeLoopMessageLabels;
}) {
  const projection = messageReasoningProjection(message);
  const liveText = projection?.text ?? '';
  const totalBytes = projection?.totalBytes ?? 0;
  const [expanded, setExpanded] = React.useState(false);
  const [text, setText] = React.useState(liveText);
  const [loadedBytes, setLoadedBytes] = React.useState(() => new TextEncoder().encode(liveText).byteLength);
  const [loading, setLoading] = React.useState(false);
  const [loadError, setLoadError] = React.useState(false);
  const controllerReference = React.useRef<AbortController | undefined>(undefined);

  React.useEffect(() => {
    controllerReference.current?.abort();
    controllerReference.current = undefined;
    setExpanded(false);
    setText(liveText);
    setLoadedBytes(new TextEncoder().encode(liveText).byteLength);
    setLoading(false);
    setLoadError(false);
    return () => {
      controllerReference.current?.abort();
      controllerReference.current = undefined;
    };
    // Message identity owns async paging. Live deltas are merged separately.
  }, [message.messageId]);

  React.useEffect(() => {
    if (liveText.length === 0) return;
    const nextBytes = new TextEncoder().encode(liveText).byteLength;
    setText(previous => nextBytes >= loadedBytes ? liveText : previous);
    setLoadedBytes(previous => Math.max(previous, nextBytes));
  }, [liveText, loadedBytes]);

  if (totalBytes === 0) return null;
  const hasMore = loadedBytes < totalBytes;
  const loadMore = async () => {
    if (!loadMessageReasoning || loading || isStreaming || !hasMore) return;
    controllerReference.current?.abort();
    const controller = new AbortController();
    controllerReference.current = controller;
    setLoading(true);
    setLoadError(false);
    try {
      const page = validateMessageReasoningPage(
        await loadMessageReasoning(message, {
          offset: loadedBytes,
          maxBytes: MEMELOOP_REASONING_PAGE_MAX_BYTES,
          signal: controller.signal,
        }),
        { offset: loadedBytes, maxBytes: MEMELOOP_REASONING_PAGE_MAX_BYTES },
      );
      controller.signal.throwIfAborted();
      if (!page.found) throw new Error('message reasoning not found');
      const next = new TextDecoder('utf-8', { fatal: true }).decode(page.bytes);
      setText(previous => previous + next);
      setLoadedBytes(page.offset + page.bytes.byteLength);
    } catch (error) {
      if (!controller.signal.aborted) {
        setLoadError(true);
        notifyMemeLoopObserver(
          () => onOperationError?.(error, 'load-reasoning'),
          'message.onOperationError',
          'load-reasoning',
          onObserverError,
        );
      }
    } finally {
      if (controllerReference.current === controller) {
        controllerReference.current = undefined;
        setLoading(false);
      }
    }
  };

  return (
    <Paper variant='outlined' data-testid='message-reasoning' sx={{ mb: 1, overflow: 'hidden' }}>
      <Button
        fullWidth
        size='small'
        aria-expanded={expanded}
        aria-controls={`message-reasoning-${message.messageId}`}
        onClick={() => {
          setExpanded(previous => !previous);
        }}
        endIcon={<ExpandMoreIcon sx={{ transform: expanded ? 'rotate(180deg)' : undefined, transition: 'transform 150ms' }} />}
        sx={{ justifyContent: 'space-between', px: 1.5, textTransform: 'none' }}
      >
        {isStreaming ? labels.thinking : labels.reasoning}
        <Box
          component='span'
          sx={{ position: 'absolute', width: 1, height: 1, p: 0, m: -1, overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap', border: 0 }}
        >
          {expanded ? labels.hideReasoning : labels.showReasoning}
        </Box>
      </Button>
      <Collapse in={expanded}>
        <Box
          id={`message-reasoning-${message.messageId}`}
          data-testid='message-reasoning-text'
          sx={{ px: 1.5, pb: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 320, overflow: 'auto' }}
        >
          {text}
          {loadError && <Alert severity='error' sx={{ mt: 1 }}>{labels.reasoningLoadFailed}</Alert>}
          {hasMore && !isStreaming && loadMessageReasoning && (
            <Button size='small' onClick={() => void loadMore()} disabled={loading} sx={{ display: 'flex', mt: 1 }}>
              {loading && <CircularProgress size={14} sx={{ mr: 1 }} />}
              {labels.loadMoreReasoning}
            </Button>
          )}
        </Box>
      </Collapse>
    </Paper>
  );
}

// ── Main component ───────────────────────────────────────────────────────────

export const MemeLoopMessage: React.FC<MemeLoopMessageProps> = ({
  conversationId,
  participants,
  message,
  editing,
  editingDisabled,
  isStreaming = false,
  renderContent,
  renderTurnActions,
  onWikiTiddlerClick,
  loadMessageDetail,
  loadMessageReasoning,
  loadVisibleAttachments,
  openAttachment,
  attachmentRevision,
  onAttachmentHydrationError,
  onOperationError,
  onObserverError,
  detailDisplayActive,
  onActivateDetailDisplay,
  exportMessage,
  labels: labelOverrides,
  toolResultRenderers,
}) => {
  const exportAbortControllerReference = React.useRef<AbortController | undefined>(undefined);
  const [exporting, setExporting] = React.useState(false);
  React.useEffect(() => () => {
    exportAbortControllerReference.current?.abort(new Error('message export disposed'));
    exportAbortControllerReference.current = undefined;
  }, []);
  const labels = { ...defaultLabels, ...labelOverrides };
  const incomingConversation = isIncomingConversationMessage(message);
  const isUser = message.role === 'user' && !incomingConversation;
  const file = useMemo(() => getFileAttachment(message), [message]);
  const hydrationEnabled = !file && !!loadVisibleAttachments && messageNeedsVisibleAttachmentHydration(message);
  const { error: attachmentHydrationError, hydration, reportError: reportAttachmentHydrationError, retry, rootReference } = useVisibleAttachmentHydration(
    message,
    loadVisibleAttachments,
    attachmentRevision,
    hydrationEnabled,
    onAttachmentHydrationError,
    onObserverError,
  );
  const displayTruncationAction = resolveDisplayTruncationAction(message, {
    detail: loadMessageDetail !== undefined,
    export: exportMessage !== undefined,
  });

  // Expired detection — uses index 0 as a fallback since we don't have global
  // ordering here; hosts that care about duration should pass renderContent.
  // The expired styling is purely visual; hosts can override it entirely.
  const expired = useMemo(() => isMessageExpired(message, 0, 1), [message]);

  const wikiTiddlers = useMemo(() => getWikiTiddlers(message), [message]);
  const hasAttachments = !!(file || hydration?.attachments.length || hydration?.files?.length || wikiTiddlers.length > 0);
  const attachmentOnly = isAttachmentOnlyDelivery(message);

  const hasBody = hasVisibleMessageBody(message, isStreaming) || hasAttachments;
  const content = (
    <>
      {attachmentOnly && !hasAttachments && !attachmentHydrationError && <Box sx={{ color: 'text.secondary' }}>{labels.attachmentAlt}</Box>}
      {hasAttachments && (
        <>
          {file && <ImagePreview file={file} alt={labels.attachmentAlt} onError={onAttachmentHydrationError} onObserverError={onObserverError} />}
          {!file && <HydratedImagePreviews hydration={hydration} alt={labels.attachmentAlt} onError={reportAttachmentHydrationError} onObserverError={onObserverError} />}
          {hydration?.files && (
            <AttachmentFiles hydration={hydration} openAttachment={openAttachment} labels={labels} onOperationError={onOperationError} onObserverError={onObserverError}>
              {({ filename, size, action, pending, failure, open }) => (
                <Paper variant='outlined' data-testid='message-file-attachment' sx={{ mb: 1, p: 1, minWidth: 0 }}>
                  <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1 }}>
                    <Box component='bdi' sx={{ overflowWrap: 'anywhere', flex: '1 1 10em' }}>{filename}</Box>
                    <Box component='span' sx={{ color: 'text.secondary', typography: 'caption' }}>{size}</Box>
                    {open && (
                      <Button size='small' aria-label={`${action}: ${filename}`} disabled={pending} onClick={open}>
                        {action}
                      </Button>
                    )}
                  </Box>
                  {failure && <Alert severity='error'>{failure}</Alert>}
                </Paper>
              )}
            </AttachmentFiles>
          )}
          <WikiTiddlerChips tiddlers={wikiTiddlers} onTiddlerClick={onWikiTiddlerClick} />
        </>
      )}
      {attachmentHydrationError && (
        <Alert severity='warning' sx={{ mb: 1 }} action={<Button size='small' onClick={retry}>{labels.retryAttachment ?? 'Retry'}</Button>}>
          {labels.attachmentLoadFailed}
        </Alert>
      )}
      {!isUser && (
        <ReasoningPanel
          message={message}
          isStreaming={isStreaming}
          loadMessageReasoning={loadMessageReasoning}
          onOperationError={onOperationError}
          onObserverError={onObserverError}
          labels={labels}
        />
      )}
      <DetailReferencePanel
        message={message}
        loadMessageDetail={isToolMessage(message) && !getDisplayTruncation(message)?.contentTruncated ? undefined : loadMessageDetail}
        labels={labels}
        onOperationError={onOperationError}
        onObserverError={onObserverError}
        active={detailDisplayActive}
        onActivate={onActivateDetailDisplay}
        preview={!attachmentOnly && (
          isUser || hasBody ||
          (message.role !== 'assistant' && messageReasoningProjection(message) === undefined && !isToolMessage(message)) ||
          message.presentations?.some(presentation => !presentation.truncated) === true
        ) && (
          <Box data-testid={!isUser && isStreaming ? 'assistant-streaming-text' : undefined}>
            {renderContent
              ? renderContent(message, isUser, isStreaming)
              : <MessageContent message={message} labels={labels} toolResultRenderers={toolResultRenderers} />}
          </Box>
        )}
      />
      {displayTruncationAction === 'export' && exportMessage && (
        <Button
          size='small'
          variant='outlined'
          disabled={exporting}
          onClick={() => {
            exportAbortControllerReference.current?.abort(new Error('message export superseded'));
            const controller = new AbortController();
            exportAbortControllerReference.current = controller;
            setExporting(true);
            void exportMessage(message.messageId, { signal: controller.signal })
              .catch((error: unknown) => {
                if (!controller.signal.aborted) {
                  notifyMemeLoopObserver(
                    () => onOperationError?.(error, 'export-message'),
                    'message.onOperationError',
                    'export-message',
                    onObserverError,
                  );
                }
              })
              .finally(() => {
                if (exportAbortControllerReference.current === controller) {
                  exportAbortControllerReference.current = undefined;
                  setExporting(false);
                }
              });
          }}
          sx={{ mt: 1 }}
        >
          {labels.exportFullMessage}
        </Button>
      )}
    </>
  );

  const renderUserSurface = (body: React.ReactNode, isEditing = false) => <UserBubble elevation={1} $editing={isEditing} data-testid='user-message-surface'>{body}</UserBubble>;
  const editableContent = editing && isUser
    ? (
      <MessageEditor
        messageId={message.messageId}
        adapter={editing}
        disabled={editingDisabled}
        labels={labels.editing}
        onError={(error, operation) => onOperationError?.(error, operation)}
        renderSurface={renderUserSurface}
        actions={renderTurnActions?.(message)}
      >
        {content}
      </MessageEditor>
    )
    : (
      <>
        {renderUserSurface(content)}
        <MessageToolbar>{!incomingConversation && renderTurnActions?.(message)}</MessageToolbar>
      </>
    );

  const currentConversationId = conversationId ?? message.conversationId;
  const identities = hasBody && resolveMessageParticipants(message, participants).map(participant => (
    <ParticipantIdentity
      key={JSON.stringify([currentConversationId, message.messageId, participant.id])}
      conversationId={currentConversationId}
      message={message}
      participant={participant}
      participants={participants}
      onError={onOperationError}
      onObserverError={onObserverError}
    />
  ));

  if (isUser) {
    return (
      <Root
        ref={rootReference}
        $isUser
        tabIndex={-1}
        data-testid='message-bubble'
        data-memeloop-message-id={message.messageId}
        data-memeloop-turn-id={message.turnId}
        data-memeloop-turn-anchor='true'
      >
        <Box sx={{ minWidth: 0 }}>
          {expired ? <ExpiredRoot>{editableContent}</ExpiredRoot> : editableContent}
        </Box>
        {identities}
      </Root>
    );
  }

  if (isStreaming && !hasBody && !messageReasoningProjection(message) && !isToolMessage(message)) return null;

  return (
    <Root
      ref={rootReference}
      $isUser={false}
      tabIndex={-1}
      data-testid='message-bubble'
      data-memeloop-message-id={message.messageId}
      data-memeloop-turn-id={message.turnId}
    >
      {identities}
      <AgentContainer
        $expired={expired}
        data-testid={incomingConversation ? 'incoming-conversation-message' : message.role === 'assistant' ? 'assistant-message' : undefined}
      >
        {content}
        <MessageToolbar>{!incomingConversation && renderTurnActions?.(message)}</MessageToolbar>
      </AgentContainer>
    </Root>
  );
};
