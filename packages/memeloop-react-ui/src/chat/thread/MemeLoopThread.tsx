import { AuiIf, ThreadPrimitive, useAuiState } from '@assistant-ui/react';
import { Alert, Box, Chip, CircularProgress, styled, Typography } from '@mui/material';
import type { ConversationMessageListProjection, ConversationTimelineEntry } from 'memeloop';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { canScrollInside, captureHistoryAnchor, historyAnchorSelector } from './scrollPaging.js';

import { MemeLoopComposer } from '../composer/MemeLoopComposer.js';
import { boundedResidentMessages } from '../residentWindow.js';
import { useMemeLoopChatContext } from '../runtime/MemeLoopChatContext.js';
import type { MemeLoopThreadProps, WikiTiddlerClickData } from '../types.js';
import { ConversationTimelineRail } from './ConversationTimelineRail.js';
import { MemeLoopMessage } from './MemeLoopMessage.js';
import { useConversationContext } from './useConversationContext.js';
import { WorkDisclosureMessages } from './WorkDisclosure.js';

const Root = styled(Box)`
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  overflow: hidden;
`;

const ViewportShell = styled(Box)`
  position: relative;
  display: flex;
  flex: 1;
  min-height: 0;
  overflow: hidden;
`;

const MessagesList = styled(Box)`
  flex: 1;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  overflow: auto;
  overflow-anchor: none;
  min-width: 0;
  min-height: 0;
  & > * { flex-shrink: 0; min-width: 0; }
  justify-content: flex-start;
  background-color: ${(props) => props.theme.palette.background.default};
  padding-inline-start: 44px;

  /* Keep short conversations bottom-aligned without making the beginning of
   * an overflowing conversation unreachable above scrollTop=0. */
  &::before {
    content: '';
    margin-block-start: auto;
  }

  @container memeloop-chat (max-width: 480px) {
    padding: 8px;
    padding-inline-start: 26px;
    gap: 6px;
  }

  @container memeloop-chat (max-width: 319px) {
    padding-inline-start: 8px;
  }
`;

const ViewportFooter = styled(ThreadPrimitive.ViewportFooter)`
  border-top: 1px solid ${(props) => props.theme.palette.divider};
  background-color: ${(props) => props.theme.palette.background.paper};
`;

/**
 * Internal component that reads the current ChatMessage from assistant-ui context
 * and delegates to MemeLoopMessage with all slots.
 */
function ThreadMessage({
  renderMessageContent,
  renderTurnActions,
  toolResultRenderers,
  onWikiTiddlerClick,
  loadMessageDetail,
  loadMessageReasoning,
  loadVisibleAttachments,
  openAttachment,
  attachmentRevision,
  onAttachmentHydrationError,
  onOperationError,
  onObserverError,
  exportMessage,
  messageLabels,
  activeDetailMessageId,
  onActivateDetailMessage,
}: {
  renderMessageContent?: import('../types.js').MemeLoopThreadProps['renderMessageContent'];
  renderTurnActions?: (message: ConversationMessageListProjection) => React.ReactNode;
  toolResultRenderers?: import('../types.js').MemeLoopThreadProps['toolResultRenderers'];
  onWikiTiddlerClick?: (tiddler: WikiTiddlerClickData) => void;
  loadMessageDetail?: import('../types.js').MessageDetailLoader;
  loadMessageReasoning?: import('../messageReasoning.js').MemeLoopMessageReasoningLoader;
  loadVisibleAttachments?: import('../visibleAttachmentHydration.js').MemeLoopVisibleAttachmentLoader;
  openAttachment?: import('../visibleAttachmentHydration.js').MemeLoopAttachmentOpener;
  attachmentRevision?: string;
  onAttachmentHydrationError: (error: Error) => void;
  onOperationError: (error: unknown, operation: import('../types.js').MemeLoopChatOperation) => void;
  onObserverError?: import('../types.js').MemeLoopObserverErrorHandler;
  exportMessage?: (messageId: string, options: { signal: AbortSignal }) => Promise<void>;
  messageLabels?: import('../types.js').MemeLoopThreadProps['messageLabels'];
  activeDetailMessageId?: string;
  onActivateDetailMessage: (messageId: string) => void;
}) {
  const { adapter } = useMemeLoopChatContext();
  const message = useAuiState(
    (s) => s.message.metadata?.custom?.memeloop as ConversationMessageListProjection | undefined,
  );
  const isStreaming = useAuiState(
    (s) => s.message.status?.type === 'running',
  );
  if (!message) return null;
  return (
    <MemeLoopMessage
      message={message}
      conversationId={adapter.conversationId}
      participants={adapter.participants}
      editing={adapter.editing}
      editingDisabled={adapter.isRunning}
      isStreaming={isStreaming}
      renderContent={renderMessageContent}
      renderTurnActions={renderTurnActions}
      onWikiTiddlerClick={onWikiTiddlerClick}
      loadMessageDetail={loadMessageDetail}
      loadMessageReasoning={loadMessageReasoning}
      loadVisibleAttachments={loadVisibleAttachments}
      openAttachment={openAttachment}
      attachmentRevision={attachmentRevision}
      onAttachmentHydrationError={onAttachmentHydrationError}
      onOperationError={onOperationError}
      onObserverError={onObserverError}
      toolResultRenderers={toolResultRenderers}
      detailDisplayActive={activeDetailMessageId === message.messageId}
      onActivateDetailDisplay={onActivateDetailMessage}
      exportMessage={exportMessage}
      labels={messageLabels}
    />
  );
}

export const MemeLoopThread: React.FC<MemeLoopThreadProps> = ({
  header,
  footer,
  empty,
  composerComponent: ComposerComponent = MemeLoopComposer,
  renderMessageContent,
  renderTurnActions,
  toolResultRenderers,
  onWikiTiddlerClick,
  loadMessageDetail,
  loadMessageReasoning,
  loadVisibleAttachments,
  openAttachment,
  attachmentRevision,
  showTimeline = true,
  timelineLabels,
  formatTimelineTimestamp,
  messageLabels,
  renderOperationError,
  operationErrorOverride,
  onClearOperationErrorOverride,
  operationErrorMessage = 'The operation could not be completed.',
}) => {
  const { adapter, isSubmitting, clearOperationError, operationError, reportOperationError } = useMemeLoopChatContext();
  const displayedOperationError = operationErrorOverride ?? operationError;
  const viewportReference = useRef<HTMLDivElement>(null);
  const prependInFlight = useRef(false);
  const appendInFlight = useRef(false);
  const prependAbortControllerReference = useRef<AbortController | undefined>(undefined);
  const appendAbortControllerReference = useRef<AbortController | undefined>(undefined);
  const timelineBeforeInFlight = useRef(false);
  const timelineAfterInFlight = useRef(false);
  const timelineBeforeAbortControllerReference = useRef<AbortController | undefined>(undefined);
  const timelineAfterAbortControllerReference = useRef<AbortController | undefined>(undefined);
  const timelineAroundAbortControllerReference = useRef<AbortController | undefined>(undefined);
  const messageAroundAbortControllerReference = useRef<AbortController | undefined>(undefined);
  const scrollFrameReference = useRef<number | undefined>(undefined);
  const focusFrameReference = useRef<number | undefined>(undefined);
  const nestedFocusFrameReference = useRef<number | undefined>(undefined);
  const jumpGenerationReference = useRef(0);
  const pendingCompactionFocusReference = useRef(false);
  const anchorPositionsReference = useRef<readonly { messageId: string; entryIndex: number; offsetTop: number }[]>([]);
  const activeMessageIdReference = useRef<string | undefined>(undefined);
  const [activeTimelineMessageId, setActiveTimelineMessageId] = useState<string | undefined>(undefined);
  const [visibleTimelineEntryRange, setVisibleTimelineEntryRange] = useState<Readonly<{ start: number; end: number }> | undefined>(undefined);
  const [activeDetailMessageId, setActiveDetailMessageId] = useState<string | undefined>(undefined);
  const conversationId = adapter.conversationId;
  const reportAttachmentHydrationError = useCallback((error: Error) => {
    reportOperationError(error, 'load-visible-attachments');
  }, [reportOperationError]);

  const focusResidentMessage = useCallback((messageId: string, generation: number) => {
    if (focusFrameReference.current !== undefined) cancelAnimationFrame(focusFrameReference.current);
    if (nestedFocusFrameReference.current !== undefined) cancelAnimationFrame(nestedFocusFrameReference.current);
    focusFrameReference.current = requestAnimationFrame(() => {
      focusFrameReference.current = undefined;
      const attemptFocus = (attempt: number) => {
        nestedFocusFrameReference.current = requestAnimationFrame(() => {
          nestedFocusFrameReference.current = undefined;
          if (jumpGenerationReference.current !== generation) return;
          const viewport = viewportReference.current;
          const target = [...(viewport?.querySelectorAll<HTMLElement>('[data-memeloop-message-id]') ?? [])]
            .find(node => node.dataset.memeloopMessageId === messageId);
          if (!viewport || !target) {
            if (attempt < 7) attemptFocus(attempt + 1);
            return;
          }
          for (let parent = target.parentElement; parent && parent !== viewport; parent = parent.parentElement) {
            if (parent instanceof HTMLDetailsElement) parent.open = true;
          }
          if (target instanceof HTMLDetailsElement) target.open = true;
          target.querySelectorAll('details').forEach(detail => {
            detail.open = true;
          });
          const viewportRectangle = viewport.getBoundingClientRect();
          const targetRectangle = target.getBoundingClientRect();
          viewport.scrollTo({
            top: Math.max(0, viewport.scrollTop + targetRectangle.top - viewportRectangle.top - 8),
            behavior: 'instant',
          });
          target.focus({ preventScroll: true });
          activeMessageIdReference.current = messageId;
          setActiveTimelineMessageId(messageId);
        });
      };
      attemptFocus(0);
    });
  }, []);

  const rebuildAnchorPositionCache = useCallback(() => {
    const viewport = viewportReference.current;
    if (!viewport || !adapter.timeline?.items.length) {
      anchorPositionsReference.current = [];
      return;
    }
    const messageEntryIndexes = new Map(
      adapter.timeline.items
        .filter(entry => entry.kind === 'message')
        .map(entry => [entry.messageId, entry.entryIndex] as const),
    );
    anchorPositionsReference.current = [...viewport.querySelectorAll<HTMLElement>('[data-memeloop-message-id]')]
      .flatMap(node => {
        const messageId = node.dataset.memeloopMessageId;
        const entryIndex = messageId === undefined ? undefined : messageEntryIndexes.get(messageId);
        let anchor: HTMLElement = node;
        for (let parent = node.parentElement; parent && parent !== viewport; parent = parent.parentElement) {
          if (parent instanceof HTMLDetailsElement && !parent.open) anchor = parent;
        }
        return messageId && entryIndex !== undefined
          ? [{ messageId, entryIndex, offsetTop: anchor === node ? node.offsetTop : anchor.offsetTop }]
          : [];
      })
      .sort((left, right) => left.offsetTop - right.offsetTop);
  }, [adapter.timeline]);

  const updateActiveAnchor = useCallback(() => {
    const viewport = viewportReference.current;
    if (!viewport || !adapter.timeline?.items.length) return;
    const messageEntries = adapter.timeline.items.filter(entry => entry.kind === 'message');
    const messageIds = new Set(messageEntries.map(entry => entry.messageId));
    const positions = anchorPositionsReference.current;
    const targetOffset = Math.ceil(viewport.scrollTop) + 8;
    const viewportEnd = viewport.scrollTop + Math.max(1, viewport.clientHeight);
    const focusedMessageId = viewport.ownerDocument.activeElement?.getAttribute('data-memeloop-message-id');
    const focused = positions.find(position => position.messageId === focusedMessageId && position.offsetTop >= viewport.scrollTop - 1 && position.offsetTop < viewportEnd);
    let activePositionIndex = -1;
    let low = 0;
    let high = positions.length - 1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const candidate = positions[middle];
      if (candidate.offsetTop <= targetOffset) {
        activePositionIndex = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    const active = focused?.messageId ?? positions[activePositionIndex]?.messageId;
    const windowAnchor = adapter.windowAnchorMessageId && messageIds.has(adapter.windowAnchorMessageId)
      ? adapter.windowAnchorMessageId
      : undefined;
    const resolvedMessageId = active ??
      windowAnchor ??
      (!adapter.hasMoreAfter ? messageEntries.at(-1)?.messageId : undefined) ??
      (!adapter.hasMoreBefore ? messageEntries[0]?.messageId : undefined) ??
      activeMessageIdReference.current ??
      messageEntries.at(-1)?.messageId;
    activeMessageIdReference.current = resolvedMessageId;
    const resolvedEntry = messageEntries.find(entry => entry.messageId === resolvedMessageId);
    if (resolvedEntry) setActiveTimelineMessageId(resolvedEntry.messageId);

    let lastVisiblePositionIndex = -1;
    low = 0;
    high = positions.length - 1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      if (positions[middle].offsetTop < viewportEnd) {
        lastVisiblePositionIndex = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    const firstVisiblePositionIndex = activePositionIndex >= 0
      ? activePositionIndex
      : lastVisiblePositionIndex >= 0
      ? 0
      : -1;
    const firstVisible = positions[firstVisiblePositionIndex];
    const lastVisible = positions[lastVisiblePositionIndex];
    const nextVisibleRange = firstVisible && lastVisible && lastVisiblePositionIndex >= firstVisiblePositionIndex
      ? {
        start: Math.min(firstVisible.entryIndex, lastVisible.entryIndex),
        end: Math.max(firstVisible.entryIndex, lastVisible.entryIndex),
      }
      : resolvedEntry
      ? { start: resolvedEntry.entryIndex, end: resolvedEntry.entryIndex }
      : undefined;
    setVisibleTimelineEntryRange(previous =>
      previous?.start === nextVisibleRange?.start && previous?.end === nextVisibleRange?.end
        ? previous
        : nextVisibleRange
    );
  }, [adapter.hasMoreAfter, adapter.hasMoreBefore, adapter.timeline, adapter.windowAnchorMessageId]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      rebuildAnchorPositionCache();
      updateActiveAnchor();
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [adapter.messages, rebuildAnchorPositionCache, updateActiveAnchor]);

  useEffect(() => {
    const viewport = viewportReference.current;
    if (!viewport) return;
    let frame: number | undefined;
    const updateLayout = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        rebuildAnchorPositionCache();
        updateActiveAnchor();
      });
    };
    // Native toggle does not bubble; capture nested command/group/work changes.
    viewport.addEventListener('toggle', updateLayout, true);
    return () => {
      viewport.removeEventListener('toggle', updateLayout, true);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [rebuildAnchorPositionCache, updateActiveAnchor]);

  useEffect(() => {
    const viewport = viewportReference.current;
    if (!viewport || typeof ResizeObserver !== 'function') return;
    let frame: number | undefined;
    const observer = new ResizeObserver(() => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = undefined;
        rebuildAnchorPositionCache();
        updateActiveAnchor();
      });
    });
    observer.observe(viewport);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [rebuildAnchorPositionCache, updateActiveAnchor]);

  useEffect(() => {
    if (!pendingCompactionFocusReference.current || !adapter.windowAnchorMessageId) return;
    pendingCompactionFocusReference.current = false;
    activeMessageIdReference.current = adapter.windowAnchorMessageId;
    setActiveTimelineMessageId(adapter.windowAnchorMessageId);
    focusResidentMessage(adapter.windowAnchorMessageId, jumpGenerationReference.current);
  }, [adapter.messages, adapter.windowAnchorMessageId, focusResidentMessage]);

  useEffect(() => {
    jumpGenerationReference.current += 1;
    if (focusFrameReference.current !== undefined) cancelAnimationFrame(focusFrameReference.current);
    if (nestedFocusFrameReference.current !== undefined) cancelAnimationFrame(nestedFocusFrameReference.current);
    timelineAroundAbortControllerReference.current?.abort();
    messageAroundAbortControllerReference.current?.abort();
    prependAbortControllerReference.current?.abort();
    appendAbortControllerReference.current?.abort();
    timelineBeforeAbortControllerReference.current?.abort();
    timelineAfterAbortControllerReference.current?.abort();
    prependInFlight.current = false;
    appendInFlight.current = false;
    pagingScrollTop.current = undefined;
    timelineBeforeInFlight.current = false;
    timelineAfterInFlight.current = false;
    anchorPositionsReference.current = [];
    pendingCompactionFocusReference.current = false;
    activeMessageIdReference.current = undefined;
    setActiveTimelineMessageId(undefined);
    setVisibleTimelineEntryRange(undefined);
    setActiveDetailMessageId(undefined);
  }, [conversationId]);

  useEffect(() => {
    const request = adapter.messageFocusRequest;
    if (!request) return;
    jumpGenerationReference.current += 1;
    focusResidentMessage(request.messageId, jumpGenerationReference.current);
  }, [adapter.messageFocusRequest, focusResidentMessage]);

  useEffect(() => () => {
    jumpGenerationReference.current += 1;
    if (scrollFrameReference.current !== undefined) cancelAnimationFrame(scrollFrameReference.current);
    if (focusFrameReference.current !== undefined) cancelAnimationFrame(focusFrameReference.current);
    if (nestedFocusFrameReference.current !== undefined) cancelAnimationFrame(nestedFocusFrameReference.current);
    timelineAroundAbortControllerReference.current?.abort();
    messageAroundAbortControllerReference.current?.abort();
    prependAbortControllerReference.current?.abort();
    appendAbortControllerReference.current?.abort();
    timelineBeforeAbortControllerReference.current?.abort();
    timelineAfterAbortControllerReference.current?.abort();
  }, []);

  const pagingScrollTop = useRef<number | undefined>(undefined);
  const renderedMessages = useAuiState(state => state.thread.messages);
  const contextMessages = useConversationContext(adapter, viewportReference, renderedMessages, top => {
    pagingScrollTop.current = top;
  }, error => {
    reportOperationError(error, 'load-around');
  });

  const historyCaptureReference = useRef<
    {
      anchor: ReturnType<typeof captureHistoryAnchor>;
      previousHeight: number;
      previousTop: number;
      direction: 'before' | 'after';
      renderedMessages: typeof renderedMessages;
    } | undefined
  >(undefined);
  const [historyRestore, setHistoryRestore] = useState<{
    anchor: ReturnType<typeof captureHistoryAnchor>;
    previousHeight: number;
    previousTop: number;
    direction: 'before' | 'after';
    controller: AbortController;
    resolve: () => void;
  }>();

  useLayoutEffect(() => {
    if (!historyRestore) return;
    const { anchor, previousHeight, previousTop, direction, controller, resolve } = historyRestore;
    const current = viewportReference.current;
    if (!current || controller.signal.aborted) {
      resolve();
      setHistoryRestore(undefined);
      return;
    }
    // The external-store runtime commits after the adapter. A requestAnimationFrame
    // after load() can still see the old message DOM, even though the host finished.
    const expected = adapter.loadMoreBefore && adapter.loadMoreAfter ? adapter.messages : boundedResidentMessages(
      adapter.messages,
      adapter.residentMessageLimit,
      adapter.windowAnchorMessageId,
      adapter.residentContentByteLimit,
      adapter.residentRenderRowLimit,
    );
    if (expected.length !== renderedMessages.length || expected.some((message, index) => message.messageId !== renderedMessages[index].id)) return;
    historyCaptureReference.current = undefined;
    const preservedNode = anchor
      ? [...current.querySelectorAll<HTMLElement>(historyAnchorSelector)]
        .find(node => (node.dataset.memeloopHistoryAnchor ?? node.dataset.memeloopMessageId) === anchor.key)
      : undefined;
    current.scrollTop = preservedNode && anchor
      ? current.scrollTop + preservedNode.getBoundingClientRect().top - current.getBoundingClientRect().top - anchor.pixelOffset
      : previousTop + (direction === 'before' ? current.scrollHeight - previousHeight : 0);
    pagingScrollTop.current = current.scrollTop;
    rebuildAnchorPositionCache();
    updateActiveAnchor();
    setHistoryRestore(undefined);
    resolve();
  }, [adapter, historyRestore, rebuildAnchorPositionCache, renderedMessages, updateActiveAnchor]);

  const loadHistory = useCallback(async (direction: 'before' | 'after') => {
    const viewport = viewportReference.current;
    const hasMore = direction === 'before' ? adapter.hasMoreBefore : adapter.hasMoreAfter;
    if (!viewport || prependInFlight.current || appendInFlight.current || !hasMore || contextMessages.isFilling()) return;
    const visibleAnchor = viewport ? captureHistoryAnchor(viewport, direction, contextMessages.before.length + contextMessages.after.length > 0) : undefined;
    const contextual = [...contextMessages.before, ...contextMessages.after].find(message => message.messageId === visibleAnchor?.key);
    const marker = contextual ? adapter.timeline?.items.find(entry => entry.kind === 'message' && entry.messageId === visibleAnchor?.key) : undefined;
    const load = contextual && adapter.loadAround && adapter.timeline
      ? (signal: AbortSignal) => adapter.loadAround!(contextual.messageId, contextual.turnId, marker?.cursor, adapter.timeline!.revision, signal)
      : direction === 'before'
      ? adapter.loadMoreBefore
      : adapter.loadMoreAfter;
    if (!load) return;
    prependInFlight.current = true;
    const controller = new AbortController();
    prependAbortControllerReference.current = controller;
    const capture = {
      anchor: captureHistoryAnchor(viewport, direction, contextMessages.before.length + contextMessages.after.length > 0),
      previousHeight: viewport.scrollHeight,
      previousTop: viewport.scrollTop,
      direction,
      renderedMessages,
    };
    historyCaptureReference.current = capture;
    try {
      clearOperationError();
      await load(controller.signal);
      controller.signal.throwIfAborted();
      await new Promise<void>(resolve => {
        const finish = () => {
          controller.signal.removeEventListener('abort', finish);
          resolve();
        };
        controller.signal.addEventListener('abort', finish, { once: true });
        setHistoryRestore({ ...capture, controller, resolve: finish });
      });
    } catch (error) {
      if (!controller.signal.aborted) reportOperationError(error, direction === 'before' ? 'load-more-before' : 'load-more-after');
    } finally {
      if (historyCaptureReference.current === capture) historyCaptureReference.current = undefined;
      if (prependAbortControllerReference.current === controller) {
        prependAbortControllerReference.current = undefined;
        prependInFlight.current = false;
      }
    }
  }, [adapter, clearOperationError, contextMessages, renderedMessages, reportOperationError]);

  const handleScroll = useCallback(() => {
    const capture = historyCaptureReference.current;
    const current = viewportReference.current;
    if (capture && current && capture.renderedMessages === renderedMessages) {
      // Wheel starts loading before the browser performs its native scroll.
      // Keep the user's latest position while the same page is still rendered.
      capture.anchor = captureHistoryAnchor(current, capture.direction, contextMessages.before.length + contextMessages.after.length > 0);
      capture.previousTop = current.scrollTop;
      capture.previousHeight = current.scrollHeight;
    }
    if (scrollFrameReference.current !== undefined) return;
    scrollFrameReference.current = requestAnimationFrame(() => {
      scrollFrameReference.current = undefined;
      const viewport = viewportReference.current;
      if (!viewport) return;
      updateActiveAnchor();
      const previous = pagingScrollTop.current;
      pagingScrollTop.current = viewport.scrollTop;
      if (previous !== undefined && previous === viewport.scrollTop) return;
      if ((previous === undefined || viewport.scrollTop < previous) && viewport.scrollTop < 160) void loadHistory('before');
      else if (viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 160) void loadHistory('after');
    });
  }, [contextMessages, loadHistory, renderedMessages, updateActiveAnchor]);

  const jumpToAnchor = useCallback(async (entry: ConversationTimelineEntry) => {
    const generation = jumpGenerationReference.current + 1;
    jumpGenerationReference.current = generation;
    messageAroundAbortControllerReference.current?.abort();
    const controller = new AbortController();
    messageAroundAbortControllerReference.current = controller;
    if (entry.kind === 'message') setActiveTimelineMessageId(entry.messageId);
    if (entry.kind === 'compaction') {
      if (!adapter.loadAroundTimelineEntry) return;
      pendingCompactionFocusReference.current = true;
      messageAroundAbortControllerReference.current?.abort();
      const timelineController = new AbortController();
      messageAroundAbortControllerReference.current = timelineController;
      try {
        clearOperationError();
        await adapter.loadAroundTimelineEntry(entry.entryId, entry.cursor, adapter.timeline!.revision, timelineController.signal);
      } catch (error) {
        pendingCompactionFocusReference.current = false;
        if (!timelineController.signal.aborted) reportOperationError(error, 'load-around-timeline-entry');
      } finally {
        if (messageAroundAbortControllerReference.current === timelineController) messageAroundAbortControllerReference.current = undefined;
      }
      return;
    }
    activeMessageIdReference.current = entry.messageId;
    const resident = [...(viewportReference.current?.querySelectorAll<HTMLElement>('[data-memeloop-message-id]') ?? [])]
      .some(node => node.dataset.memeloopMessageId === entry.messageId);
    if (adapter.loadAround && !resident) {
      try {
        clearOperationError();
        await adapter.loadAround(entry.messageId, entry.turnId, entry.cursor, adapter.timeline!.revision, controller.signal);
      } catch (error) {
        if (!controller.signal.aborted) reportOperationError(error, 'load-around');
        return;
      } finally {
        if (messageAroundAbortControllerReference.current === controller) messageAroundAbortControllerReference.current = undefined;
      }
    }
    if (jumpGenerationReference.current !== generation) return;
    focusResidentMessage(entry.messageId, generation);
  }, [adapter, clearOperationError, focusResidentMessage, reportOperationError]);

  const jumpToLatest = useCallback(async () => {
    if (!adapter.jumpToLatest) return;
    prependAbortControllerReference.current?.abort();
    const controller = new AbortController();
    prependAbortControllerReference.current = controller;
    prependInFlight.current = true;
    try {
      clearOperationError();
      await adapter.jumpToLatest(controller.signal);
      controller.signal.throwIfAborted();
      requestAnimationFrame(() => {
        const viewport = viewportReference.current;
        if (viewport && !controller.signal.aborted) {
          viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'auto' });
          pagingScrollTop.current = viewport.scrollTop;
        }
      });
    } catch (error) {
      if (!controller.signal.aborted) reportOperationError(error, 'jump-to-latest');
    } finally {
      if (prependAbortControllerReference.current === controller) {
        prependInFlight.current = false;
      }
    }
  }, [adapter, clearOperationError, reportOperationError]);

  const exportFullMessage = useCallback(async (messageId: string, options: { signal: AbortSignal }) => {
    if (!adapter.exportMessage) return;
    try {
      clearOperationError();
      await adapter.exportMessage(messageId, options);
    } catch (error) {
      if (!options.signal.aborted) reportOperationError(error, 'export-message');
    }
  }, [adapter, clearOperationError, reportOperationError]);

  const loadTimelineEarlier = useCallback(async (cursor: string, expectedRevision: string, externalSignal?: AbortSignal) => {
    if (timelineBeforeInFlight.current || !adapter.timeline?.hasMoreBefore || !adapter.loadTimelineBefore) return;
    timelineBeforeInFlight.current = true;
    const controller = new AbortController();
    const abortFromExternal = () => {
      controller.abort(externalSignal?.reason);
    };
    externalSignal?.addEventListener('abort', abortFromExternal, { once: true });
    if (externalSignal?.aborted) abortFromExternal();
    timelineBeforeAbortControllerReference.current = controller;
    try {
      clearOperationError();
      await adapter.loadTimelineBefore(cursor, expectedRevision, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) reportOperationError(error, 'load-timeline-before');
    } finally {
      if (timelineBeforeAbortControllerReference.current === controller) {
        timelineBeforeAbortControllerReference.current = undefined;
        timelineBeforeInFlight.current = false;
      }
      externalSignal?.removeEventListener('abort', abortFromExternal);
    }
  }, [adapter, clearOperationError, reportOperationError]);

  const loadTimelineLater = useCallback(async (cursor: string, expectedRevision: string, externalSignal?: AbortSignal) => {
    if (timelineAfterInFlight.current || !adapter.timeline?.hasMoreAfter || !adapter.loadTimelineAfter) return;
    timelineAfterInFlight.current = true;
    const controller = new AbortController();
    const abortFromExternal = () => {
      controller.abort(externalSignal?.reason);
    };
    externalSignal?.addEventListener('abort', abortFromExternal, { once: true });
    if (externalSignal?.aborted) abortFromExternal();
    timelineAfterAbortControllerReference.current = controller;
    try {
      clearOperationError();
      await adapter.loadTimelineAfter(cursor, expectedRevision, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) reportOperationError(error, 'load-timeline-after');
    } finally {
      if (timelineAfterAbortControllerReference.current === controller) {
        timelineAfterAbortControllerReference.current = undefined;
        timelineAfterInFlight.current = false;
      }
      externalSignal?.removeEventListener('abort', abortFromExternal);
    }
  }, [adapter, clearOperationError, reportOperationError]);

  const loadTimelineAround = useCallback(async (entryIndex: number, expectedRevision = adapter.timeline?.revision, externalSignal?: AbortSignal) => {
    if (!adapter.loadTimelineAround || !expectedRevision) return;
    timelineAroundAbortControllerReference.current?.abort();
    const controller = new AbortController();
    const abortFromExternal = () => {
      controller.abort(externalSignal?.reason);
    };
    externalSignal?.addEventListener('abort', abortFromExternal, { once: true });
    if (externalSignal?.aborted) abortFromExternal();
    timelineAroundAbortControllerReference.current = controller;
    try {
      clearOperationError();
      await adapter.loadTimelineAround(entryIndex, expectedRevision, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) reportOperationError(error, 'load-timeline-around');
    } finally {
      if (timelineAroundAbortControllerReference.current === controller) timelineAroundAbortControllerReference.current = undefined;
      externalSignal?.removeEventListener('abort', abortFromExternal);
    }
  }, [adapter, clearOperationError, reportOperationError]);

  const renderContextMessage = (message: ConversationMessageListProjection) => (
    <MemeLoopMessage
      key={message.messageId}
      message={message}
      conversationId={adapter.conversationId}
      participants={adapter.participants}
      renderContent={renderMessageContent}
      renderTurnActions={renderTurnActions}
      onWikiTiddlerClick={onWikiTiddlerClick}
      loadMessageDetail={loadMessageDetail ?? adapter.loadMessageDetail}
      loadMessageReasoning={loadMessageReasoning ?? adapter.loadMessageReasoning}
      loadVisibleAttachments={loadVisibleAttachments ?? adapter.loadVisibleAttachments}
      openAttachment={openAttachment ?? adapter.openAttachment}
      attachmentRevision={attachmentRevision ?? adapter.timeline?.revision}
      onAttachmentHydrationError={reportAttachmentHydrationError}
      onOperationError={reportOperationError}
      onObserverError={adapter.onObserverError}
      toolResultRenderers={toolResultRenderers}
      detailDisplayActive={activeDetailMessageId === message.messageId}
      onActivateDetailDisplay={setActiveDetailMessageId}
      exportMessage={adapter.exportMessage ? exportFullMessage : undefined}
      labels={messageLabels}
    />
  );

  return (
    <ThreadPrimitive.Root>
      <Root>
        {header}
        {displayedOperationError && (
          <Alert severity='error' onClose={operationErrorOverride ? onClearOperationErrorOverride : clearOperationError} data-testid='chat-operation-error'>
            {renderOperationError ? renderOperationError(displayedOperationError) : operationErrorMessage}
          </Alert>
        )}
        <ViewportShell>
          <ThreadPrimitive.Viewport
            autoScroll={adapter.isAtLiveTail !== false && (adapter.pendingNewMessageCount ?? 0) === 0}
            scrollToBottomOnInitialize={adapter.isAtLiveTail !== false}
            scrollToBottomOnThreadSwitch={adapter.isAtLiveTail !== false}
            scrollToBottomOnRunStart={adapter.isAtLiveTail !== false}
            asChild
          >
            <MessagesList
              ref={viewportReference}
              id='messages-container'
              data-testid='conversation-viewport'
              onScroll={handleScroll}
              tabIndex={0}
              onKeyDown={event => {
                if (event.target !== event.currentTarget) return;
                const viewport = event.currentTarget;
                if (event.key === 'End' && (event.ctrlKey || event.metaKey) && adapter.jumpToLatest) {
                  event.preventDefault();
                  void jumpToLatest();
                  return;
                }
                if (['ArrowUp', 'PageUp'].includes(event.key) && viewport.scrollTop < 160) void loadHistory('before');
                else if (['ArrowDown', 'PageDown'].includes(event.key) && viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 160) void loadHistory('after');
              }}
              onWheel={event => {
                if (canScrollInside(event.target, event.currentTarget, event.deltaY)) return;
                // Collapsed history can fit the viewport and produce no scroll event.
                if (event.deltaY < 0 && event.currentTarget.scrollTop < 160) void loadHistory('before');
                else if (event.deltaY > 0 && event.currentTarget.scrollHeight - event.currentTarget.scrollTop - event.currentTarget.clientHeight < 160) void loadHistory('after');
              }}
            >
              {empty && <AuiIf condition={(s) => s.thread.isEmpty}>{empty}</AuiIf>}
              {contextMessages.before.map(renderContextMessage)}
              <WorkDisclosureMessages
                labels={messageLabels}
                loadMessageDetail={loadMessageDetail}
                toolResultRenderers={toolResultRenderers}
                activeDetailMessageId={activeDetailMessageId}
                onActivateDetailDisplay={setActiveDetailMessageId}
                onOperationError={reportOperationError}
                onObserverError={adapter.onObserverError}
              >
                <ThreadMessage
                  renderMessageContent={renderMessageContent}
                  renderTurnActions={renderTurnActions}
                  toolResultRenderers={toolResultRenderers}
                  onWikiTiddlerClick={onWikiTiddlerClick}
                  loadMessageDetail={loadMessageDetail}
                  loadMessageReasoning={loadMessageReasoning ?? adapter.loadMessageReasoning}
                  loadVisibleAttachments={loadVisibleAttachments ?? adapter.loadVisibleAttachments}
                  openAttachment={openAttachment ?? adapter.openAttachment}
                  attachmentRevision={attachmentRevision ?? adapter.timeline?.revision}
                  onAttachmentHydrationError={reportAttachmentHydrationError}
                  onOperationError={reportOperationError}
                  onObserverError={adapter.onObserverError}
                  activeDetailMessageId={activeDetailMessageId}
                  onActivateDetailMessage={setActiveDetailMessageId}
                  exportMessage={adapter.exportMessage ? exportFullMessage : undefined}
                  messageLabels={messageLabels}
                />
              </WorkDisclosureMessages>
              {contextMessages.after.map(renderContextMessage)}
              {(isSubmitting || adapter.isRunning) && adapter.isAtLiveTail !== false && (
                <Box data-testid='assistant-run-status' role='status' aria-live='polite' sx={{ alignSelf: 'flex-start', p: 1.5, display: 'flex', gap: 1, alignItems: 'center' }}>
                  <CircularProgress size={16} />
                  <Typography variant='body2'>{adapter.runningStatus ?? 'Working…'}</Typography>
                </Box>
              )}
            </MessagesList>
          </ThreadPrimitive.Viewport>
          {(adapter.pendingNewMessageCount ?? 0) > 0 && adapter.jumpToLatest && (
            <Chip
              color='primary'
              size='small'
              title={timelineLabels?.backToLatest}
              label={timelineLabels?.newMessages?.(adapter.pendingNewMessageCount!) ?? `${adapter.pendingNewMessageCount} new messages`}
              data-testid='pending-new-messages'
              onClick={() => {
                void jumpToLatest();
              }}
              sx={{
                position: 'absolute',
                minHeight: 44,
                insetBlockEnd: 8,
                insetInlineStart: '50%',
                transform: 'translateX(-50%)',
                zIndex: 5,
                '@media (forced-colors: active)': { border: '1px solid ButtonText' },
              }}
            />
          )}
          {showTimeline && adapter.timeline && adapter.timeline.items.length > 0 && (
            <ConversationTimelineRail
              conversationId={conversationId}
              timeline={adapter.timeline}
              branches={adapter.editing?.branches}
              activeMessageId={activeTimelineMessageId}
              visibleEntryRange={visibleTimelineEntryRange}
              loading={adapter.isLoadingTimelineBefore || adapter.isLoadingTimelineAfter}
              loadingBefore={adapter.isLoadingTimelineBefore}
              loadingAfter={adapter.isLoadingTimelineAfter}
              labels={timelineLabels}
              formatTimestamp={formatTimelineTimestamp}
              onJump={anchor => void jumpToAnchor(anchor)}
              onLoadEarlier={adapter.loadTimelineBefore ? loadTimelineEarlier : undefined}
              onLoadLater={adapter.loadTimelineAfter ? loadTimelineLater : undefined}
              onLoadAround={adapter.loadTimelineAround ? loadTimelineAround : undefined}
              onOperationError={reportOperationError}
              onObserverError={adapter.onObserverError}
            />
          )}
        </ViewportShell>
        <ViewportFooter>
          {footer}
          <ComposerComponent />
        </ViewportFooter>
      </Root>
    </ThreadPrimitive.Root>
  );
};
