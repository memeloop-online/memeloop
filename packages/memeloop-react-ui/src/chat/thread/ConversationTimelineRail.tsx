import { Box, CircularProgress, Popover, Tooltip, Typography, useTheme } from '@mui/material';
import type { ConversationBranchState, ConversationTimelineEntry, ConversationTimelinePageSuccess } from 'memeloop';
import React, { useEffect, useMemo, useRef, useState } from 'react';

import type { ConversationTimelineLabels, MemeLoopChatOperation } from '../coreTypes.js';
import { notifyMemeLoopObserver } from '../observerErrors.js';
import type { MemeLoopObserverErrorHandler } from '../observerErrors.js';
import { boundedTimelinePageItems, TIMELINE_MARKER_HEIGHT, timelineEntryOffset, timelineMarkerOffsets, timelineScrollHeight } from '../timelineSampling.js';
import { timelineEntryLabel as entryLabel, timelineTurnMarkers, timelineTurnPreview } from '../timelineTurns.js';

export { boundedTimelinePageItems, MAX_RESIDENT_TIMELINE_ENTRIES, timelineEntryOffset, timelineMarkerOffsets, timelineScrollHeight } from '../timelineSampling.js';

const defaultLabels: ConversationTimelineLabels = {
  navigation: 'Conversation timeline',
  turn: (index, total) => `Turn ${index} of ${total}`,
  message: (index, total, role) => `${role} message ${index} of ${total}`,
  compacted: count => `${count} earlier messages compacted`,
  seek: 'Seek conversation timeline',
  close: 'Close',
  newMessages: count => `${count} new message${count === 1 ? '' : 's'}`,
};

export const TIMELINE_COMPACT_BREAKPOINT_PX = 480;

export interface RetainedActiveTimelineMessageEntry {
  identity: string;
  messageId: string;
  entryIndex: number;
}

/** Retains one active marker only; browsing pages can never grow resident memory. */
export function retainActiveTimelineMessageEntry(
  previous: Readonly<RetainedActiveTimelineMessageEntry> | undefined,
  identity: string,
  activeMessageId: string | undefined,
  items: readonly ConversationTimelineEntry[],
): Readonly<RetainedActiveTimelineMessageEntry> | undefined {
  if (activeMessageId === undefined) return undefined;
  const current = items.find(entry => entry.kind === 'message' && entry.messageId === activeMessageId);
  if (current?.kind === 'message') return Object.freeze({ identity, messageId: current.messageId, entryIndex: current.entryIndex });
  return previous?.identity === identity && previous.messageId === activeMessageId ? previous : undefined;
}

export function shouldUseCompactTimeline(containerWidth: number, coarsePointer: boolean): boolean {
  return coarsePointer || containerWidth <= TIMELINE_COMPACT_BREAKPOINT_PX;
}

function boundedPreview(value: string | undefined, maximum = 120): string | undefined {
  if (!value || value.length <= maximum) return value;
  let result = value.slice(0, maximum);
  const last = result.charCodeAt(result.length - 1);
  if (last >= 0xD800 && last <= 0xDBFF) result = result.slice(0, -1);
  return `${result}…`;
}

function TimelineCard({
  entry,
  timeline,
  labels,
  formatTimestamp,
  alternatives,
}: {
  entry: ConversationTimelineEntry;
  timeline: ConversationTimelinePageSuccess;
  labels: ConversationTimelineLabels;
  formatTimestamp: (timestamp: number) => string;
  alternatives?: string;
}) {
  const date = new Date(entry.timestamp);
  const validTimestamp = Number.isFinite(date.getTime());
  return (
    <Box sx={{ maxWidth: 320, p: 0.5 }}>
      <Typography variant='caption' color='text.secondary'>
        {entryLabel(entry, timeline, labels)}
      </Typography>
      {validTimestamp && (
        <Typography component='time' dateTime={date.toISOString()} variant='caption' color='text.secondary' sx={{ display: 'block' }}>
          {formatTimestamp(entry.timestamp)}
        </Typography>
      )}
      {timelineTurnPreview(entry) && (
        <Typography variant='body2' sx={{ mt: 0.25, whiteSpace: 'pre-wrap' }}>{boundedPreview(timelineTurnPreview(entry))}</Typography>
      )}
      {alternatives && <Typography variant='caption' color='secondary.main' sx={{ display: 'block' }}>{alternatives}</Typography>}
    </Box>
  );
}

export interface ConversationTimelineRailProps {
  branches?: readonly ConversationBranchState[];
  /** Used only to cancel delayed seeks when the host switches conversations. */
  conversationId: string;
  timeline: ConversationTimelinePageSuccess;
  /** Exact resident message that the viewport is currently centred around. */
  activeMessageId?: string;
  /** Inclusive timeline-entry range currently represented in the message viewport. */
  visibleEntryRange?: Readonly<{ start: number; end: number }>;
  loading?: boolean;
  loadingBefore?: boolean;
  loadingAfter?: boolean;
  labels?: Partial<ConversationTimelineLabels>;
  formatTimestamp?: (timestamp: number) => string;
  onJump: (entry: ConversationTimelineEntry) => void;
  onLoadEarlier?: (cursor: string, expectedRevision: string, signal?: AbortSignal) => Promise<void> | void;
  onLoadLater?: (cursor: string, expectedRevision: string, signal?: AbortSignal) => Promise<void> | void;
  onLoadAround?: (entryIndex: number, expectedRevision: string, signal?: AbortSignal) => Promise<void> | void;
  /** Receives rejected timeline page operations so the host can present an actionable error. */
  onOperationError?: (error: unknown, operation: MemeLoopChatOperation) => void;
  /** Receives failures raised by the operation observer itself. */
  onObserverError?: MemeLoopObserverErrorHandler;
}

type PendingFocus = 'first' | 'last' | undefined;
type NavigationKind = 'before' | 'after' | 'around';

function timelineNavigationOperation(kind: NavigationKind): MemeLoopChatOperation {
  if (kind === 'before') return 'load-timeline-before';
  if (kind === 'after') return 'load-timeline-after';
  return 'load-timeline-around';
}

interface TimelineNavigationOperation {
  kind: NavigationKind;
  token: symbol;
  generation: number;
  controller: AbortController;
}

interface ManualTimelineNavigationTarget {
  token: symbol;
  entryIndex: number;
  identity: string;
  activeMessageId: string | undefined;
}

export function ConversationTimelineRail({
  branches,
  conversationId,
  timeline,
  activeMessageId,
  visibleEntryRange,
  loading,
  loadingBefore,
  loadingAfter,
  labels: labelOverrides,
  formatTimestamp = timestamp => new Date(timestamp).toISOString(),
  onJump,
  onLoadEarlier,
  onLoadLater,
  onLoadAround,
  onOperationError,
  onObserverError,
}: ConversationTimelineRailProps) {
  const theme = useTheme();
  const labels = { ...defaultLabels, ...labelOverrides };
  const navigationReference = useRef<HTMLElement>(null);
  const navigationScrollTop = useRef<number | undefined>(undefined);
  const compactScrollReference = useRef<HTMLDivElement>(null);
  const compactScrollTop = useRef(0);
  const compactHistoryAnchor = useRef<{ key: string; offset: number } | undefined>(undefined);
  const scrollFrameReference = useRef<number | undefined>(undefined);
  const rangeLoadTimeoutReference = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingFocusReference = useRef<PendingFocus>(undefined);
  const navigationGenerationReference = useRef(0);
  const navigationInFlightReference = useRef<TimelineNavigationOperation | undefined>(undefined);
  const manualNavigationTargetReference = useRef<ManualTimelineNavigationTarget | undefined>(undefined);
  const activeMessageEntryReference = useRef<Readonly<RetainedActiveTimelineMessageEntry> | undefined>(undefined);
  const timelineIdentityReference = useRef<string | undefined>(undefined);
  const lastRecenterRequestReference = useRef<string | undefined>(undefined);
  const [compactAnchorElement, setCompactAnchorElement] = useState<HTMLElement | undefined>(undefined);
  const [compactSummary, setCompactSummary] = useState<Extract<ConversationTimelineEntry, { kind: 'compaction' }> | undefined>(undefined);
  const [compactSeekEntryIndex, setCompactSeekEntryIndex] = useState(0);
  const items = useMemo(() => boundedTimelinePageItems(timeline.items), [timeline.items]);
  const markers = useMemo(() => timelineTurnMarkers(items), [items]);
  const complete = !timeline.hasMoreBefore && !timeline.hasMoreAfter;
  const scrollHeight = timelineScrollHeight(complete ? markers.length : timeline.totalEntries);
  const markerOffsets = useMemo(() => {
    const entries = complete ? markers.map((entry, entryIndex) => ({ ...entry, entryIndex })) : items;
    const offsets = timelineMarkerOffsets(entries, complete ? entries.length : timeline.totalEntries);
    return new Map(entries.map((entry, index) => [entry.cursor, offsets[index]]));
  }, [complete, items, markers, timeline.totalEntries]);
  const activeMessage = items.find(entry => entry.kind === 'message' && entry.messageId === activeMessageId);
  const activeEntry = activeMessage?.kind === 'message'
    ? markers.find(entry => entry.kind === 'message' && entry.turnId === activeMessage.turnId)
    : undefined;
  const tabbableEntry = activeEntry ?? markers.at(-1);
  const firstEntry = items[0];
  const lastEntry = items.at(-1);
  const firstLoadedOffset = firstEntry ? markerOffsets.get(firstEntry.cursor) ?? 0 : 0;
  const lastLoadedOffset = lastEntry ? markerOffsets.get(lastEntry.cursor) ?? 0 : 0;
  const normalizedVisibleEntryRange = useMemo(() => {
    if (
      timeline.totalEntries < 1 ||
      !visibleEntryRange ||
      !Number.isSafeInteger(visibleEntryRange.start) ||
      !Number.isSafeInteger(visibleEntryRange.end)
    ) return undefined;
    const start = Math.max(0, Math.min(timeline.totalEntries - 1, Math.min(visibleEntryRange.start, visibleEntryRange.end)));
    const end = Math.max(start, Math.min(timeline.totalEntries - 1, Math.max(visibleEntryRange.start, visibleEntryRange.end)));
    return { start, end };
  }, [timeline.totalEntries, visibleEntryRange]);
  const visibleOffset = (entryIndex: number) => {
    if (!complete) return timelineEntryOffset(entryIndex, timeline.totalEntries);
    for (let index = markers.length - 1; index >= 0; index--) {
      const entry = markers[index];
      if (entry.entryIndex <= entryIndex) return markerOffsets.get(entry.cursor) ?? 0;
    }
    return 0;
  };
  const visibleWindowStartOffset = normalizedVisibleEntryRange ? visibleOffset(normalizedVisibleEntryRange.start) : undefined;
  const visibleWindowEndOffset = normalizedVisibleEntryRange ? visibleOffset(normalizedVisibleEntryRange.end) + TIMELINE_MARKER_HEIGHT : undefined;

  useEffect(() => {
    const next = activeEntry?.entryIndex ?? lastEntry?.entryIndex ?? 0;
    setCompactSeekEntryIndex(Math.max(0, Math.min(Math.max(0, timeline.totalEntries - 1), next)));
  }, [activeEntry?.entryIndex, conversationId, firstEntry?.entryIndex, lastEntry?.entryIndex, timeline.revision, timeline.totalEntries]);

  const runNavigation = (
    kind: NavigationKind,
    operation: (signal: AbortSignal) => Promise<void> | void,
    manualTargetEntryIndex?: number,
  ): boolean => {
    const previous = navigationInFlightReference.current;
    if (previous) {
      // Explicit absolute navigation must supersede incidental adjacent-page loads.
      if (kind !== 'around' || (previous.kind !== 'around' && manualTargetEntryIndex === undefined)) return false;
      previous.controller.abort();
      navigationInFlightReference.current = undefined;
    }
    const current: TimelineNavigationOperation = {
      kind,
      token: Symbol(kind),
      generation: navigationGenerationReference.current,
      controller: new AbortController(),
    };
    navigationInFlightReference.current = current;
    if (manualTargetEntryIndex !== undefined) {
      manualNavigationTargetReference.current = {
        token: current.token,
        entryIndex: manualTargetEntryIndex,
        identity: `${conversationId}\u0000${timeline.revision}`,
        activeMessageId,
      };
    }
    void Promise.resolve()
      .then(() => operation(current.controller.signal))
      .catch((error: unknown) => {
        if (manualNavigationTargetReference.current?.token === current.token) {
          manualNavigationTargetReference.current = undefined;
        }
        if (
          !current.controller.signal.aborted &&
          navigationInFlightReference.current?.token === current.token
        ) {
          pendingFocusReference.current = undefined;
          const operationName = timelineNavigationOperation(kind);
          notifyMemeLoopObserver(
            () => onOperationError?.(error, operationName),
            'timeline-rail.onOperationError',
            operationName,
            onObserverError,
          );
        }
      })
      .finally(() => {
        const active = navigationInFlightReference.current;
        if (active?.token === current.token && active.generation === current.generation) navigationInFlightReference.current = undefined;
      });
    return true;
  };

  const loadAroundDebounced = (entryIndex: number) => {
    const activeNavigation = navigationInFlightReference.current;
    if (!onLoadAround || (loading && activeNavigation?.kind !== 'around') || (activeNavigation && activeNavigation.kind !== 'around')) return;
    if (rangeLoadTimeoutReference.current !== undefined) clearTimeout(rangeLoadTimeoutReference.current);
    rangeLoadTimeoutReference.current = setTimeout(() => {
      rangeLoadTimeoutReference.current = undefined;
      const currentNavigation = navigationInFlightReference.current;
      if ((currentNavigation && currentNavigation.kind !== 'around') || (loading && currentNavigation?.kind !== 'around')) return;
      runNavigation('around', signal => onLoadAround(entryIndex, timeline.revision, signal), entryIndex);
    }, 150);
  };

  useEffect(() => {
    const identity = `${conversationId}\u0000${timeline.revision}`;
    if (timelineIdentityReference.current !== identity) {
      timelineIdentityReference.current = identity;
      activeMessageEntryReference.current = undefined;
      lastRecenterRequestReference.current = undefined;
    }
    activeMessageEntryReference.current = retainActiveTimelineMessageEntry(
      activeMessageEntryReference.current,
      identity,
      activeMessageId,
      items,
    );
  }, [activeMessageId, conversationId, items, timeline.revision]);

  useEffect(() => {
    const navigation = navigationReference.current;
    if (!navigation || activeMessageId === undefined) return;
    const manualTarget = manualNavigationTargetReference.current;
    if (
      manualTarget !== undefined &&
      manualTarget.identity === `${conversationId}\u0000${timeline.revision}` &&
      manualTarget.activeMessageId === activeMessageId
    ) {
      // Manual browsing remains authoritative across host loading renders.
      // Selection, a new active message, or a different timeline ends it.
      lastRecenterRequestReference.current = undefined;
      return;
    }
    manualNavigationTargetReference.current = undefined;
    const loadedIndex = items.findIndex(entry => entry.kind === 'message' && entry.messageId === activeMessageId);
    const retained = activeMessageEntryReference.current;
    const knownEntryIndex = loadedIndex >= 0
      ? items[loadedIndex].entryIndex
      : retained?.identity === `${conversationId}\u0000${timeline.revision}` && retained.messageId === activeMessageId
      ? retained.entryIndex
      : undefined;
    if (knownEntryIndex === undefined) return;
    const marker = complete ? activeEntry : items[loadedIndex];
    const offset = (marker ? markerOffsets.get(marker.cursor) : undefined) ?? timelineEntryOffset(knownEntryIndex, timeline.totalEntries);
    navigation.scrollTop = Math.max(0, offset - navigation.clientHeight / 2);
    navigationScrollTop.current = navigation.scrollTop;
    if (loadedIndex >= 0 || !onLoadAround || loading) {
      if (loadedIndex >= 0) lastRecenterRequestReference.current = undefined;
      return;
    }
    // A same-revision page replacement can slide the resident marker page
    // away from the still-focused message. Restore the marker page around the
    // exact cached message position instead of leaving a stale/false marker.
    const requestIdentity = `${conversationId}\u0000${timeline.revision}\u0000${activeMessageId}\u0000${firstEntry?.entryIndex ?? -1}\u0000${lastEntry?.entryIndex ?? -1}`;
    if (lastRecenterRequestReference.current === requestIdentity) return;
    lastRecenterRequestReference.current = requestIdentity;
    runNavigation('around', signal => onLoadAround(knownEntryIndex, timeline.revision, signal));
  }, [
    activeEntry,
    activeMessageId,
    complete,
    conversationId,
    firstEntry?.entryIndex,
    items,
    lastEntry?.entryIndex,
    loading,
    markerOffsets,
    onLoadAround,
    timeline.revision,
    timeline.totalEntries,
  ]);

  useEffect(() => {
    const pending = pendingFocusReference.current;
    if (!pending || items.length === 0) return;
    pendingFocusReference.current = undefined;
    const buttons = navigationReference.current?.querySelectorAll<HTMLElement>('[data-timeline-entry-index]');
    const target = pending === 'first' ? buttons?.[0] : buttons?.[buttons.length - 1];
    requestAnimationFrame(() => target?.focus());
  }, [items[0]?.cursor, items.at(-1)?.cursor, timeline.revision]);

  useEffect(() => {
    if (rangeLoadTimeoutReference.current !== undefined) clearTimeout(rangeLoadTimeoutReference.current);
    navigationGenerationReference.current += 1;
    navigationInFlightReference.current?.controller.abort();
    navigationInFlightReference.current = undefined;
    manualNavigationTargetReference.current = undefined;
    pendingFocusReference.current = undefined;
    setCompactAnchorElement(undefined);
    setCompactSummary(undefined);
  }, [conversationId, timeline.revision]);

  useEffect(() => () => {
    if (scrollFrameReference.current !== undefined) cancelAnimationFrame(scrollFrameReference.current);
    if (rangeLoadTimeoutReference.current !== undefined) clearTimeout(rangeLoadTimeoutReference.current);
    navigationGenerationReference.current += 1;
    navigationInFlightReference.current?.controller.abort();
    navigationInFlightReference.current = undefined;
    manualNavigationTargetReference.current = undefined;
  }, []);

  const loadPreviousPage = () => {
    if (!timeline.hasMoreBefore || !firstEntry || !onLoadEarlier || loadingBefore || loading || navigationInFlightReference.current) return;
    runNavigation(
      'before',
      signal => onLoadEarlier(firstEntry.cursor, timeline.revision, signal),
      Math.max(0, firstEntry.entryIndex - 1),
    );
  };
  const loadNextPage = () => {
    if (!timeline.hasMoreAfter || !lastEntry || !onLoadLater || loadingAfter || loading || navigationInFlightReference.current) return;
    runNavigation(
      'after',
      signal => onLoadLater(lastEntry.cursor, timeline.revision, signal),
      Math.min(timeline.totalEntries - 1, lastEntry.entryIndex + 1),
    );
  };

  const loadCompactPage = (viewport: HTMLElement, direction: 'before' | 'after') => {
    const top = viewport.getBoundingClientRect().top;
    const anchor = [...viewport.querySelectorAll<HTMLElement>('[data-timeline-entry-index]')].find(node => node.getBoundingClientRect().bottom > top);
    if (anchor) compactHistoryAnchor.current = { key: anchor.dataset.timelineEntryIndex!, offset: anchor.getBoundingClientRect().top - top };
    if (direction === 'before') loadPreviousPage();
    else loadNextPage();
  };
  useEffect(() => {
    if (!compactHistoryAnchor.current) return;
    const frame = requestAnimationFrame(() => {
      const viewport = compactScrollReference.current;
      const anchor = compactHistoryAnchor.current;
      if (!viewport || !anchor) return;
      const node = [...viewport.querySelectorAll<HTMLElement>('[data-timeline-entry-index]')].find(node => node.dataset.timelineEntryIndex === anchor.key);
      if (node) viewport.scrollTop += node.getBoundingClientRect().top - viewport.getBoundingClientRect().top - anchor.offset;
      compactScrollTop.current = viewport.scrollTop;
      compactHistoryAnchor.current = undefined;
    });
    return () => { cancelAnimationFrame(frame); };
  }, [items]);

  const renderEntryButton = (entry: ConversationTimelineEntry, index: number) => {
    const active = activeMessageId !== undefined && entry.kind === 'message' && entry === activeEntry;
    const inViewport = normalizedVisibleEntryRange !== undefined &&
      entry.entryIndex >= normalizedVisibleEntryRange.start &&
      entry.entryIndex <= normalizedVisibleEntryRange.end;
    const compaction = entry.kind === 'compaction';
    const branchCount = entry.kind === 'message'
      ? branches?.find(branch => branch.messageId === entry.messageId)?.alternatives.length ?? 0
      : 0;
    const alternatives = branchCount > 1
      ? labels.alternatives?.(branchCount) ?? `${branchCount} alternative histories`
      : undefined;
    return (
      <Tooltip
        key={entry.cursor}
        placement={theme.direction === 'rtl' ? 'left' : 'right'}
        enterDelay={180}
        title={<TimelineCard entry={entry} timeline={timeline} labels={labels} formatTimestamp={formatTimestamp} alternatives={alternatives} />}
      >
        <Box
          component='button'
          type='button'
          aria-current={active ? 'location' : undefined}
          aria-label={[entryLabel(entry, timeline, labels), alternatives].filter(Boolean).join(' · ')}
          aria-description={boundedPreview(timelineTurnPreview(entry)) || undefined}
          aria-posinset={entry.kind === 'message' && entry.turnIndex !== undefined ? entry.turnIndex + 1 : undefined}
          aria-setsize={entry.kind === 'message' && entry.turnIndex !== undefined ? timeline.totalTurns : undefined}
          data-timeline-entry-index={entry.entryIndex}
          data-timeline-message-id={entry.kind === 'message' ? entry.messageId : undefined}
          data-in-viewport={inViewport ? 'true' : undefined}
          data-has-alternatives={alternatives ? 'true' : undefined}
          onClick={() => {
            manualNavigationTargetReference.current = undefined;
            onJump(entry);
          }}
          onKeyDown={event => {
            const buttons = navigationReference.current?.querySelectorAll<HTMLElement>('[data-timeline-entry-index]');
            if (!buttons?.length) return;
            const previous = event.key === 'ArrowUp' || event.key === (theme.direction === 'rtl' ? 'ArrowRight' : 'ArrowLeft');
            const next = event.key === 'ArrowDown' || event.key === (theme.direction === 'rtl' ? 'ArrowLeft' : 'ArrowRight');
            if (event.key === 'Escape') {
              event.currentTarget.blur();
              return;
            }
            if (previous && index === 0 && timeline.hasMoreBefore) {
              event.preventDefault();
              pendingFocusReference.current = 'last';
              loadPreviousPage();
              return;
            }
            if (next && index === buttons.length - 1 && timeline.hasMoreAfter) {
              event.preventDefault();
              pendingFocusReference.current = 'first';
              loadNextPage();
              return;
            }
            if (event.key === 'Home' && timeline.hasMoreBefore && onLoadAround) {
              event.preventDefault();
              pendingFocusReference.current = 'first';
              runNavigation('around', signal => onLoadAround(0, timeline.revision, signal), 0);
              return;
            }
            if (event.key === 'End' && timeline.hasMoreAfter && onLoadAround) {
              event.preventDefault();
              pendingFocusReference.current = 'last';
              runNavigation(
                'around',
                signal => onLoadAround(timeline.totalEntries - 1, timeline.revision, signal),
                timeline.totalEntries - 1,
              );
              return;
            }
            let targetIndex: number | undefined;
            if (next) targetIndex = Math.min(index + 1, buttons.length - 1);
            else if (previous) targetIndex = Math.max(index - 1, 0);
            else if (event.key === 'Home') targetIndex = 0;
            else if (event.key === 'End') targetIndex = buttons.length - 1;
            if (targetIndex === undefined) return;
            event.preventDefault();
            buttons[targetIndex]?.focus();
          }}
          tabIndex={entry === tabbableEntry ? 0 : -1}
          sx={{
            appearance: 'none',
            position: 'absolute',
            insetBlockStart: markerOffsets.get(entry.cursor),
            insetInlineStart: 2,
            width: 24,
            height: 24,
            p: 0,
            border: 0,
            bgcolor: 'transparent',
            cursor: 'pointer',
            '&::after': {
              content: '""',
              display: 'block',
              margin: 'auto',
              width: active ? 10 : compaction ? 8 : 6,
              height: active ? 10 : compaction ? 8 : 6,
              borderRadius: compaction ? 0.5 : '50%',
              transform: compaction ? 'rotate(45deg)' : undefined,
              bgcolor: alternatives ? 'secondary.main' : active ? 'primary.main' : compaction ? 'warning.main' : 'text.secondary',
              boxShadow: active
                ? theme => `0 0 0 3px ${theme.palette.background.paper}`
                : inViewport
                ? theme => `0 0 0 2px ${theme.palette.background.paper}`
                : undefined,
              opacity: inViewport || active ? 1 : 0.72,
            },
            '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main' },
            '&:hover::after': { width: 12, height: 12, bgcolor: alternatives ? 'secondary.main' : 'primary.main' },
            '@media (forced-colors: active)': {
              '&::after': { backgroundColor: 'CanvasText', border: '1px solid Canvas' },
              '&[aria-current="location"]::after': { backgroundColor: 'Highlight' },
            },
          }}
        />
      </Tooltip>
    );
  };

  return (
    <>
      <Box
        ref={navigationReference}
        component='nav'
        aria-label={labels.navigation}
        data-testid='conversation-timeline'
        onWheel={event => {
          const navigation = event.currentTarget;
          if (event.deltaY < 0 && navigation.scrollTop <= firstLoadedOffset + 160) loadPreviousPage();
          else if (event.deltaY > 0 && navigation.scrollTop + navigation.clientHeight >= lastLoadedOffset - 160) loadNextPage();
        }}
        onScroll={event => {
          if (scrollFrameReference.current !== undefined) return;
          const navigation = event.currentTarget;
          scrollFrameReference.current = requestAnimationFrame(() => {
            scrollFrameReference.current = undefined;
            const previous = navigationScrollTop.current;
            navigationScrollTop.current = navigation.scrollTop;
            if (previous === navigation.scrollTop) return;
            const approximateEntryIndex = timeline.totalEntries <= 1
              ? 0
              : Math.round(navigation.scrollTop / Math.max(1, scrollHeight - TIMELINE_MARKER_HEIGHT) * (timeline.totalEntries - 1));
            if (firstEntry && lastEntry && (approximateEntryIndex < firstEntry.entryIndex || approximateEntryIndex > lastEntry.entryIndex)) {
              loadAroundDebounced(approximateEntryIndex);
            } else {
              if ((previous === undefined || navigation.scrollTop < previous) && timeline.hasMoreBefore && navigation.scrollTop <= firstLoadedOffset + 160) loadPreviousPage();
              else if (timeline.hasMoreAfter && navigation.scrollTop + navigation.clientHeight >= lastLoadedOffset - 160) loadNextPage();
            }
          });
        }}
        sx={{
          position: 'absolute',
          insetBlock: 8,
          insetInlineStart: 4,
          width: 28,
          zIndex: 3,
          overflowY: 'auto',
          overflowX: 'hidden',
          scrollbarWidth: 'none',
          '&::-webkit-scrollbar': { display: 'none' },
          [`@container memeloop-chat (max-width: ${TIMELINE_COMPACT_BREAKPOINT_PX}px)`]: { display: 'none' },
          '@media (pointer: coarse)': { display: 'none' },
        }}
      >
        <Box sx={{ position: 'relative', minHeight: '100%', height: scrollHeight }}>
          <Box
            aria-hidden='true'
            data-testid='conversation-timeline-track'
            sx={{
              position: 'absolute',
              insetBlock: 8,
              insetInlineStart: 13,
              width: 2,
              borderRadius: 1,
              bgcolor: 'divider',
              pointerEvents: 'none',
            }}
          />
          {visibleWindowStartOffset !== undefined && visibleWindowEndOffset !== undefined && (
            <Box
              aria-hidden='true'
              data-testid='conversation-timeline-visible-window'
              sx={{
                position: 'absolute',
                insetBlockStart: visibleWindowStartOffset,
                insetInlineStart: 11,
                width: 6,
                height: Math.max(6, visibleWindowEndOffset - visibleWindowStartOffset),
                borderRadius: 3,
                bgcolor: 'primary.main',
                opacity: 0.28,
                pointerEvents: 'none',
                '@media (forced-colors: active)': {
                  backgroundColor: 'Highlight',
                  opacity: 1,
                },
              }}
            />
          )}
          {markers.map(renderEntryButton)}
        </Box>
        {loading && <CircularProgress size={14} aria-label={labels.navigation} sx={{ position: 'absolute', insetInlineStart: 7, insetBlockStart: 0 }} />}
      </Box>
      <Box
        component='button'
        type='button'
        data-testid='compact-conversation-timeline'
        aria-label={labels.navigation}
        onClick={event => {
          setCompactSeekEntryIndex(activeEntry?.entryIndex ?? lastEntry?.entryIndex ?? 0);
          setCompactAnchorElement(event.currentTarget);
        }}
        sx={{
          display: 'none',
          position: 'absolute',
          insetBlockStart: 8,
          insetInlineEnd: 8,
          zIndex: 4,
          minWidth: 44,
          minHeight: 44,
          border: 1,
          borderColor: 'divider',
          borderRadius: 2,
          bgcolor: 'background.paper',
          color: 'text.primary',
          [`@container memeloop-chat (max-width: ${TIMELINE_COMPACT_BREAKPOINT_PX}px)`]: { display: 'block' },
          '@media (pointer: coarse)': { display: 'block' },
        }}
      >
        {activeEntry ? `${activeEntry.entryIndex + 1}/${timeline.totalEntries}` : timeline.totalEntries}
      </Box>
      <Popover
        open={!!compactAnchorElement}
        anchorEl={compactAnchorElement}
        onClose={() => {
          setCompactAnchorElement(undefined);
          setCompactSummary(undefined);
        }}
        anchorOrigin={{ horizontal: 'right', vertical: 'bottom' }}
        transformOrigin={{ horizontal: 'right', vertical: 'top' }}
        slotProps={{ paper: {
          ref: compactScrollReference,
          tabIndex: 0,
          onScroll: (event: React.UIEvent<HTMLDivElement>) => {
            const viewport = event.currentTarget;
            const previous = compactScrollTop.current;
            compactScrollTop.current = viewport.scrollTop;
            if (viewport.scrollTop < previous && viewport.scrollTop < 80) loadCompactPage(viewport, 'before');
            else if (viewport.scrollTop > previous && viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 80) loadCompactPage(viewport, 'after');
          },
          onWheel: (event: React.WheelEvent<HTMLDivElement>) => {
            const viewport = event.currentTarget;
            if (event.deltaY < 0 && viewport.scrollTop < 80) loadCompactPage(viewport, 'before');
            else if (event.deltaY > 0 && viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 80) loadCompactPage(viewport, 'after');
          },
          sx: { width: 'min(320px, calc(100vw - 32px))', maxHeight: '70vh', p: 1 },
        } }}
      >
        <Typography variant='subtitle2' sx={{ px: 1, py: 0.5 }}>{labels.navigation}</Typography>
        {compactSummary
          ? (
            <Box data-testid='compact-compaction-summary' sx={{ p: 1 }}>
              <Typography variant='caption'>{labels.compacted(compactSummary.compactedMessageCount)}</Typography>
              <Typography variant='body2' sx={{ mt: 1, whiteSpace: 'pre-wrap' }}>{boundedPreview(compactSummary.summaryPreview, 2_000)}</Typography>
              <Box
                component='button'
                type='button'
                onClick={() => {
                  setCompactSummary(undefined);
                }}
                sx={{ minHeight: 44, mt: 1 }}
              >
                {labels.close}
              </Box>
            </Box>
          )
          : (
            <>
              {timeline.totalEntries > 1 && onLoadAround && (
                <Box
                  component='input'
                  type='range'
                  min={0}
                  max={timeline.totalEntries - 1}
                  value={compactSeekEntryIndex}
                  aria-label={labels.seek}
                  onChange={(event: React.ChangeEvent<HTMLInputElement>) => {
                    const entryIndex = Number(event.currentTarget.value);
                    setCompactSeekEntryIndex(entryIndex);
                    loadAroundDebounced(entryIndex);
                  }}
                  sx={{ width: '100%', minHeight: 44 }}
                />
              )}
              {markers.map(entry => {
                const inViewport = normalizedVisibleEntryRange !== undefined &&
                  entry.entryIndex >= normalizedVisibleEntryRange.start &&
                  entry.entryIndex <= normalizedVisibleEntryRange.end;
                return (
                  <Box
                    key={entry.cursor}
                    component='button'
                    type='button'
                    aria-current={activeMessageId !== undefined && entry.kind === 'message' && entry === activeEntry ? 'location' : undefined}
                    data-timeline-entry-index={entry.entryIndex}
                    data-timeline-message-id={entry.kind === 'message' ? entry.messageId : undefined}
                    data-in-viewport={inViewport ? 'true' : undefined}
                    onClick={() => {
                      manualNavigationTargetReference.current = undefined;
                      onJump(entry);
                      if (entry.kind === 'compaction') setCompactSummary(entry);
                      else setCompactAnchorElement(undefined);
                    }}
                    sx={{
                      display: 'block',
                      width: '100%',
                      minHeight: 44,
                      p: 1,
                      border: 0,
                      borderRadius: 1,
                      textAlign: 'start',
                      bgcolor: activeMessageId !== undefined && entry.kind === 'message' && entry === activeEntry
                        ? 'action.selected'
                        : inViewport
                        ? 'action.hover'
                        : 'transparent',
                      color: 'text.primary',
                      '&:hover': { bgcolor: 'action.hover' },
                    }}
                  >
                    <Typography variant='caption'>{entryLabel(entry, timeline, labels)}</Typography>
                    {timelineTurnPreview(entry) && <Typography variant='body2' sx={{ whiteSpace: 'pre-wrap' }}>{boundedPreview(timelineTurnPreview(entry))}</Typography>}
                  </Box>
                );
              })}
            </>
          )}
      </Popover>
    </>
  );
}
