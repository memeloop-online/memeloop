/**
 * NativeAgentChatView — React Native chat surface for MemeLoop adapters.
 *
 * Built on react-native-gifted-chat so we don't re-implement message bubbles,
 * composer, avatars, typing indicators or scroll behaviour.
 */

import type { ConversationMessageListProjection } from 'memeloop';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
// Optional peer resolved by React Native hosts and shimmed for package builds.

import { FlatList, I18nManager, Image, Modal, Pressable, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { Bubble, GiftedChat, type IMessage, InputToolbar, Send, type User } from 'react-native-gifted-chat';
import { Button, IconButton, Menu, useTheme } from 'react-native-paper';

import { type MemeLoopAttachmentPolicy, MemeLoopAttachmentValidationError, type MemeLoopFileAttachment, validateWebFileAttachment } from '../chat/attachmentValidation.js';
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
import { boundedResidentMessages } from '../chat/residentWindow.js';
import { buildWorkDisclosure, containsOnlyTools, type WorkNode } from '../chat/thread/workDisclosureModel.js';
import { boundedTimelinePageItems } from '../chat/timelineSampling.js';
import {
  imageAttachmentReferences,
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
import { NativeToolCard, NativeWorkToggle, visibleWorkNodes, workNodeTimestamp } from './workDisclosure.js';

export interface NativeAgentChatViewProps {
  adapter: NativeMemeLoopChatAdapter;
  title?: string;
  headerActions?: React.ReactNode;
  placeholder?: string;
  emptyMessage?: string;
  loadingMessage?: string;
  disabled?: boolean;
  renderMessageContent?: (message: ConversationMessageListProjection, isUser: boolean) => React.ReactNode;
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

function toGiftedMessage(message: ConversationMessageListProjection, labels: NativeAgentChatLabels): IMessage {
  const isUser = message.role === 'user';
  const truncation = getDisplayTruncation(message);
  return {
    _id: message.messageId,
    text: truncation?.contentTruncated
      ? `${message.content}\n\n${labels.truncatedMessage(truncation.originalCharacterCount)}`
      : message.content,
    createdAt: message.timestamp,
    user: {
      _id: isUser ? 'user' : 'agent',
      name: isUser ? labels.user : labels.agent,
    } satisfies User,
  };
}

interface ActiveAttachmentHydration {
  key: string;
  release: () => void;
  token: symbol;
}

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
  placeholder = 'Type a message...',
  emptyMessage = 'Start a conversation',
  loadingMessage = 'Loading conversation',
  disabled = false,
  renderMessageContent,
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
  const [detail, setDetail] = useState<LoadedDetail | undefined>(undefined);
  const [detailLoading, setDetailLoading] = useState(false);
  const [localError, setLocalError] = useState<Error | undefined>(undefined);
  const [timelineSelection, setTimelineSelection] = useState<TimelineSelection | undefined>(undefined);
  const selectedTimelineEntry = timelineSelection?.conversationId === adapter.conversationId ? timelineSelection : undefined;
  const [timelineSeekValue, setTimelineSeekValue] = useState('');
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [targetMenuOpen, setTargetMenuOpen] = useState(false);
  const [visibleMessageIds, setVisibleMessageIds] = useState<ReadonlySet<string>>(() => new Set());
  const [attachmentHydration, setAttachmentHydration] = useState<ReadonlyMap<string, MemeLoopVisibleAttachmentHydrationResult>>(() => new Map());
  const [selectedAttachment, setSelectedAttachment] = useState<NativeMemeLoopFileAttachment | undefined>(undefined);
  const [attachmentPickerPending, setAttachmentPickerPending] = useState(false);
  const [sendPending, setSendPending] = useState(false);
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
      hasMoreAfter: adapter.hasMoreAfter ?? false,
    }), [residentMessages, adapter.isRunning, adapter.hasMoreAfter]);
  const visibleNodes = useMemo(() => visibleWorkNodes(workNodes, expandedWork), [workNodes, expandedWork]);
  const groupById = useMemo(() => new Map(visibleNodes.filter(node => node.kind !== 'message').map(node => [node.key, node])), [visibleNodes]);
  const messages = useMemo(() =>
    visibleNodes.map(node =>
      node.kind === 'message'
        ? toGiftedMessage(node.row.message, labels)
        : { _id: node.key, text: '', createdAt: workNodeTimestamp(node), user: { _id: 'agent', name: labels.agent } }
    ).reverse(), [visibleNodes, labels]);
  const messageById = useMemo(() => new Map(residentMessages.map(message => [message.messageId, message])), [residentMessages]);
  const timelineEntries = useMemo(() => boundedTimelinePageItems(adapter.timeline?.items ?? []), [adapter.timeline?.items]);
  const activeTimelineEntry = timelineEntries.find(entry => entry.entryIndex === selectedTimelineEntry?.entryIndex) ??
    timelineEntries.find(entry => entry.kind === 'message' && entry.messageId === adapter.windowAnchorMessageId) ??
    timelineEntries.at(-1);

  const reportOperationError = useCallback((error: unknown, operation: MemeLoopChatOperation) => {
    const normalized = normalizeMemeLoopChatError(error);
    setLocalError(normalized);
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
              if (value && uriAttachments.length > 0) next.set(messageId, { ...value, attachments: uriAttachments });
              else next.delete(messageId);
              return next;
            });
          },
          error: error => {
            if (activeAttachmentHydrationReference.current.get(messageId)?.token !== token) return;
            reportOperationError(error, 'load-visible-attachments');
          },
        },
      );
      activeAttachmentHydrationReference.current.set(messageId, active);
    }
  }, [adapter.loadVisibleAttachments, adapter.timeline?.revision, messageById, reportOperationError, visibleMessageIds]);

  const onViewableItemsChanged = useCallback((input: { viewableItems?: readonly NativeViewToken[] }) => {
    const next = new Set<string>();
    for (const token of input.viewableItems ?? []) {
      if (!token.isViewable || typeof token.item?._id !== 'string') continue;
      next.add(token.item._id);
    }
    setVisibleMessageIds(next);
  }, []);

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
    if (!pickAttachment || disabled || adapter.isLoading || adapter.isRunning || sendPending) return;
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
    adapter.isRunning,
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
      (node.entry.call?.row.message.messageId === targetMessageId || node.entry.results.some(({ row }) => row.message.messageId === targetMessageId))
    );
    const index = messages.findIndex(message => message._id === (toolNode?.key ?? targetMessageId));
    if (index < 0) {
      const parents: string[] = [];
      const find = (nodes: readonly WorkNode[]): boolean =>
        nodes.some(node => {
          if (node.kind === 'message') return node.row.message.messageId === targetMessageId;
          if (node.kind === 'tool') {
            return node.entry.call?.row.message.messageId === targetMessageId ||
              node.entry.results.some(({ row }) => row.message.messageId === targetMessageId);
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

  const handleSend = useCallback(
    (giftedMessages: IMessage[]) => {
      const text = giftedMessages[0]?.text ?? '';
      const attachment = selectedAttachmentReference.current;
      if (!text.trim() && !attachment) return;
      setSendPending(true);
      void runOperation('send-message', () =>
        adapter.sendMessage({
          text,
          ...(attachment ? { file: attachment } : {}),
        })).then(sent => {
          if (sent && attachment && selectedAttachmentReference.current === attachment) {
            replaceSelectedAttachment(undefined);
          }
        }).finally(() => {
          setSendPending(false);
        });
    },
    [adapter, replaceSelectedAttachment, runOperation],
  );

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
      const imagePreviews = attachmentHydration.get(message.messageId)?.attachments.map(item => {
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
      const truncationAction = resolveDisplayTruncationAction(message, {
        detail: adapter.loadMessageDetail !== undefined,
        export: adapter.exportMessage !== undefined,
      });
      if (truncationAction === 'export' && adapter.exportMessage) {
        return (
          <>
            {imagePreviews}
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
      if (!adapter.loadMessageDetail || (!message.detailRef && truncationAction !== 'detail')) return imagePreviews;
      const loaded = detail !== undefined && detail.messageId === message.messageId ? detail : undefined;
      const loadingThisDetail = detailLoading && activeDetailRequestReference.current?.messageId === message.messageId;
      const hasDetailText = loaded?.pages.some(page => page.length > 0) === true;
      return (
        <>
          {imagePreviews}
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
    [adapter, attachmentHydration, colors.onSurface, colors.primary, compactLayout, detail, detailLoading, exportMessage, labels, loadDetailPage, logicalRowDirection, messageById],
  );

  const renderGiftedMessageText = useCallback((props: { currentMessage?: IMessage }) => {
    const giftedMessage = props.currentMessage;
    if (!giftedMessage) return null;
    const group = groupById.get(giftedMessage._id);
    if (group?.kind === 'tool') {
      return (
        <NativeToolCard
          entry={group.entry}
          labels={labels}
          failureLabel={genericErrorPresentation.title}
          renderResult={message => (
            <>
              {detail?.messageId === message.messageId && detail.pages.some(page => page.length > 0)
                ? null
                : renderMessageContent
                ? renderMessageContent(message, false)
                : <Text style={{ color: colors.onSurface }}>{message.content}</Text>}
              {getDisplayTruncation(message)?.contentTruncated && renderFooter({ currentMessage: toGiftedMessage(message, labels) })}
            </>
          )}
        />
      );
    }
    if (group) {
      return (
        <NativeWorkToggle
          label={containsOnlyTools(group) ? labels.toolGroup(group.steps) : labels.completedWork(group.steps)}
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
    const body = (
      <View style={{ paddingHorizontal: 10, paddingVertical: 6 }}>
        {renderMessageContent
          ? renderMessageContent(message, message.role === 'user')
          : <Text style={{ color: message.role === 'user' ? colors.onPrimaryContainer : colors.onSurface }}>{giftedMessage.text}</Text>}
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
    colors,
    genericErrorPresentation,
    labels,
    messageById,
    onErrorAction,
    renderFooter,
    renderMessageContent,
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
    if (message.role !== 'user' || !adapter.editing) {
      const action = (icon: string, label: string, onPress: () => void, unavailable = false) => (
        <IconButton
          icon={icon}
          accessibilityLabel={label}
          disabled={unavailable}
          onPress={onPress}
        />
      );
      return (
        <NativeMessageActions
          key={`${adapter.conversationId}:${message.messageId}`}
          messageId={message.messageId}
          closeLabel={labels.close}
          side={message.role === 'user' ? 'right' : 'left'}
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
        />
      );
    }
    return (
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
      />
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
            accessibilityLabel={`${timelineLabels.navigation}: ${
              activeTimelineEntry.kind === 'compaction'
                ? timelineLabels.compacted(activeTimelineEntry.compactedMessageCount)
                : timelineLabels.message(activeTimelineEntry.entryIndex + 1, adapter.timeline.totalEntries, activeTimelineEntry.role)
            }`}
            onPress={() => {
              setTimelineOpen(true);
            }}
          />
        )}
        {headerActions}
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
        onSend={handleSend}
        renderSend={props => <Send {...props} label={labels.send} textStyle={{ color: colors.primary }} sendButtonProps={{ accessibilityLabel: labels.send }} />}
        renderInputToolbar={props => <InputToolbar {...props} containerStyle={{ backgroundColor: colors.surface, borderTopColor: colors.outline }} />}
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
        }}
        renderAvatar={null}
        renderActions={pickAttachment
          ? () => (
            <Pressable
              accessibilityRole='button'
              accessibilityLabel={selectedAttachment
                ? labels.replaceAttachment(selectedAttachment.filename)
                : labels.addAttachment}
              accessibilityState={{ disabled: disabled || adapter.isLoading || adapter.isRunning || attachmentPickerPending || sendPending }}
              disabled={disabled || adapter.isLoading || adapter.isRunning || attachmentPickerPending || sendPending}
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
        listViewProps={{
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
        loadEarlierLabel={timelineLabels.loadEarlier}
        onLoadEarlier={() => {
          if (adapter.loadMoreBefore) void runOperation('load-more-before', adapter.loadMoreBefore);
        }}
      />
      {adapter.hasMoreAfter && adapter.loadMoreAfter && (
        <Pressable
          accessibilityRole='button'
          accessibilityLabel={timelineLabels.loadLater}
          disabled={adapter.isLoadingMoreAfter}
          onPress={() => {
            void runOperation('load-more-after', adapter.loadMoreAfter!);
          }}
          style={{ alignSelf: 'center', minHeight: 44, justifyContent: 'center', paddingHorizontal: 12, paddingVertical: 8 }}
        >
          <Text style={{ color: colors.primary }}>{timelineLabels.loadLater}</Text>
        </Pressable>
      )}
      {(adapter.pendingNewMessageCount ?? 0) > 0 && adapter.jumpToLatest && (
        <Pressable
          accessibilityRole='button'
          accessibilityLabel={timelineLabels.newMessages(adapter.pendingNewMessageCount ?? 0)}
          onPress={() => {
            void runOperation('jump-to-latest', adapter.jumpToLatest!);
          }}
          style={{ alignSelf: 'center', minHeight: 44, justifyContent: 'center', paddingHorizontal: 12 }}
        >
          <Text style={{ color: colors.primary }}>{timelineLabels.newMessages(adapter.pendingNewMessageCount ?? 0)}</Text>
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
                  data={timelineEntries}
                  keyExtractor={entry => entry.cursor}
                  ListHeaderComponent={adapter.timeline.hasMoreBefore && adapter.loadTimelineBefore
                    ? (
                      <Pressable
                        accessibilityRole='button'
                        accessibilityLabel={timelineLabels.loadEarlier}
                        disabled={adapter.isLoadingTimelineBefore}
                        onPress={() => {
                          const cursor = timelineEntries[0]?.cursor;
                          if (cursor) runTimelineOperation('load-timeline-before', signal => adapter.loadTimelineBefore!(cursor, adapter.timeline!.revision, signal));
                        }}
                        style={{ minHeight: 44, justifyContent: 'center', alignItems: 'center' }}
                      >
                        <Text style={{ color: colors.primary }}>{timelineLabels.loadEarlier}</Text>
                      </Pressable>
                    )
                    : undefined}
                  ListFooterComponent={adapter.timeline.hasMoreAfter && adapter.loadTimelineAfter
                    ? (
                      <Pressable
                        accessibilityRole='button'
                        accessibilityLabel={timelineLabels.loadLater}
                        disabled={adapter.isLoadingTimelineAfter}
                        onPress={() => {
                          const cursor = timelineEntries.at(-1)?.cursor;
                          if (cursor) runTimelineOperation('load-timeline-after', signal => adapter.loadTimelineAfter!(cursor, adapter.timeline!.revision, signal));
                        }}
                        style={{ minHeight: 44, justifyContent: 'center', alignItems: 'center' }}
                      >
                        <Text style={{ color: colors.primary }}>{timelineLabels.loadLater}</Text>
                      </Pressable>
                    )
                    : undefined}
                  renderItem={({ item: entry }) => (
                    <Pressable
                      accessibilityRole='button'
                      accessibilityLabel={entry.kind === 'compaction'
                        ? `${timelineLabels.compacted(entry.compactedMessageCount)}. ${labels.timelineTimestamp(entry.timestamp)}. ${entry.summaryPreview}`
                        : [
                          timelineLabels.message(entry.entryIndex + 1, adapter.timeline!.totalEntries, entry.role),
                          labels.timelineTimestamp(entry.timestamp),
                          `${entry.actorLabel}: ${entry.preview}`,
                        ].filter(Boolean).join('. ')}
                      accessibilityState={{ selected: activeTimelineEntry.entryIndex === entry.entryIndex }}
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
                        backgroundColor: activeTimelineEntry.entryIndex === entry.entryIndex ? colors.primaryContainer : colors.surface,
                      }}
                    >
                      <Text style={{ color: activeTimelineEntry.entryIndex === entry.entryIndex ? colors.onPrimaryContainer : colors.onSurface, fontSize: 12, fontWeight: '600' }}>
                        {entry.kind === 'compaction'
                          ? timelineLabels.compacted(entry.compactedMessageCount)
                          : timelineLabels.message(entry.entryIndex + 1, adapter.timeline!.totalEntries, entry.role)}
                      </Text>
                      <Text style={{ color: colors.onSurfaceVariant, fontSize: 11 }}>
                        {labels.timelineTimestamp(entry.timestamp)}
                      </Text>
                      <Text numberOfLines={largeText ? undefined : 2} style={{ color: colors.onSurface, fontSize: 12 }}>
                        {entry.kind === 'compaction' ? entry.summaryPreview : `${entry.actorLabel}: ${entry.preview}`}
                      </Text>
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
