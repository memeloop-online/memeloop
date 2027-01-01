import { hasVisibleMessageBody } from '../chat/messageIdentityVisibility.js';
/**
 * NativeAgentChatView — React Native chat surface for MemeLoop adapters.
 *
 * Built on react-native-gifted-chat so we don't re-implement message bubbles,
 * composer, avatars, typing indicators or scroll behaviour.
 */

import type { ConversationMessageListProjection } from 'memeloop';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
// Optional peer resolved by React Native hosts and shimmed for package builds.

import { FlatList, I18nManager, Image, Modal, Pressable, ScrollView, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { Bubble, GiftedChat, type IMessage, InputToolbar, type User } from 'react-native-gifted-chat';
import { Button, IconButton, Menu, useTheme } from 'react-native-paper';

import { AttachmentFiles } from '../chat/AttachmentFiles.js';
import { type MemeLoopAttachmentPolicy, MemeLoopAttachmentValidationError, type MemeLoopFileAttachment, validateWebFileAttachment } from '../chat/attachmentValidation.js';
import { composerSendModes } from '../chat/composer/sendModes.js';
import { normalizeMemeLoopChatError } from '../chat/coreTypes.js';
import type {
  AgentExecutionTarget,
  ConversationTimelineLabels,
  MemeLoopAttachmentSelectionContext,
  MemeLoopChatAdapter,
  MemeLoopChatErrorPresentation,
  MemeLoopChatOperation,
  MemeLoopSendMessageInput,
} from '../chat/coreTypes.js';
import { boundMessageForDisplay, getDisplayTruncation, resolveDisplayTruncationAction } from '../chat/displayBounds.js';
import { MEMELOOP_MESSAGE_DETAIL_LIMIT, MEMELOOP_MESSAGE_DETAIL_MAX_BYTES, validateMessageDetailPage } from '../chat/messageDetail.js';
import { notifyMemeLoopObserver, reportMemeLoopObserverFailure } from '../chat/observerErrors.js';
import { isIncomingConversationMessage, resolveMessageParticipant, resolveMessageParticipants } from '../chat/participants.js';
import { boundedResidentMessages } from '../chat/residentWindow.js';
import { defaultToolWorkLabels } from '../chat/thread/toolWorkLabels.js';
import { buildWorkDisclosure, isToolMessage, toolContainsMessage, workGroupLabel, type WorkNode } from '../chat/thread/workDisclosureModel.js';
import { boundedTimelinePageItems } from '../chat/timelineSampling.js';
import { timelineEntryLabel, timelineTurnMarkers, timelineTurnPreview } from '../chat/timelineTurns.js';
import { useConversationMentions } from '../chat/useConversationMentions.js';
import {
  imageAttachmentReferences,
  isAttachmentOnlyDelivery,
  MEMELOOP_VISIBLE_ATTACHMENT_MAX_BYTES,
  MEMELOOP_VISIBLE_ATTACHMENT_MAX_COUNT,
  messageHydrationIdentity,
  messageHydrationRevision,
  messageNeedsVisibleAttachmentHydration,
} from '../chat/visibleAttachmentHydration.js';
import type { MemeLoopVisibleAttachmentHydrationResult } from '../chat/visibleAttachmentHydration.js';
import { subscribeVisibleAttachmentHydration } from '../chat/visibleAttachmentHydrationStore.js';
import { type NativeAgentChatLabels, resolveNativeAgentChatLabels, resolveNativeTimelineLabels } from './agentChatLabels.js';
import { NativeMessageActions, NativeMessageEditor } from './MessageEditor.js';
import { NativeParticipantIdentity } from './ParticipantIdentity.js';
import { hasNativePresentation, hasNativeToolResult, NativeToolCard, NativeWorkToggle, visibleWorkNodes, workNodeTimestamp } from './workDisclosure.js';

export interface NativeAgentChatViewProps {
  adapter: NativeMemeLoopChatAdapter;
  title?: string;
  /** A header action can snapshot the current text when opened, without lifting composer state. */
  headerActions?: React.ReactNode | ((state: { draftText: string }) => React.ReactNode);
  /** Native controls above the input. Disable changes while the composer is busy or a run is active. */
  renderComposerSelectors?: (state: { disabled: boolean }) => React.ReactNode;
  /** Keep picker ownership, cancellation and draft validation in the composer when a host adds resource actions. */
  renderAttachmentAction?: (state: { disabled: boolean; label: string; pick: () => void }) => React.ReactNode;
  placeholder?: string;
  emptyMessage?: string;
  loadingMessage?: string;
  disabled?: boolean;
  renderMessageContent?: (message: ConversationMessageListProjection, isUser: boolean) => React.ReactNode;
  /** Format assistant prose without taking over the native tool and attachment renderers. */
  renderAssistantText?: (message: ConversationMessageListProjection, streaming: boolean) => React.ReactNode;
  labels?: Partial<NativeAgentChatLabels>;
  timelineLabels?: Partial<ConversationTimelineLabels>;
  resolveErrorPresentation: (value: Error | ConversationMessageListProjection) => MemeLoopChatErrorPresentation | null;
  genericErrorPresentation: MemeLoopChatErrorPresentation;
  onErrorAction?: (presentation: MemeLoopChatErrorPresentation) => Promise<void>;
  onCopyMessage?: (message: ConversationMessageListProjection) => Promise<void>;
  /** Host-owned system picker. A cancelled picker resolves to `undefined`. */
  pickAttachment?: (
    context: MemeLoopAttachmentSelectionContext,
  ) => Promise<NativeMemeLoopFileAttachment | undefined>;
  /** Releases picker-owned temporary URIs after remove, replace, send or disposal. */
  releaseAttachment?: (attachment: NativeMemeLoopFileAttachment) => Promise<void> | void;
  attachmentPolicy?: MemeLoopAttachmentPolicy;
}

/** Immutable descriptor for a Native host-owned local file/content URI. */
export interface NativeMemeLoopFileAttachment extends MemeLoopFileAttachment {
  filename: string;
  uri: string;
}

export interface NativeMemeLoopSendMessageInput extends MemeLoopSendMessageInput {
  file?: NativeMemeLoopFileAttachment;
}

export type NativeMemeLoopChatAdapter = Omit<MemeLoopChatAdapter, 'sendMessage'> & {
  sendMessage: (input: NativeMemeLoopSendMessageInput) => Promise<void>;
};

interface ActiveMessageExport {
  controller: AbortController;
  generation: number;
  token: symbol;
}

interface ActiveTimelineOperation {
  controller: AbortController;
  generation: number;
  token: symbol;
}

interface TimelineSelection {
  conversationId: string;
  entryIndex: number;
}

interface ActiveDetailRequest {
  controller: AbortController;
  generation: number;
  messageId: string;
  token: symbol;
}

interface LoadedDetail {
  messageId: string;
  /** Each entry is one validated transport page. There is deliberately no total page or byte cap. */
  pages: readonly string[];
  /** Cursors already visited by the active chain, used to identify repeated pages. */
  seenCursors: readonly string[];
  nextCursor?: string;
  terminalTruncated: boolean;
}

interface ActiveAttachmentPicker {
  controller: AbortController;
  generation: number;
  token: symbol;
}

function toGiftedMessage(message: ConversationMessageListProjection, labels: NativeAgentChatLabels, participants?: MemeLoopChatAdapter['participants']): IMessage {
  const participant = resolveMessageParticipant(message, participants, labels);
  const isUser = message.role === 'user' && !isIncomingConversationMessage(message);
  const truncation = getDisplayTruncation(message);
  return {
    _id: message.messageId,
    text: truncation?.contentTruncated
      ? `${message.content}\n\n${labels.truncatedMessage(truncation.originalCharacterCount)}`
      : message.content,
    createdAt: message.timestamp,
    user: {
      _id: isUser ? 'user' : participant.conversationId ?? participant.id,
      name: participant.name,
      avatar: participant.avatarUrl,
    } satisfies User,
  };
}

interface ActiveAttachmentHydration {
  key: string;
  release: () => void;
  token: symbol;
}

type NativeAttachmentState = MemeLoopVisibleAttachmentHydrationResult | { revision: string; failed: true };

interface NativeViewToken {
  isViewable?: boolean;
  item?: IMessage;
}

function findTurnId(messages: readonly ConversationMessageListProjection[], giftedId: string): string | undefined {
  return messages.find(message => message.messageId === giftedId)?.turnId;
}

export function NativeAgentChatView({
  adapter,
  title,
  headerActions,
  renderComposerSelectors,
  renderAttachmentAction,
  placeholder = 'Type a message...',
  emptyMessage = 'Start a conversation',
  loadingMessage = 'Loading conversation',
  disabled = false,
  renderMessageContent,
  renderAssistantText,
  labels: labelsInput,
  timelineLabels: timelineLabelsInput,
  resolveErrorPresentation,
  genericErrorPresentation,
  onErrorAction,
  onCopyMessage,
  pickAttachment,
  releaseAttachment,
  attachmentPolicy,
}: NativeAgentChatViewProps): React.ReactElement {
  const [composerText, setComposerText] = useState('');
  const composerConversation = useRef({ id: adapter.conversationId });
  if (composerConversation.current.id !== adapter.conversationId) composerConversation.current = { id: adapter.conversationId };
  const mentions = useConversationMentions(adapter.conversationId, adapter.conversationMentions, composerText);
  useEffect(() => {
    setComposerText('');
    setSendPending(false);
  }, [adapter.conversationId]);
  const appliedDraft = useRef<string | undefined>(undefined);
  useEffect(() => {
    const draft = adapter.composerDraft;
    if (!draft || draft.conversationId !== adapter.conversationId || appliedDraft.current === draft.requestId) return;
    appliedDraft.current = draft.requestId;
    setComposerText(previous => [previous, draft.text].filter(Boolean).join('\n\n'));
    draft.onApplied?.();
  }, [adapter.composerDraft, adapter.conversationId]);

  const [detail, setDetail] = useState<LoadedDetail | undefined>(undefined);
  const [detailLoading, setDetailLoading] = useState(false);
  const [localError, setLocalError] = useState<Error | undefined>(undefined);
  const [timelineSelection, setTimelineSelection] = useState<TimelineSelection | undefined>(undefined);
  const selectedTimelineEntry = timelineSelection?.conversationId === adapter.conversationId ? timelineSelection : undefined;
  const [timelineSeekValue, setTimelineSeekValue] = useState('');
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [targetMenuOpen, setTargetMenuOpen] = useState(false);
  const [visibleMessageIds, setVisibleMessageIds] = useState<ReadonlySet<string>>(() => new Set());
  const [attachmentHydration, setAttachmentHydration] = useState<ReadonlyMap<string, NativeAttachmentState>>(() => new Map());
  const [attachmentAttempt, retryAttachment] = React.useReducer((attempt: number) => attempt + 1, 0);
  const [selectedAttachment, setSelectedAttachment] = useState<NativeMemeLoopFileAttachment | undefined>(undefined);
  const [attachmentPickerPending, setAttachmentPickerPending] = useState(false);
  const [sendPending, setSendPending] = useState(false);
  const sendingConversation = useRef<object | undefined>(undefined);
  const [sendMenuOpen, setSendMenuOpen] = useState(false);
  const [expandedWork, setExpandedWork] = useState<ReadonlySet<string>>(() => new Set());
  const completedNavigation = useRef<{ conversationId: string; messageId: string; selection?: TimelineSelection } | undefined>(undefined);
  useEffect(() => {
    setExpandedWork(new Set());
  }, [adapter.conversationId]);
  const timelineGenerationReference = useRef(0);
  const activeTimelineOperationReference = useRef<ActiveTimelineOperation | undefined>(undefined);
  const exportGenerationReference = useRef(0);
  const activeMessageExportReference = useRef<ActiveMessageExport | undefined>(undefined);
  const detailGenerationReference = useRef(0);
  const activeDetailRequestReference = useRef<ActiveDetailRequest | undefined>(undefined);
  const activeAttachmentHydrationReference = useRef(new Map<string, ActiveAttachmentHydration>());
  const attachmentSelectionGenerationReference = useRef(0);
  const activeAttachmentPickerReference = useRef<ActiveAttachmentPicker | undefined>(undefined);
  const selectedAttachmentReference = useRef<NativeMemeLoopFileAttachment | undefined>(undefined);
  const releasedAttachmentReference = useRef(new WeakSet());
  const releaseSelectedAttachmentReference = useRef<(attachment: NativeMemeLoopFileAttachment, reportFailure?: boolean) => void>(() => {});
  const messageListReference = useRef<{
    scrollToIndex: (options: { animated?: boolean; index: number; viewPosition?: number }) => void;
    scrollToOffset: (options: { animated?: boolean; offset: number }) => void;
  }>(null);
  const { colors } = useTheme();
  const { fontScale, width } = useWindowDimensions();
  const compactLayout = width < 480 || fontScale >= 1.3;
  const largeText = fontScale >= 1.3;
  const logicalRowDirection = I18nManager.isRTL ? 'row-reverse' : 'row';
  const labels = useMemo(() => resolveNativeAgentChatLabels(labelsInput), [labelsInput]);
  const timelineLabels = useMemo(() => resolveNativeTimelineLabels(timelineLabelsInput), [timelineLabelsInput]);
  const residentMessages = useMemo(() =>
    (adapter.loadMoreBefore && adapter.loadMoreAfter ? adapter.messages : boundedResidentMessages(
      adapter.messages,
      adapter.residentMessageLimit,
      adapter.windowAnchorMessageId,
      adapter.residentContentByteLimit,
      adapter.residentRenderRowLimit,
    )).map(message => boundMessageForDisplay(message)), [
    adapter.messages,
    adapter.loadMoreBefore,
    adapter.loadMoreAfter,
    adapter.residentContentByteLimit,
    adapter.residentMessageLimit,
    adapter.residentRenderRowLimit,
    adapter.windowAnchorMessageId,
  ]);
  // Hydrated bytes/URIs are rendered from the side cache below. Never write
  // them back into Core's exact lightweight list projection.
  const workNodes = useMemo(() =>
    buildWorkDisclosure(residentMessages.map((message, index) => ({ message, index })), {
      isRunning: adapter.isRunning,
      hasMoreBefore: adapter.hasMoreBefore,
      hasMoreAfter: adapter.hasMoreAfter ?? false,
      inlineTool: renderMessageContent ? hasNativeToolResult : undefined,
    }), [residentMessages, adapter.isRunning, adapter.hasMoreBefore, adapter.hasMoreAfter, renderMessageContent]);
  const visibleNodes = useMemo(() => visibleWorkNodes(workNodes, expandedWork), [workNodes, expandedWork]);
  const groupById = useMemo(() => new Map(visibleNodes.filter(node => node.kind !== 'message').map(node => [node.key, node])), [visibleNodes]);
  const messages = useMemo(() =>
    visibleNodes.map(node =>
      node.kind === 'message'
        ? toGiftedMessage(node.row.message, labels, adapter.participants)
        : { _id: node.key, text: '', createdAt: workNodeTimestamp(node), user: { _id: 'agent', name: labels.agent } }
    ).reverse(), [visibleNodes, labels, adapter.participants]);
  const messageById = useMemo(() => new Map(residentMessages.map(message => [message.messageId, message])), [residentMessages]);
  const timelineEntries = useMemo(() => boundedTimelinePageItems(adapter.timeline?.items ?? []), [adapter.timeline?.items]);
  const timelineMarkers = useMemo(() => timelineTurnMarkers(timelineEntries), [timelineEntries]);
  const selectedToolTimelineEntry = timelineEntries.find(entry => entry.entryIndex === selectedTimelineEntry?.entryIndex);
  const revealToolMessageId = selectedToolTimelineEntry?.kind === 'message' ? selectedToolTimelineEntry.messageId : adapter.windowAnchorMessageId;
  const activeTimelineEntry = timelineEntries.find(entry => entry.entryIndex === selectedTimelineEntry?.entryIndex) ??
    timelineEntries.find(entry => entry.kind === 'message' && entry.messageId === adapter.windowAnchorMessageId) ??
    timelineEntries.at(-1);
  const activeMarker = activeTimelineEntry?.kind === 'message'
    ? timelineMarkers.find(entry => entry.kind === 'message' && entry.turnId === activeTimelineEntry.turnId)
    : activeTimelineEntry;

  const reportOperationError = useCallback((error: unknown, operation: MemeLoopChatOperation) => {
    const normalized = normalizeMemeLoopChatError(error);
    if (operation !== 'open-attachment') setLocalError(normalized);
    notifyMemeLoopObserver(
      () => adapter.onError?.(normalized, operation),
      'adapter.onError',
      operation,
      adapter.onObserverError,
    );
  }, [adapter]);

  const reportAttachmentError = useCallback((error: unknown) => {
    const normalized = error instanceof MemeLoopAttachmentValidationError ? error : normalizeMemeLoopChatError(error);
    setLocalError(normalized);
    notifyMemeLoopObserver(
      () => adapter.onError?.(normalized, 'select-attachment'),
      'adapter.onError',
      'select-attachment',
      adapter.onObserverError,
    );
  }, [adapter]);

  const releaseAllAttachmentHydration = useCallback(() => {
    for (const active of activeAttachmentHydrationReference.current.values()) active.release();
    activeAttachmentHydrationReference.current.clear();
  }, []);

  useEffect(() => {
    releaseAllAttachmentHydration();
    setAttachmentHydration(new Map());
    return () => {
      releaseAllAttachmentHydration();
    };
  }, [adapter.conversationId, adapter.loadVisibleAttachments, releaseAllAttachmentHydration]);

  useEffect(() => {
    const loader = adapter.loadVisibleAttachments;
    const targets = new Map<string, ConversationMessageListProjection>();
    if (loader) {
      for (const messageId of visibleMessageIds) {
        const message = messageById.get(messageId);
        if (message && messageNeedsVisibleAttachmentHydration(message)) targets.set(messageId, message);
      }
    }
    for (const [messageId, active] of activeAttachmentHydrationReference.current) {
      const message = targets.get(messageId);
      const key = message ? messageHydrationRevision(message, adapter.timeline?.revision) : undefined;
      if (key === active.key) continue;
      active.release();
      activeAttachmentHydrationReference.current.delete(messageId);
      setAttachmentHydration(current => {
        if (!current.has(messageId)) return current;
        const next = new Map(current);
        next.delete(messageId);
        return next;
      });
    }
    if (!loader) return;
    for (const [messageId, message] of targets) {
      const revision = messageHydrationRevision(message, adapter.timeline?.revision);
      if (activeAttachmentHydrationReference.current.has(messageId)) continue;
      const token = Symbol(messageId);
      const references = imageAttachmentReferences(message);
      const active: ActiveAttachmentHydration = { key: revision, release: () => {}, token };
      active.release = subscribeVisibleAttachmentHydration(
        loader,
        {
          message,
          identity: messageHydrationIdentity(message),
          revision,
          references,
          referencesOmitted: references.length === 0 && messageNeedsVisibleAttachmentHydration(message),
          maxCount: MEMELOOP_VISIBLE_ATTACHMENT_MAX_COUNT,
          maxBytes: MEMELOOP_VISIBLE_ATTACHMENT_MAX_BYTES,
        },
        {
          result: value => {
            if (activeAttachmentHydrationReference.current.get(messageId)?.token !== token) return;
            // React Native consumes only verified host-owned URI descriptors.
            // Byte sources remain useful to Web but are never base64 materialized.
            const uriAttachments = value?.attachments.filter(item => item.source.kind === 'uri') ?? [];
            setAttachmentHydration(current => {
              const next = new Map(current);
              if (value && (uriAttachments.length > 0 || value.files?.length)) next.set(messageId, { ...value, attachments: uriAttachments });
              else next.delete(messageId);
              return next;
            });
          },
          error: error => {
            if (activeAttachmentHydrationReference.current.get(messageId)?.token !== token) return;
            setAttachmentHydration(current => new Map(current).set(messageId, { revision, failed: true }));
            reportOperationError(error, 'load-visible-attachments');
          },
        },
      );
      activeAttachmentHydrationReference.current.set(messageId, active);
    }
  }, [adapter.loadVisibleAttachments, adapter.timeline?.revision, attachmentAttempt, messageById, reportOperationError, visibleMessageIds]);

  const onViewableItemsChanged = useCallback((input: { viewableItems?: readonly NativeViewToken[] }) => {
    const next = new Set<string>();
    for (const token of input.viewableItems ?? []) {
      if (!token.isViewable || typeof token.item?._id !== 'string') continue;
      next.add(token.item._id);
    }
    setVisibleMessageIds(next);
  }, []);

  const historyBeforeRequest = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => {
    historyBeforeRequest.current?.abort();
    historyBeforeRequest.current = undefined;
    historyGesture.current = false;
    historyScrollOffset.current = 0;
  }, [adapter.conversationId]);
  const timelineGesture = useRef(false);
  const timelineScrollOffset = useRef(0);
  const historyGesture = useRef(false);
  const historyScrollOffset = useRef(0);
  const loadHistory = useCallback((direction: 'before' | 'after') => {
    const load = direction === 'before' ? adapter.loadMoreBefore : adapter.loadMoreAfter;
    const hasMore = direction === 'before' ? adapter.hasMoreBefore : adapter.hasMoreAfter;
    if (!historyGesture.current) return;
    if (!hasMore || !load || adapter.isLoadingMoreBefore || adapter.isLoadingMoreAfter || historyBeforeRequest.current) return;
    historyGesture.current = false;
    const controller = new AbortController();
    historyBeforeRequest.current = controller;
    void Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return load(controller.signal);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) reportOperationError(error, direction === 'before' ? 'load-more-before' : 'load-more-after');
    }).finally(() => {
      if (historyBeforeRequest.current === controller) historyBeforeRequest.current = undefined;
    });
  }, [adapter, reportOperationError]);

  const runOperation = useCallback(async (
    operation: MemeLoopChatOperation,
    callback: () => Promise<void>,
  ): Promise<boolean> => {
    setLocalError(undefined);
    try {
      await callback();
      return true;
    } catch (error) {
      reportOperationError(error, operation);
      return false;
    }
  }, [reportOperationError]);

  const releaseSelectedAttachment = useCallback((attachment: NativeMemeLoopFileAttachment, reportFailure = true) => {
    if (!releaseAttachment || releasedAttachmentReference.current.has(attachment)) return;
    releasedAttachmentReference.current.add(attachment);
    void Promise.resolve().then(() => releaseAttachment(attachment)).catch((error: unknown) => {
      if (reportFailure) reportAttachmentError(error);
    });
  }, [releaseAttachment, reportAttachmentError]);
  releaseSelectedAttachmentReference.current = releaseSelectedAttachment;

  const replaceSelectedAttachment = useCallback((next: NativeMemeLoopFileAttachment | undefined, reportReleaseFailure = true) => {
    const previous = selectedAttachmentReference.current;
    selectedAttachmentReference.current = next;
    setSelectedAttachment(next);
    if (previous && previous !== next) releaseSelectedAttachment(previous, reportReleaseFailure);
  }, [releaseSelectedAttachment]);

  const abortActiveAttachmentPicker = useCallback(() => {
    const active = activeAttachmentPickerReference.current;
    if (!active) return;
    activeAttachmentPickerReference.current = undefined;
    if (!active.controller.signal.aborted) active.controller.abort(new Error('native attachment picker superseded'));
    setAttachmentPickerPending(false);
  }, []);

  const startAttachmentPicker = useCallback(() => {
    if (!pickAttachment || disabled || adapter.isLoading || sendPending) return;
    abortActiveAttachmentPicker();
    const operation: ActiveAttachmentPicker = {
      controller: new AbortController(),
      generation: attachmentSelectionGenerationReference.current,
      token: Symbol('native-attachment-picker'),
    };
    activeAttachmentPickerReference.current = operation;
    setAttachmentPickerPending(true);
    void Promise.resolve()
      .then(() => pickAttachment(Object.freeze({ conversationId: adapter.conversationId, signal: operation.controller.signal })))
      .then(value => {
        if (!value) return;
        if (
          operation.controller.signal.aborted ||
          operation.generation !== attachmentSelectionGenerationReference.current ||
          activeAttachmentPickerReference.current?.token !== operation.token
        ) {
          releaseSelectedAttachment(value, false);
          return;
        }
        try {
          validateWebFileAttachment(value, 0, attachmentPolicy);
        } catch (error) {
          releaseSelectedAttachment(value, false);
          throw error;
        }
        const next = Object.freeze({
          filename: value.filename,
          size: value.size,
          type: value.type,
          uri: value.uri,
        });
        replaceSelectedAttachment(next);
        setLocalError(undefined);
      })
      .catch((error: unknown) => {
        if (
          operation.controller.signal.aborted ||
          operation.generation !== attachmentSelectionGenerationReference.current ||
          activeAttachmentPickerReference.current?.token !== operation.token
        ) return;
        reportAttachmentError(error);
      })
      .finally(() => {
        if (activeAttachmentPickerReference.current?.token !== operation.token) return;
        activeAttachmentPickerReference.current = undefined;
        setAttachmentPickerPending(false);
      });
  }, [
    abortActiveAttachmentPicker,
    adapter.conversationId,
    adapter.isLoading,
    attachmentPolicy,
    disabled,
    pickAttachment,
    releaseSelectedAttachment,
    replaceSelectedAttachment,
    reportAttachmentError,
    sendPending,
  ]);

  const abortActiveTimelineOperation = useCallback(() => {
    const active = activeTimelineOperationReference.current;
    if (!active) return;
    activeTimelineOperationReference.current = undefined;
    if (!active.controller.signal.aborted) active.controller.abort();
  }, []);

  const runTimelineOperation = useCallback((
    operation: MemeLoopChatOperation,
    callback: (signal: AbortSignal) => Promise<void>,
  ) => {
    abortActiveTimelineOperation();
    const active: ActiveTimelineOperation = {
      controller: new AbortController(),
      generation: timelineGenerationReference.current,
      token: Symbol(operation),
    };
    activeTimelineOperationReference.current = active;
    setLocalError(undefined);
    void Promise.resolve()
      .then(() => {
        active.controller.signal.throwIfAborted();
        return callback(active.controller.signal);
      })
      .catch((error: unknown) => {
        if (
          active.controller.signal.aborted ||
          active.generation !== timelineGenerationReference.current ||
          activeTimelineOperationReference.current?.token !== active.token
        ) return;
        reportOperationError(error, operation);
      })
      .finally(() => {
        if (activeTimelineOperationReference.current?.token === active.token) {
          activeTimelineOperationReference.current = undefined;
        }
      });
  }, [abortActiveTimelineOperation, reportOperationError]);

  const loadTimelineEdge = (direction: 'before' | 'after') => {
    const timeline = adapter.timeline;
    const cursor = direction === 'before' ? timelineEntries[0]?.cursor : timelineEntries.at(-1)?.cursor;
    const load = direction === 'before' ? adapter.loadTimelineBefore : adapter.loadTimelineAfter;
    const hasMore = direction === 'before' ? timeline?.hasMoreBefore : timeline?.hasMoreAfter;
    if (
      !timelineGesture.current || activeTimelineOperationReference.current || adapter.isLoadingTimelineBefore || adapter.isLoadingTimelineAfter || !timeline || !hasMore ||
      !cursor || !load
    ) return;
    timelineGesture.current = false;
    runTimelineOperation(direction === 'before' ? 'load-timeline-before' : 'load-timeline-after', signal => load(cursor, timeline.revision, signal));
  };

  const abortActiveMessageExport = useCallback(() => {
    const active = activeMessageExportReference.current;
    if (!active) return;
    activeMessageExportReference.current = undefined;
    if (!active.controller.signal.aborted) active.controller.abort();
  }, []);

  const abortActiveDetailRequest = useCallback(() => {
    const active = activeDetailRequestReference.current;
    if (!active) return;
    activeDetailRequestReference.current = undefined;
    if (!active.controller.signal.aborted) active.controller.abort();
  }, []);

  const exportMessage = useCallback((messageId: string) => {
    if (!adapter.exportMessage) return;
    abortActiveMessageExport();
    const operation: ActiveMessageExport = {
      controller: new AbortController(),
      generation: exportGenerationReference.current,
      token: Symbol(messageId),
    };
    activeMessageExportReference.current = operation;
    void Promise.resolve()
      .then(() => {
        operation.controller.signal.throwIfAborted();
        return adapter.exportMessage!(messageId, { signal: operation.controller.signal });
      })
      .catch((error: unknown) => {
        if (
          operation.controller.signal.aborted ||
          operation.generation !== exportGenerationReference.current ||
          activeMessageExportReference.current?.token !== operation.token
        ) return;
        reportOperationError(error, 'export-message');
      })
      .finally(() => {
        if (activeMessageExportReference.current?.token === operation.token) {
          activeMessageExportReference.current = undefined;
        }
      });
  }, [abortActiveMessageExport, adapter, reportOperationError]);

  const positionTimelineSelection = useCallback(() => {
    const selectedEntry = timelineEntries.find(entry => entry.entryIndex === selectedTimelineEntry?.entryIndex);
    const targetMessageId = selectedEntry?.kind === 'message' ? selectedEntry.messageId : adapter.windowAnchorMessageId;
    if (!targetMessageId) {
      completedNavigation.current = undefined;
      return;
    }
    const completed = completedNavigation.current;
    if (completed?.conversationId === adapter.conversationId && completed.messageId === targetMessageId && completed.selection === selectedTimelineEntry) return;
    const toolNode = visibleNodes.find(node =>
      node.kind === 'tool' &&
      toolContainsMessage(node.entry, targetMessageId)
    );
    const index = messages.findIndex(message => message._id === (toolNode?.key ?? targetMessageId));
    if (index < 0) {
      const parents: string[] = [];
      const find = (nodes: readonly WorkNode[]): boolean =>
        nodes.some(node => {
          if (node.kind === 'message') return node.row.message.messageId === targetMessageId;
          if (node.kind === 'tool') {
            return toolContainsMessage(node.entry, targetMessageId);
          }
          if (find(node.children)) {
            parents.push(node.key);
            return true;
          }
          return false;
        });
      if (find(workNodes) && parents.length) {
        setExpandedWork(current => parents.every(key => current.has(key)) ? current : new Set([...current, ...parents]));
      }
      return;
    }
    const list = messageListReference.current;
    if (!list) return;
    // A selection is a navigation request, not a position to enforce on every streamed update.
    // FlatList can reject an unmeasured index through onScrollToIndexFailed below.
    completedNavigation.current = { conversationId: adapter.conversationId, messageId: targetMessageId, selection: selectedTimelineEntry };
    try {
      list.scrollToIndex({ animated: true, index, viewPosition: 0.5 });
    } catch (error) {
      completedNavigation.current = undefined;
      reportMemeLoopObserverFailure(error, 'native.scrollToIndex', undefined, adapter.onObserverError);
    }
  }, [adapter.conversationId, adapter.onObserverError, adapter.windowAnchorMessageId, messages, workNodes, visibleNodes, selectedTimelineEntry, timelineEntries]);

  useEffect(positionTimelineSelection, [positionTimelineSelection, visibleMessageIds]);

  useEffect(() => {
    timelineGenerationReference.current += 1;
    abortActiveTimelineOperation();
    exportGenerationReference.current += 1;
    abortActiveMessageExport();
    detailGenerationReference.current += 1;
    abortActiveDetailRequest();
    setDetail(undefined);
    setDetailLoading(false);
    setLocalError(undefined);
    setTimelineSelection(undefined);
    setTimelineOpen(false);
    setTimelineSeekValue('');
    setVisibleMessageIds(new Set());
    setAttachmentHydration(new Map());
    attachmentSelectionGenerationReference.current += 1;
    abortActiveAttachmentPicker();
    const previousAttachment = selectedAttachmentReference.current;
    selectedAttachmentReference.current = undefined;
    setSelectedAttachment(undefined);
    if (previousAttachment) releaseSelectedAttachmentReference.current(previousAttachment, false);
    setSendPending(false);
    return () => {
      timelineGenerationReference.current += 1;
      abortActiveTimelineOperation();
      exportGenerationReference.current += 1;
      abortActiveMessageExport();
      abortActiveDetailRequest();
      attachmentSelectionGenerationReference.current += 1;
      abortActiveAttachmentPicker();
      const attachment = selectedAttachmentReference.current;
      selectedAttachmentReference.current = undefined;
      if (attachment) releaseSelectedAttachmentReference.current(attachment, false);
    };
  }, [abortActiveAttachmentPicker, abortActiveDetailRequest, abortActiveMessageExport, abortActiveTimelineOperation, adapter.conversationId]);

  useEffect(() => {
    const residentIds = new Set(messageById.keys());
    const active = activeDetailRequestReference.current;
    if (active && !residentIds.has(active.messageId)) {
      abortActiveDetailRequest();
      setDetailLoading(false);
    }
    setDetail(current => current && residentIds.has(current.messageId) ? current : undefined);
  }, [abortActiveDetailRequest, messageById]);

  const loadDetailPage = useCallback((message: ConversationMessageListProjection, cursor?: string) => {
    if (!adapter.loadMessageDetail) return;
    const previous = detail !== undefined && detail.messageId === message.messageId ? detail : undefined;
    if (
      cursor !== undefined && (
        previous === undefined || previous.nextCursor !== cursor || !previous.seenCursors.includes(cursor)
      )
    ) return;
    detailGenerationReference.current += 1;
    const generation = detailGenerationReference.current;
    abortActiveDetailRequest();
    const request: ActiveDetailRequest = {
      controller: new AbortController(),
      generation,
      messageId: message.messageId,
      token: Symbol(message.messageId),
    };
    activeDetailRequestReference.current = request;
    setDetailLoading(true);
    setLocalError(undefined);
    void Promise.resolve().then(() =>
      adapter.loadMessageDetail!(message, {
        limit: MEMELOOP_MESSAGE_DETAIL_LIMIT,
        maxBytes: MEMELOOP_MESSAGE_DETAIL_MAX_BYTES,
        ...(cursor === undefined ? {} : { cursor }),
        signal: request.controller.signal,
      })
    ).then(payload => {
      if (
        request.generation !== detailGenerationReference.current || request.controller.signal.aborted ||
        activeDetailRequestReference.current?.token !== request.token
      ) return;
      if (payload === null && cursor !== undefined) {
        throw new TypeError('a detail continuation cannot be empty');
      }
      const page = payload === null ? null : validateMessageDetailPage(payload);
      // A reload starts a new chain. A continuation can never re-offer a
      // cursor already seen by its current chain.
      const seenCursors = cursor === undefined ? [] : previous?.seenCursors ?? [];
      const nextCursor = page?.nextCursor;
      if (nextCursor !== undefined && seenCursors.includes(nextCursor)) {
        throw new TypeError('detail continuation cursor repeated');
      }
      setDetail({
        messageId: message.messageId,
        pages: page === null ? [] : cursor === undefined ? [page.text] : [...previous!.pages, page.text],
        seenCursors: nextCursor === undefined ? seenCursors : [...seenCursors, nextCursor],
        ...(nextCursor === undefined ? {} : { nextCursor }),
        terminalTruncated: page?.truncated === true && nextCursor === undefined,
      });
      setLocalError(undefined);
    }).catch((error: unknown) => {
      if (
        request.generation !== detailGenerationReference.current || request.controller.signal.aborted ||
        activeDetailRequestReference.current?.token !== request.token
      ) return;
      reportOperationError(error, 'load-detail');
    }).finally(() => {
      if (activeDetailRequestReference.current?.token === request.token) {
        activeDetailRequestReference.current = undefined;
        setDetailLoading(false);
      }
    });
  }, [abortActiveDetailRequest, adapter, detail, reportOperationError]);

  const hasDraft = !!composerText.trim() || !!selectedAttachment;
  const canContinue = !adapter.isRunning && !hasDraft && adapter.canContinue === true && !!adapter.continueConversation;
  const stopOnly = adapter.isRunning && !hasDraft;
  const sendBlocked = disabled || adapter.isLoading || sendPending || attachmentPickerPending;
  const { modes, primary } = composerSendModes(mentions.selected.length ? { isRunning: adapter.isRunning } : adapter, labels.send ?? 'Send');
  const showMenu = hasDraft && modes.length > 1;
  useEffect(() => {
    setSendMenuOpen(false);
  }, [adapter.conversationId, adapter.isRunning, showMenu]);
  const sendDraft = useCallback(
    (text: string, sendMode = primary?.id) => {
      const generation = composerConversation.current;
      const attachment = selectedAttachmentReference.current;
      if (sendBlocked || sendingConversation.current === generation || (!text.trim() && !attachment)) return;
      sendingConversation.current = generation;
      setSendPending(true);
      void runOperation('send-message', async () => {
        if (mentions.selected.length > 0 && attachment) throw new Error('Remove attachments before delivering to a conversation inbox');
        if (await mentions.send(text)) return;
        await adapter.sendMessage({
          text,
          ...(sendMode === undefined ? {} : { sendMode }),
          ...(attachment ? { file: attachment } : {}),
        });
      }).then(sent => {
        if (composerConversation.current !== generation) return;
        setComposerText(current => current === composerText ? (sent ? '' : text) : current);
        if (sent && attachment && selectedAttachmentReference.current === attachment) {
          replaceSelectedAttachment(undefined);
        }
      }).finally(() => {
        if (sendingConversation.current === generation) sendingConversation.current = undefined;
        if (composerConversation.current === generation) setSendPending(false);
      });
    },
    [adapter, composerText, mentions.selected.length, mentions.send, primary?.id, replaceSelectedAttachment, runOperation, sendBlocked],
  );
  const submit = () => {
    if (sendBlocked) return;
    if (canContinue) void runOperation('continue-conversation', () => adapter.continueConversation!());
    else sendDraft(composerText);
  };
  const stopRun = () => void runOperation('cancel', adapter.cancel);

  const handleDelete = useCallback(
    (giftedMessage: IMessage) => {
      const turnId = findTurnId(residentMessages, giftedMessage._id);
      if (!turnId) return;
      void runOperation('delete-turn', () => adapter.deleteTurn(turnId));
    },
    [adapter, residentMessages, runOperation],
  );

  const handleTargetChange = useCallback(
    (target: AgentExecutionTarget['value']) => {
      if (!adapter.setExecutionTarget) return;
      void runOperation('set-execution-target', () => adapter.setExecutionTarget!(target, { restartCurrentTurn: adapter.isRunning }));
    },
    [adapter, runOperation],
  );

  const renderFooter = useCallback(
    (props: { currentMessage?: IMessage }) => {
      const giftedMessage = props.currentMessage;
      if (!giftedMessage) return null;
      const message = messageById.get(giftedMessage._id);
      if (!message) return null;
      const entry = attachmentHydration.get(message.messageId);
      const current = entry?.revision === messageHydrationRevision(message, adapter.timeline?.revision) ? entry : undefined;
      const hydration = current && !('failed' in current) ? current : undefined;
      const imagePreviews = hydration?.attachments.map(item => {
        if (item.source.kind !== 'uri') return null;
        return (
          <Image
            key={item.reference.contentHash}
            source={{ uri: item.source.uri }}
            accessibilityLabel={labels.attachment(item.reference.filename)}
            resizeMode='contain'
            style={{ width: '100%', height: compactLayout ? 180 : 280, marginBottom: 8, borderRadius: 8 }}
          />
        );
      });
      const attachments = (
        <>
          {!current && isAttachmentOnlyDelivery(message) && <Text style={{ color: colors.onSurfaceVariant, padding: 10 }}>{labels.attachmentAlt}</Text>}
          {imagePreviews}
          {current && 'failed' in current && (
            <View style={{ paddingHorizontal: 10 }}>
              <Text accessibilityRole='alert' style={{ color: colors.error }}>{labels.attachmentLoadFailed}</Text>
              <Pressable
                accessibilityRole='button'
                accessibilityLabel={labels.retryAttachment ?? 'Retry'}
                style={{ minHeight: 44, justifyContent: 'center' }}
                onPress={() => {
                  const active = activeAttachmentHydrationReference.current.get(message.messageId);
                  if (active?.key !== current.revision) return;
                  setLocalError(undefined);
                  active.release();
                  activeAttachmentHydrationReference.current.delete(message.messageId);
                  setAttachmentHydration(previous => {
                    const next = new Map(previous);
                    next.delete(message.messageId);
                    return next;
                  });
                  retryAttachment();
                }}
              >
                <Text style={{ color: colors.primary }}>{labels.retryAttachment ?? 'Retry'}</Text>
              </Pressable>
            </View>
          )}
          {hydration?.files && (
            <AttachmentFiles
              hydration={hydration}
              openAttachment={adapter.openAttachment}
              labels={labels}
              onOperationError={reportOperationError}
              onObserverError={adapter.onObserverError}
            >
              {({ filename, size, action, pending, failure, open }) => (
                <View testID='message-file-attachment' style={{ paddingHorizontal: 10, paddingVertical: 6, maxWidth: '100%' }}>
                  <Text style={{ color: colors.onSurface, flexShrink: 1 }}>{filename}</Text>
                  <Text style={{ color: colors.onSurfaceVariant, fontSize: 12 }}>{size}</Text>
                  {failure && <Text accessibilityRole='alert' style={{ color: colors.error }}>{failure}</Text>}
                  {open && (
                    <Pressable
                      accessibilityRole='button'
                      accessibilityLabel={`${action}: ${filename}`}
                      disabled={pending}
                      onPress={open}
                      style={{ minHeight: 44, justifyContent: 'center' }}
                    >
                      <Text style={{ color: colors.primary }}>{action}</Text>
                    </Pressable>
                  )}
                </View>
              )}
            </AttachmentFiles>
          )}
        </>
      );
      const truncationAction = resolveDisplayTruncationAction(message, {
        detail: adapter.loadMessageDetail !== undefined,
        export: adapter.exportMessage !== undefined,
      });
      if (truncationAction === 'export' && adapter.exportMessage) {
        return (
          <>
            {attachments}
            <View style={{ paddingHorizontal: 8, paddingBottom: 4 }}>
              <Pressable
                accessibilityRole='button'
                accessibilityLabel={labels.exportFullMessage}
                onPress={() => {
                  exportMessage(message.messageId);
                }}
                style={{ minHeight: 44, justifyContent: 'center' }}
              >
                <Text style={{ color: colors.primary, fontSize: 12 }}>{labels.exportFullMessage}</Text>
              </Pressable>
            </View>
          </>
        );
      }
      if (!adapter.loadMessageDetail || (!message.detailRef && truncationAction !== 'detail')) return attachments;
      const loaded = detail !== undefined && detail.messageId === message.messageId ? detail : undefined;
      const loadingThisDetail = detailLoading && activeDetailRequestReference.current?.messageId === message.messageId;
      const hasDetailText = loaded?.pages.some(page => page.length > 0) === true;
      return (
        <>
          {attachments}
          <View style={{ paddingHorizontal: 8, paddingBottom: 4 }}>
            <View style={{ flexDirection: logicalRowDirection, flexWrap: 'wrap', gap: 6, maxWidth: '100%' }}>
              <Pressable
                accessibilityRole='button'
                accessibilityLabel={loaded ? labels.reloadDetails : labels.loadDetails}
                disabled={loadingThisDetail}
                onPress={() => {
                  loadDetailPage(message);
                }}
                style={{ minHeight: 44, justifyContent: 'center', flexShrink: 1, maxWidth: '100%' }}
              >
                <Text style={{ color: colors.primary, fontSize: 12, flexShrink: 1 }}>{loaded ? labels.reloadDetails : labels.loadDetails}</Text>
              </Pressable>
              {loaded?.nextCursor !== undefined && (
                <Pressable
                  accessibilityRole='button'
                  accessibilityLabel={labels.loadMoreDetails ?? 'Load more details'}
                  disabled={loadingThisDetail}
                  onPress={() => {
                    loadDetailPage(message, loaded.nextCursor);
                  }}
                  style={{ minHeight: 44, justifyContent: 'center', flexShrink: 1, maxWidth: '100%' }}
                >
                  <Text style={{ color: colors.primary, fontSize: 12, flexShrink: 1 }}>{labels.loadMoreDetails ?? 'Load more details'}</Text>
                </Pressable>
              )}
            </View>
            {loaded && (
              <View style={{ marginTop: 4, maxWidth: '100%', minWidth: 0 }}>
                {hasDetailText
                  ? loaded.pages.map((page, index) =>
                    page.length > 0 && (
                      <Text
                        key={index}
                        style={{
                          ...(index === 0 ? {} : { marginTop: 12 }),
                          color: colors.onSurface,
                          fontSize: 12,
                          flexShrink: 1,
                          maxWidth: '100%',
                        }}
                      >
                        {page}
                      </Text>
                    )
                  )
                  : <Text style={{ color: colors.onSurface, fontSize: 12, flexShrink: 1 }}>{labels.noDetails}</Text>}
                {loaded.terminalTruncated && (
                  <Text style={{ color: colors.onSurface, fontSize: 12, marginTop: 12, flexShrink: 1 }}>
                    {labels.detailTruncated}
                  </Text>
                )}
              </View>
            )}
          </View>
        </>
      );
    },
    [adapter, attachmentHydration, colors, compactLayout, detail, detailLoading, exportMessage, labels, loadDetailPage, logicalRowDirection, messageById, reportOperationError],
  );

  const renderGiftedMessageText = useCallback((props: { currentMessage?: IMessage }) => {
    const giftedMessage = props.currentMessage;
    if (!giftedMessage) return null;
    const group = groupById.get(giftedMessage._id);
    if (group?.kind === 'tool') {
      return (
        <NativeToolCard
          entry={group.entry}
          loadMessageDetail={adapter.loadMessageDetail}
          history={adapter}
          participants={adapter.participants}
          revealMessageId={revealToolMessageId}
          onOpenToolConversation={adapter.onOpenToolConversation}
          labels={labels}
          failureLabel={genericErrorPresentation.title}
          renderPresentation={renderMessageContent ? message => renderMessageContent(message, false) : undefined}
          renderResult={message => (
            <>
              {renderMessageContent && !hasNativePresentation(message)
                ? renderMessageContent(message, false)
                : <Text selectable style={{ color: colors.onSurface }}>{message.content}</Text>}
              {resolveDisplayTruncationAction(message, { detail: adapter.loadMessageDetail !== undefined, export: adapter.exportMessage !== undefined }) === 'export' &&
                renderFooter({ currentMessage: toGiftedMessage(message, labels) })}
            </>
          )}
        />
      );
    }
    if (group) {
      return (
        <NativeWorkToggle
          label={workGroupLabel(group, labels.toolGroup, labels.completedWork, labels.loadedToolCalls ?? defaultToolWorkLabels.loadedToolCalls)}
          expanded={expandedWork.has(group.key)}
          onPress={() => {
            setExpandedWork(current => {
              const next = new Set(current);
              if (next.has(group.key)) next.delete(group.key);
              else next.add(group.key);
              return next;
            });
          }}
        />
      );
    }
    const message = messageById.get(giftedMessage._id);
    if (!message) return null;
    const presentation = resolveErrorPresentation(message) ??
      (message.role === 'error' ? genericErrorPresentation : null);
    if (presentation) {
      return (
        <View style={{ paddingHorizontal: 10, paddingVertical: 6 }}>
          <Text accessibilityRole='alert' style={{ color: colors.error, fontWeight: '600' }}>{presentation.title}</Text>
          <Text style={{ color: colors.onSurface }}>{presentation.message}</Text>
          {presentation.diagnosticId && <Text style={{ color: colors.onSurfaceVariant }}>{labels.diagnosticId(presentation.diagnosticId)}</Text>}
          {presentation.actionLabel && onErrorAction && (
            <Pressable
              accessibilityRole='button'
              accessibilityLabel={presentation.actionLabel}
              onPress={() => {
                void runOperation('configure-error', () => onErrorAction(presentation));
              }}
              style={{ minHeight: 44, justifyContent: 'center' }}
            >
              <Text style={{ color: colors.primary }}>{presentation.actionLabel}</Text>
            </Pressable>
          )}
        </View>
      );
    }
    if (isAttachmentOnlyDelivery(message) || !hasVisibleMessageBody(message, adapter.isMessageStreaming?.(message.messageId) ?? false)) return null;
    const body = (
      <View style={{ paddingHorizontal: 10, paddingVertical: 6 }}>
        {renderAssistantText && message.role === 'assistant' && !getDisplayTruncation(message)?.contentTruncated
          ? renderAssistantText(message, adapter.isMessageStreaming?.(message.messageId) ?? false)
          : renderMessageContent
          ? renderMessageContent(message, message.role === 'user' && !isIncomingConversationMessage(message))
          : <Text style={{ color: message.role === 'user' && !isIncomingConversationMessage(message) ? colors.onPrimaryContainer : colors.onSurface }}>{giftedMessage.text}</Text>}
      </View>
    );
    return body;
  }, [
    adapter.conversationId,
    adapter.editing,
    adapter.isRunning,
    disabled,
    expandedWork,
    detail,
    groupById,
    revealToolMessageId,
    colors,
    genericErrorPresentation,
    labels,
    messageById,
    onErrorAction,
    renderFooter,
    renderMessageContent,
    renderAssistantText,
    reportOperationError,
    resolveErrorPresentation,
    runOperation,
  ]);

  const bubbleTheme = useMemo(() => ({
    left: { backgroundColor: colors.surfaceVariant },
    right: { backgroundColor: colors.primaryContainer },
  }), [colors.surfaceVariant, colors.primaryContainer]);
  const bubbleTimeTheme = useMemo(() => ({
    left: { color: colors.onSurfaceVariant },
    right: { color: colors.onPrimaryContainer },
  }), [colors.onSurfaceVariant, colors.onPrimaryContainer]);
  const renderBubble = useCallback((props: { currentMessage?: IMessage }) => {
    const message = props.currentMessage ? messageById.get(props.currentMessage._id) : undefined;
    if (!message) return <Bubble {...props} wrapperStyle={bubbleTheme} timeTextStyle={bubbleTimeTheme} />;
    const hasBody = hasVisibleMessageBody(message, adapter.isMessageStreaming?.(message.messageId) ?? false);
    if (!hasBody && adapter.isMessageStreaming?.(message.messageId) && !message.reasoning && !isToolMessage(message)) return null;
    const withIdentity = (bubble: React.ReactNode) => (
      <View style={{ alignItems: message.role === 'user' && !isIncomingConversationMessage(message) ? 'flex-end' : 'flex-start', maxWidth: '100%' }}>
        {hasBody && (message.role === 'user' || message.role === 'assistant') &&
          resolveMessageParticipants(message, adapter.participants, labels).map(participant => (
            <NativeParticipantIdentity
              key={'identity:' + adapter.conversationId + ':' + message.messageId + ':' + participant.id}
              conversationId={adapter.conversationId}
              participant={participant}
              participants={adapter.participants}
              onError={reportOperationError}
              onObserverError={adapter.onObserverError}
            />
          ))}
        {bubble}
      </View>
    );
    if (message.role !== 'user' || isIncomingConversationMessage(message) || !adapter.editing) {
      const action = (icon: string, label: string, onPress: () => void, unavailable = false) => (
        <IconButton
          icon={icon}
          accessibilityLabel={label}
          disabled={unavailable}
          onPress={onPress}
        />
      );
      return withIdentity(
        <NativeMessageActions
          key={`${adapter.conversationId}:${message.messageId}`}
          messageId={message.messageId}
          closeLabel={labels.close}
          side={message.role === 'user' && !isIncomingConversationMessage(message) ? 'right' : 'left'}
          renderBubble={reveal => <Bubble {...props} wrapperStyle={bubbleTheme} timeTextStyle={bubbleTimeTheme} onPress={reveal} onLongPress={reveal} />}
          actions={
            <>
              {onCopyMessage && action('content-copy', labels.copyMessage ?? 'Copy', () => {
                void runOperation('copy-message', () => onCopyMessage(message));
              })}
              {message.role === 'assistant' && message.turnId && action('refresh', labels.retryTurn ?? 'Retry', () => {
                void runOperation('retry-turn', () => adapter.retryTurn(message.turnId));
              }, disabled || adapter.isRunning)}
            </>
          }
        />,
      );
    }
    return withIdentity(
      <NativeMessageEditor
        key={`${adapter.conversationId}:${message.messageId}`}
        messageId={message.messageId}
        adapter={adapter.editing}
        disabled={disabled || adapter.isRunning}
        labels={labels.editing}
        onError={reportOperationError}
        closeLabel={labels.close}
        copyLabel={labels.copyMessage}
        onCopy={onCopyMessage
          ? () => {
            void runOperation('copy-message', () => onCopyMessage(message));
          }
          : undefined}
        renderBubble={reveal => <Bubble {...props} wrapperStyle={bubbleTheme} timeTextStyle={bubbleTimeTheme} onPress={reveal} onLongPress={reveal} />}
      />,
    );
  }, [adapter, bubbleTheme, bubbleTimeTheme, disabled, labels, messageById, onCopyMessage, reportOperationError, runOperation]);

  const messagePresentation = useMemo(
    () => ({ renderBubble, renderGiftedMessageText, renderFooter, branches: adapter.editing?.branches }),
    [renderBubble, renderGiftedMessageText, renderFooter, adapter.editing?.branches],
  );
  const shouldUpdateMessage = useCallback(
    (previous: { extraData?: object }, next: { extraData?: object }) => previous.extraData !== next.extraData,
    [],
  );

  const displayedError = adapter.error ?? localError;
  const errorPresentation = displayedError
    ? resolveErrorPresentation(displayedError) ?? genericErrorPresentation
    : null;

  return (
    <View style={{ flex: 1, backgroundColor: colors.surface }}>
      {title && <Text style={{ color: colors.onSurface, fontSize: 18, fontWeight: '600', paddingHorizontal: 12, paddingVertical: 8 }}>{title}</Text>}
      {adapter.isRunning && <Text style={{ color: colors.onSurfaceVariant, paddingHorizontal: 12, paddingVertical: 6 }}>{labels.working}</Text>}
      <View style={{ flexDirection: logicalRowDirection, alignItems: 'center', paddingHorizontal: 8, minHeight: 48 }}>
        {adapter.executionTargets && adapter.setExecutionTarget && adapter.executionTargets.length > 1 && (
          <View style={{ flexShrink: 1, minWidth: 0 }}>
            <Menu
              visible={targetMenuOpen}
              onDismiss={() => {
                setTargetMenuOpen(false);
              }}
              anchor={
                <Button
                  icon='chevron-down'
                  style={{ minWidth: 0 }}
                  contentStyle={{ flexDirection: 'row-reverse' }}
                  onPress={() => {
                    setTargetMenuOpen(true);
                  }}
                >
                  {adapter.executionTargets.find(target => executionTargetsEqual(target.value, adapter.activeExecutionTarget))?.label ?? labels.agent}
                </Button>
              }
            >
              {adapter.executionTargets.map(target => (
                <Menu.Item
                  key={executionTargetKey(target.value)}
                  title={target.label}
                  disabled={target.disabled}
                  leadingIcon={target.value.kind === 'local' ? 'cellphone' : 'monitor'}
                  onPress={() => {
                    setTargetMenuOpen(false);
                    handleTargetChange(target.value);
                  }}
                />
              ))}
            </Menu>
          </View>
        )}
        <View style={{ flex: 1 }} />
        {adapter.timeline && activeTimelineEntry && (
          <IconButton
            icon='history'
            accessibilityLabel={`${timelineLabels.navigation}: ${timelineEntryLabel(activeMarker ?? activeTimelineEntry, adapter.timeline, timelineLabels)}`}
            onPress={() => {
              setTimelineOpen(true);
            }}
          />
        )}
        {typeof headerActions === 'function' ? headerActions({ draftText: composerText }) : headerActions}
      </View>
      {adapter.isLoading
        ? <Text style={{ color: colors.onSurface, textAlign: 'center', padding: 12 }}>{loadingMessage}</Text>
        : residentMessages.length === 0 && <Text style={{ color: colors.onSurface, textAlign: 'center', padding: 12 }}>{emptyMessage}</Text>}
      {displayedError && (
        <View accessibilityRole='alert' style={{ paddingHorizontal: 12, paddingVertical: 6 }}>
          <Text style={{ color: colors.error, fontWeight: '600' }}>{errorPresentation?.title}</Text>
          <Text style={{ color: colors.error }}>{errorPresentation?.message}</Text>
          {errorPresentation?.diagnosticId && <Text style={{ color: colors.onSurfaceVariant }}>{labels.diagnosticId(errorPresentation.diagnosticId)}</Text>}
        </View>
      )}
      {errorPresentation?.actionLabel && onErrorAction && (
        <Pressable
          accessibilityRole='button'
          accessibilityLabel={errorPresentation.actionLabel}
          onPress={() => {
            void runOperation('configure-error', () => onErrorAction(errorPresentation));
          }}
          style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 12 }}
        >
          <Text style={{ color: colors.primary }}>{errorPresentation.actionLabel}</Text>
        </Pressable>
      )}
      <GiftedChat
        messageContainerRef={messageListReference}
        messages={messages}
        text={composerText}
        onInputTextChanged={setComposerText}
        onSend={items => {
          sendDraft(items[0]?.text ?? '');
        }}
        alwaysShowSend
        renderSend={props => (
          <View style={{ flexDirection: logicalRowDirection, alignItems: 'center' }}>
            {adapter.isRunning && hasDraft && <IconButton icon='stop' accessibilityLabel={labels.stopGenerating} onPress={stopRun} />}
            <IconButton
              icon={stopOnly ? 'stop' : canContinue ? 'play' : 'send'}
              accessibilityLabel={stopOnly ? labels.stopGenerating : canContinue ? labels.continueConversation : primary?.label ?? labels.send}
              disabled={!stopOnly && (sendBlocked || (!props.text?.trim() && !selectedAttachment && !canContinue))}
              onPress={stopOnly ? stopRun : canContinue ? submit : () => props.onSend?.({ text: props.text ?? '' }, false)}
            />
            {showMenu && (
              <IconButton
                icon='chevron-up'
                accessibilityLabel={labels.sendMode}
                disabled={sendBlocked}
                onPress={() => {
                  setSendMenuOpen(true);
                }}
              />
            )}
          </View>
        )}
        renderInputToolbar={props => (
          <View>
            {renderComposerSelectors && (
              <View style={{ flexDirection: logicalRowDirection, flexWrap: 'wrap', gap: 6, paddingHorizontal: compactLayout ? 6 : 12 }}>
                {renderComposerSelectors({ disabled: sendBlocked || adapter.isRunning })}
              </View>
            )}
            {mentions.selected.map(item => (
              <Pressable
                key={item.conversationId}
                accessibilityRole='button'
                accessibilityLabel={'Remove recipient ' + item.title}
                onPress={() => {
                  mentions.remove(item.conversationId);
                }}
              >
                <Text style={{ color: colors.primary, padding: 8 }}>{'@' + item.title + ' ×'}</Text>
              </Pressable>
            ))}
            {mentions.open && (
              <View accessibilityLabel='Conversations'>
                {mentions.results.map(item => (
                  <Pressable
                    key={item.conversationId}
                    accessibilityRole='button'
                    onPress={() => {
                      setComposerText(mentions.select(item));
                    }}
                  >
                    <Text style={{ color: colors.onSurface, padding: 8 }}>{item.title + ' (' + item.conversationId + ')'}</Text>
                  </Pressable>
                ))}
                {mentions.error !== undefined && <Text>Unable to search conversations</Text>}
              </View>
            )}
            <InputToolbar {...props} containerStyle={{ backgroundColor: colors.surface, borderTopColor: colors.outline }} />
          </View>
        )}
        textInputStyle={{ color: colors.onSurface, backgroundColor: colors.surfaceVariant, borderRadius: 20, paddingHorizontal: 12 }}
        placeholderTextColor={colors.onSurfaceVariant}
        user={{ _id: 'user' }}
        placeholder={adapter.isRunning ? labels.waitingPlaceholder : placeholder}
        isTyping={adapter.isRunning}
        renderCustomView={props => {
          const message = props.currentMessage ? messageById.get(props.currentMessage._id) : undefined;
          return (
            <>
              {/* Bubble skips renderMessageText for empty text, including work groups and tool-only calls. */}
              {!props.currentMessage?.text && renderGiftedMessageText(props)}
              {message && renderFooter(props)}
            </>
          );
        }}
        renderMessageText={renderGiftedMessageText}
        renderBubble={renderBubble}
        extraData={messagePresentation}
        shouldUpdateMessage={shouldUpdateMessage}
        onDelete={handleDelete}
        textInputProps={{
          editable: !disabled && !adapter.isLoading && !sendPending,
          onSubmitEditing: submit,
        }}
        renderAvatar={null}
        renderActions={pickAttachment
          ? () =>
            renderAttachmentAction
              ? renderAttachmentAction({
                disabled: sendBlocked,
                label: selectedAttachment ? labels.replaceAttachment(selectedAttachment.filename) : labels.addAttachment,
                pick: startAttachmentPicker,
              })
              : (
                <Pressable
                  accessibilityRole='button'
                  accessibilityLabel={selectedAttachment
                    ? labels.replaceAttachment(selectedAttachment.filename)
                    : labels.addAttachment}
                  accessibilityState={{ disabled: sendBlocked }}
                  disabled={sendBlocked}
                  onPress={startAttachmentPicker}
                  style={{ minHeight: 44, minWidth: 44, alignItems: 'center', justifyContent: 'center', paddingHorizontal: compactLayout ? 6 : 10 }}
                >
                  <Text style={{ color: colors.primary, fontSize: compactLayout ? 18 : 14 }}>{compactLayout ? '+' : labels.addAttachment}</Text>
                </Pressable>
              )
          : undefined}
        renderAccessory={selectedAttachment
          ? () => (
            <View
              accessibilityLabel={labels.selectedAttachment(selectedAttachment.filename)}
              style={{
                alignItems: 'center',
                flexDirection: logicalRowDirection,
                gap: 6,
                minHeight: 44,
                paddingHorizontal: compactLayout ? 6 : 12,
              }}
            >
              <Text numberOfLines={largeText ? undefined : 1} style={{ color: colors.onSurface, flex: 1 }}>
                {labels.selectedAttachment(selectedAttachment.filename)}
              </Text>
              <Pressable
                accessibilityRole='button'
                accessibilityLabel={labels.removeAttachment(selectedAttachment.filename)}
                accessibilityState={{ disabled: attachmentPickerPending || sendPending }}
                disabled={attachmentPickerPending || sendPending}
                onPress={() => {
                  replaceSelectedAttachment(undefined);
                }}
                style={{ minHeight: 44, minWidth: 44, alignItems: 'center', justifyContent: 'center' }}
              >
                <Text style={{ color: colors.error, fontSize: 18 }}>×</Text>
              </Pressable>
            </View>
          )
          : undefined}
        handleOnScroll={event => {
          const { contentOffset, contentSize, layoutMeasurement } = event;
          const previous = historyScrollOffset.current;
          historyScrollOffset.current = contentOffset.y;
          if (contentOffset.y > previous && contentSize.height - layoutMeasurement.height - contentOffset.y < 160) loadHistory('before');
          else if (contentOffset.y < previous && contentOffset.y < 160) loadHistory('after');
        }}
        listViewProps={{
          // The list is inverted: its end is the oldest resident message.
          onScrollBeginDrag: () => {
            historyGesture.current = true;
          },
          onEndReached: () => {
            loadHistory('before');
          },
          onStartReached: () => {
            loadHistory('after');
          },
          onStartReachedThreshold: 0.25,
          onEndReachedThreshold: 0.25,
          maintainVisibleContentPosition: { minIndexForVisible: 0 },
          onViewableItemsChanged,
          viewabilityConfig: { itemVisiblePercentThreshold: 1 },
          onLayout: positionTimelineSelection,
          onContentSizeChange: positionTimelineSelection,
          onScrollToIndexFailed: ({ averageItemLength, index }) => {
            completedNavigation.current = undefined;
            messageListReference.current?.scrollToOffset({ animated: false, offset: averageItemLength * index });
          },
        }}
        inverted
        loadEarlier={adapter.hasMoreBefore}
        isLoadingEarlier={adapter.isLoadingMoreBefore}
        renderLoadEarlier={() => adapter.isLoadingMoreBefore ? <Text accessibilityRole='progressbar'>{loadingMessage}</Text> : null}
        onLoadEarlier={() => {
          loadHistory('before');
        }}
      />
      {showMenu && sendMenuOpen && (
        <Modal
          animationType='fade'
          transparent
          visible
          onRequestClose={() => {
            setSendMenuOpen(false);
          }}
        >
          <View style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: colors.backdrop }}>
            <Pressable
              accessibilityRole='button'
              accessibilityLabel={labels.close}
              onPress={() => {
                setSendMenuOpen(false);
              }}
              style={{ flex: 1 }}
            />
            <View style={{ maxHeight: '80%', backgroundColor: colors.surface, borderTopStartRadius: 16, borderTopEndRadius: 16, padding: 12 }}>
              <Text accessibilityRole='header' style={{ color: colors.onSurfaceVariant, padding: 8 }}>{labels.sendMode}</Text>
              <ScrollView keyboardShouldPersistTaps='handled'>
                {modes.map(mode => (
                  <Pressable
                    key={mode.id}
                    accessibilityRole='button'
                    accessibilityLabel={mode.label}
                    accessibilityHint={mode.description}
                    accessibilityState={{ selected: mode.id === primary?.id, disabled: sendBlocked }}
                    disabled={sendBlocked}
                    onPress={() => {
                      setSendMenuOpen(false);
                      sendDraft(composerText, mode.id);
                    }}
                    style={{ minHeight: 48, padding: 10, flexDirection: logicalRowDirection, alignItems: 'center' }}
                  >
                    <Text style={{ width: 28, color: colors.primary }}>{mode.id === primary?.id ? '✓' : ''}</Text>
                    <View style={{ flex: 1 }}>
                      <Text style={{ color: colors.onSurface }}>{mode.label}</Text>
                      {mode.description && <Text style={{ color: colors.onSurfaceVariant }}>{mode.description}</Text>}
                    </View>
                  </Pressable>
                ))}
              </ScrollView>
            </View>
          </View>
        </Modal>
      )}
      {(adapter.pendingNewMessageCount ?? 0) > 0 && adapter.jumpToLatest && (
        <Pressable
          accessibilityRole='button'
          accessibilityLabel={timelineLabels.newMessages(adapter.pendingNewMessageCount!)}
          accessibilityHint={timelineLabels.backToLatest}
          onPress={() => {
            void runOperation('jump-to-latest', async () => {
              historyBeforeRequest.current?.abort();
              const controller = new AbortController();
              historyBeforeRequest.current = controller;
              historyGesture.current = false;
              try {
                await adapter.jumpToLatest!(controller.signal);
                if (!controller.signal.aborted) messageListReference.current?.scrollToOffset({ animated: false, offset: 0 });
              } finally {
                if (historyBeforeRequest.current === controller) historyBeforeRequest.current = undefined;
              }
            });
          }}
          style={{ alignSelf: 'center', minHeight: 44, justifyContent: 'center', paddingHorizontal: 12 }}
        >
          <Text style={{ color: colors.primary }}>{timelineLabels.newMessages(adapter.pendingNewMessageCount!)}</Text>
        </Pressable>
      )}
      {adapter.timeline && activeTimelineEntry && (
        <>
          <Modal
            animationType='fade'
            transparent
            visible={timelineOpen}
            onRequestClose={() => {
              setTimelineOpen(false);
            }}
          >
            <View style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: colors.backdrop }}>
              <Pressable
                accessibilityRole='button'
                accessibilityLabel={labels.close}
                onPress={() => {
                  setTimelineOpen(false);
                }}
                style={{ flex: 1 }}
              />
              <View
                style={{
                  maxHeight: compactLayout ? '85%' : '70%',
                  backgroundColor: colors.surface,
                  borderTopStartRadius: 16,
                  borderTopEndRadius: 16,
                  padding: compactLayout ? 8 : 12,
                }}
              >
                <Text style={{ color: colors.onSurface, fontSize: 16, fontWeight: '600', paddingBottom: 8 }}>{timelineLabels.navigation}</Text>
                {adapter.loadTimelineAround && adapter.timeline.totalEntries > 1 && (
                  <View style={{ flexDirection: logicalRowDirection, flexWrap: compactLayout ? 'wrap' : 'nowrap', minHeight: 44, alignItems: 'center', gap: 8 }}>
                    <TextInput
                      accessibilityLabel={timelineLabels.seek}
                      keyboardType='number-pad'
                      value={timelineSeekValue}
                      onChangeText={setTimelineSeekValue}
                      placeholder={`1-${adapter.timeline.totalEntries}`}
                      style={{
                        flexGrow: 1,
                        flexBasis: compactLayout ? '70%' : 0,
                        minHeight: 44,
                        color: colors.onSurface,
                        borderWidth: 1,
                        borderColor: colors.outline,
                        borderRadius: 8,
                        paddingHorizontal: 8,
                      }}
                    />
                    <Pressable
                      accessibilityRole='button'
                      accessibilityLabel={timelineLabels.seek}
                      onPress={() => {
                        const requested = Number(timelineSeekValue);
                        if (!Number.isFinite(requested)) {
                          return;
                        }
                        const entryIndex = Math.max(0, Math.min(adapter.timeline!.totalEntries - 1, Math.trunc(requested) - 1));
                        runTimelineOperation('load-timeline-around', signal =>
                          adapter.loadTimelineAround!(entryIndex, adapter.timeline!.revision, signal));
                      }}
                      style={{ minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
                    >
                      <Text style={{ color: colors.primary }}>{timelineLabels.seek}</Text>
                    </Pressable>
                  </View>
                )}
                <FlatList
                  data={timelineMarkers}
                  keyExtractor={entry => entry.cursor}
                  maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
                  onScrollBeginDrag={() => {
                    timelineGesture.current = true;
                  }}
                  onStartReached={() => {
                    loadTimelineEdge('before');
                  }}
                  onEndReached={() => {
                    loadTimelineEdge('after');
                  }}
                  onScroll={event => {
                    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
                    const previous = timelineScrollOffset.current;
                    timelineScrollOffset.current = contentOffset.y;
                    if (contentOffset.y < previous && contentOffset.y < 160) loadTimelineEdge('before');
                    else if (contentOffset.y > previous && contentSize.height - layoutMeasurement.height - contentOffset.y < 160) loadTimelineEdge('after');
                  }}
                  renderItem={({ item: entry }) => (
                    <Pressable
                      accessibilityRole='button'
                      accessibilityLabel={[
                        timelineEntryLabel(entry, adapter.timeline!, timelineLabels),
                        labels.timelineTimestamp(entry.timestamp),
                        timelineTurnPreview(entry),
                      ].filter(Boolean).join('. ')}
                      accessibilityState={{ selected: activeMarker?.entryIndex === entry.entryIndex }}
                      onPress={() => {
                        setTimelineSelection({ conversationId: adapter.conversationId, entryIndex: entry.entryIndex });
                        setTimelineOpen(false);
                        if (entry.kind === 'message' && adapter.loadAround) {
                          runTimelineOperation('load-around', signal => adapter.loadAround!(entry.messageId, entry.turnId, entry.cursor, adapter.timeline!.revision, signal));
                        } else if (entry.kind === 'compaction' && adapter.loadAroundTimelineEntry) {
                          runTimelineOperation(
                            'load-around-timeline-entry',
                            signal => adapter.loadAroundTimelineEntry!(entry.entryId, entry.cursor, adapter.timeline!.revision, signal),
                          );
                        }
                      }}
                      style={{
                        minHeight: 44,
                        paddingHorizontal: 8,
                        paddingVertical: 6,
                        borderRadius: 8,
                        backgroundColor: activeMarker?.entryIndex === entry.entryIndex ? colors.primaryContainer : colors.surface,
                      }}
                    >
                      <Text style={{ color: activeMarker?.entryIndex === entry.entryIndex ? colors.onPrimaryContainer : colors.onSurface, fontSize: 12, fontWeight: '600' }}>
                        {timelineEntryLabel(entry, adapter.timeline!, timelineLabels)}
                      </Text>
                      <Text style={{ color: colors.onSurfaceVariant, fontSize: 11 }}>
                        {labels.timelineTimestamp(entry.timestamp)}
                      </Text>
                      {!!timelineTurnPreview(entry) && (
                        <Text numberOfLines={largeText ? undefined : 2} style={{ color: colors.onSurface, fontSize: 12 }}>{timelineTurnPreview(entry)}</Text>
                      )}
                    </Pressable>
                  )}
                />
              </View>
            </View>
          </Modal>
        </>
      )}
    </View>
  );
}

function executionTargetsEqual(
  left: AgentExecutionTarget['value'],
  right: AgentExecutionTarget['value'] | undefined,
): boolean {
  if (!right || left.kind !== right.kind) return false;
  return left.kind === 'local' || (right.kind === 'remote' && left.peerId === right.peerId);
}

function executionTargetKey(target: AgentExecutionTarget['value']): string {
  return target.kind === 'local' ? 'local' : target.peerId;
}
