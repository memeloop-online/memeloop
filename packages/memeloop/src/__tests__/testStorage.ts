import { vi } from 'vitest';

import { type ChatMessage, type ConversationEvent, type ConversationEventDraft, conversationEventToMessage, normalizeCanonicalConversationEvent } from '../conversation/index.js';
import { canonicalJsonBytes } from '../encoding/canonicalJson.js';
import {
  buildConversationFullContentMessagePage,
  buildConversationMessagePage,
  buildConversationMessageWindowAround,
  buildConversationTimelinePage,
} from '../storage/conversationPaging.js';
import type {
  FullAgentStorage,
  GetConversationEventPageOptions,
  GetConversationListPageOptions,
  GetConversationMessageWindowAroundOptions,
  GetConversationTimelinePageOptions,
  GetFullContentMessagePageOptions,
  GetMessagePageOptions,
  MessageVersionFrontierCursor,
} from '../storage/ports.js';
import type { ConversationMeta } from '../sync/protocol.js';

export interface TestStorageState {
  conversations: Map<string, ConversationMeta>;
  events: ConversationEvent[];
  messages: ChatMessage[];
}

export interface TestStorage extends FullAgentStorage {
  readonly state: TestStorageState;
}

/**
 * Strict v2 event-store fixture shared by runtime/loop tests.
 *
 * This deliberately exposes no appendMessage compatibility shim: tests append
 * through the same causal event API as production hosts.
 */
export function createTestStorage(
  initial?: Partial<TestStorageState>,
  overrides: Partial<FullAgentStorage> = {},
): TestStorage {
  const state: TestStorageState = {
    conversations: initial?.conversations ?? new Map<string, ConversationMeta>(),
    events: initial?.events ?? [],
    messages: initial?.messages ?? [],
  };

  const projectEvent = (event: ConversationEvent): void => {
    if (event.kind === 'message') {
      const message = conversationEventToMessage(event);
      state.messages.push(message);
      const previous = state.conversations.get(event.conversationId);
      state.conversations.set(event.conversationId, {
        conversationId: event.conversationId,
        title: previous?.title ?? '',
        lastMessagePreview: message.content,
        lastMessageTimestamp: message.timestamp,
        messageCount: (previous?.messageCount ?? 0) + 1,
        originNodeId: previous?.originNodeId ?? event.originNodeId,
        originClock: Math.max(previous?.originClock ?? 0, event.lamportClock),
        definitionId: previous?.definitionId ?? '',
        ...(previous?.disabledTools !== undefined && { disabledTools: previous.disabledTools }),
        ...(previous?.resources !== undefined && { resources: previous.resources }),
        instanceDelta: previous?.instanceDelta,
        executionPeerId: previous?.executionPeerId,
        ...(previous?.avatar === undefined ? {} : { avatar: previous.avatar }),
        isUserInitiated: previous?.isUserInitiated ?? message.role === 'user',
        sourceChannel: previous?.sourceChannel,
      });
      return;
    }
    if (event.kind === 'metadataPatch') {
      const previous = state.conversations.get(event.conversationId);
      // Match the hosts' per-field (Lamport, origin, event ID) order, even on relay replay.
      const superseded = (field: 'disabledTools' | 'resources') =>
        state.events.some(other => {
          if (other.kind !== 'metadataPatch' || other.conversationId !== event.conversationId || other.patch[field] === undefined) return false;
          if (other.lamportClock !== event.lamportClock) return other.lamportClock > event.lamportClock;
          if (other.originNodeId !== event.originNodeId) return other.originNodeId > event.originNodeId;
          return other.eventId > event.eventId;
        });
      const disabledTools = event.patch.disabledTools === undefined || superseded('disabledTools') ? previous?.disabledTools : [...event.patch.disabledTools];
      const resources = event.patch.resources === undefined || superseded('resources') ? previous?.resources : event.patch.resources;
      const sourceChannel = event.patch.sourceChannel === null
        ? undefined
        : event.patch.sourceChannel ?? previous?.sourceChannel;
      state.conversations.set(event.conversationId, {
        conversationId: event.conversationId,
        title: event.patch.title ?? previous?.title ?? '',
        ...(event.patch.avatar === undefined ? previous?.avatar === undefined ? {} : { avatar: previous.avatar } : { avatar: event.patch.avatar }),
        lastMessagePreview: previous?.lastMessagePreview ?? '',
        lastMessageTimestamp: previous?.lastMessageTimestamp ?? event.timestamp,
        messageCount: previous?.messageCount ?? 0,
        originNodeId: event.originNodeId,
        originClock: Math.max(previous?.originClock ?? 0, event.lamportClock),
        definitionId: event.patch.definitionId ?? previous?.definitionId ?? '',
        ...(disabledTools !== undefined && { disabledTools }),
        ...(resources !== undefined && { resources }),
        instanceDelta: event.patch.instanceDelta ?? previous?.instanceDelta,
        executionPeerId: event.patch.executionPeerId ?? previous?.executionPeerId,
        isUserInitiated: event.patch.isUserInitiated ?? previous?.isUserInitiated ?? false,
        sourceChannel,
      });
      return;
    }
    if (event.kind === 'tombstone') {
      const removed = state.messages.filter(message => message.conversationId === event.conversationId && message.turnId === event.targetTurnId);
      state.messages.splice(
        0,
        state.messages.length,
        ...state.messages.filter(message => message.conversationId !== event.conversationId || message.turnId !== event.targetTurnId),
      );
      const previous = state.conversations.get(event.conversationId);
      if (previous && removed.length > 0) {
        state.conversations.set(event.conversationId, {
          ...previous,
          messageCount: Math.max(0, previous.messageCount - removed.length),
          originClock: Math.max(previous.originClock, event.lamportClock),
        });
      }
    }
  };

  const appendLocalEvent = vi.fn(async (draft: ConversationEventDraft): Promise<ConversationEvent> => {
    const existing = state.events.find(event => event.eventId === draft.eventId);
    if (existing) {
      const candidate = normalizeCanonicalConversationEvent({
        ...draft,
        originSequence: existing.originSequence,
        lamportClock: existing.lamportClock,
      });
      const existingBytes = canonicalJsonBytes(existing);
      const candidateBytes = canonicalJsonBytes(candidate);
      if (
        existingBytes.byteLength !== candidateBytes.byteLength ||
        existingBytes.some((byte, index) => byte !== candidateBytes[index])
      ) throw new Error(`local eventId ${draft.eventId} already exists with a different payload`);
      return existing;
    }
    const sameOrigin = state.events.filter(event => event.conversationId === draft.conversationId && event.originNodeId === draft.originNodeId);
    const sameConversation = state.events.filter(event => event.conversationId === draft.conversationId);
    const event = {
      ...draft,
      originSequence: Math.max(0, ...sameOrigin.map(item => item.originSequence)) + 1,
      lamportClock: Math.max(0, ...sameConversation.map(item => item.lamportClock)) + 1,
    } as ConversationEvent;
    state.events.push(event);
    projectEvent(event);
    return event;
  });

  const appendLocalEventsAtomic = vi.fn(async (
    drafts: readonly ConversationEventDraft[],
  ): Promise<ConversationEvent[]> => {
    const eventSnapshot = [...state.events];
    const messageSnapshot = [...state.messages];
    const conversationSnapshot = new Map(state.conversations);
    try {
      const result: ConversationEvent[] = [];
      for (const draft of drafts) result.push(await appendLocalEvent(draft));
      return result;
    } catch (error) {
      state.events.splice(0, state.events.length, ...eventSnapshot);
      state.messages.splice(0, state.messages.length, ...messageSnapshot);
      state.conversations.clear();
      for (const [id, meta] of conversationSnapshot) state.conversations.set(id, meta);
      throw error;
    }
  });

  const storage: FullAgentStorage = {
    listConversationsPage: vi.fn(async (options: GetConversationListPageOptions) => {
      const revision = `test-conversations:${state.conversations.size}`;
      if (options.expectedRevision !== undefined && options.expectedRevision !== revision) {
        return { reset: true as const, revision };
      }
      const query = options.query;
      const all = [...state.conversations.values()]
        .filter(meta => query?.definitionId === undefined || meta.definitionId === query.definitionId)
        .filter(meta =>
          query?.sourceChannelId === undefined ||
          meta.sourceChannel?.channelId === query.sourceChannelId
        )
        .filter(meta => query?.isUserInitiated === undefined || meta.isUserInitiated === query.isUserInitiated)
        .sort((left, right) =>
          right.lastMessageTimestamp - left.lastMessageTimestamp ||
          left.conversationId.localeCompare(right.conversationId)
        );
      const cursor = (meta: ConversationMeta) => `test-conversation:${encodeURIComponent(meta.conversationId)}:${meta.lastMessageTimestamp}`;
      let start = 0;
      if (options.beforeCursor !== undefined) {
        const index = all.findIndex(meta => cursor(meta) === options.beforeCursor);
        if (index < 0) return { reset: true as const, revision };
        start = index + 1;
      } else if (options.afterCursor !== undefined) {
        const index = all.findIndex(meta => cursor(meta) === options.afterCursor);
        if (index < 0) return { reset: true as const, revision };
        start = Math.max(0, index - options.limit);
      }
      const items = all.slice(start, start + options.limit);
      return {
        reset: false as const,
        items,
        revision,
        total: all.length,
        hasMoreBefore: start > 0,
        hasMoreAfter: start + items.length < all.length,
        ...(items[0] ? { startCursor: cursor(items[0]) } : {}),
        ...(items.at(-1) ? { endCursor: cursor(items.at(-1)!) } : {}),
      };
    }),
    getMessagePage: vi.fn(async (conversationId: string, options: GetMessagePageOptions) => {
      const revision = `test-messages:${state.events.filter(event => event.conversationId === conversationId).length}:${
        state.messages.filter(message => message.conversationId === conversationId).length
      }`;
      return buildConversationMessagePage(state.messages, conversationId, options, revision);
    }),
    getFullContentMessagePage: vi.fn(async (
      conversationId: string,
      options: GetFullContentMessagePageOptions,
    ) => {
      const revision = `test-messages:${state.events.filter(event => event.conversationId === conversationId).length}:${
        state.messages.filter(message => message.conversationId === conversationId).length
      }`;
      return buildConversationFullContentMessagePage(state.messages, conversationId, options, revision);
    }),
    getMessageWindowAround: vi.fn(async (
      conversationId: string,
      options: GetConversationMessageWindowAroundOptions,
    ) =>
      buildConversationMessageWindowAround(
        state.events,
        conversationId,
        options,
        `test-timeline:${state.events.filter(event => event.conversationId === conversationId).length}`,
      )
    ),
    getConversationTimelinePage: vi.fn(async (
      conversationId: string,
      options: GetConversationTimelinePageOptions,
    ) =>
      buildConversationTimelinePage(
        state.events,
        conversationId,
        options,
        `test-timeline:${state.events.filter(event => event.conversationId === conversationId).length}`,
      )
    ),
    getMessageById: vi.fn(async (conversationId, messageId) =>
      state.messages.find(message => message.conversationId === conversationId && message.messageId === messageId) ?? null
    ),
    getConversationEventPage: vi.fn(async (
      conversationId: string,
      options: GetConversationEventPageOptions,
    ) => {
      const items = state.events
        .filter(event => event.conversationId === conversationId)
        .filter(event =>
          options.ranges === undefined || options.ranges.some((range: {
            originNodeId: string;
            fromExclusive: number;
            toInclusive: number;
          }) =>
            event.originNodeId === range.originNodeId &&
            event.originSequence > range.fromExclusive && event.originSequence <= range.toInclusive
          )
        )
        .slice(0, options.limit);
      const final = items.at(-1);
      return {
        items,
        hasMoreBefore: false,
        hasMoreAfter: false,
        startCursor: items[0] === undefined ? undefined : {
          originNodeId: items[0].originNodeId,
          originSequence: items[0].originSequence,
          eventId: items[0].eventId,
        },
        endCursor: final === undefined ? undefined : {
          originNodeId: final.originNodeId,
          originSequence: final.originSequence,
          eventId: final.eventId,
        },
      };
    }),
    appendLocalEvent,
    appendLocalEventsAtomic,
    insertEventsIfAbsent: vi.fn(async (events: readonly ConversationEvent[]) => {
      for (const event of events) {
        const existing = state.events.find(item => item.eventId === event.eventId);
        if (existing !== undefined) continue;
        state.events.push(event);
        projectEvent(event);
      }
    }),
    getEventVersionFrontierPage: vi.fn(async (
      options: Parameters<FullAgentStorage['getEventVersionFrontierPage']>[0],
    ) => {
      const selected = options.conversationIds === undefined
        ? state.events
        : state.events.filter(event => options.conversationIds?.includes(event.conversationId));
      const frontiers = new Map<string, number>();
      for (const event of selected) {
        const key = `${event.conversationId}\u0000${event.originNodeId}`;
        frontiers.set(key, Math.max(frontiers.get(key) ?? 0, event.originSequence));
      }
      const rows = [...frontiers].map(([key, maxContiguousOriginSequence]) => {
        const [conversationId, originNodeId] = key.split('\u0000');
        return { conversationId, originNodeId, maxContiguousOriginSequence };
      }).filter(item =>
        options.after === undefined ||
        item.conversationId > options.after.conversationId ||
        item.conversationId === options.after.conversationId &&
          item.originNodeId > options.after.originNodeId
      );
      const items = rows.slice(0, options.limit);
      const final = items.at(-1);
      return {
        items,
        nextCursor: rows.length > items.length && final !== undefined
          ? {
            conversationId: final.conversationId,
            originNodeId: final.originNodeId,
          }
          : undefined,
      };
    }),
    getEventVersionFrontiersForKeys: vi.fn(async (keys: readonly MessageVersionFrontierCursor[]) => {
      const page = await storage.getEventVersionFrontierPage({ limit: 256 });
      return page.items.filter(item => keys.some((key: MessageVersionFrontierCursor) => key.conversationId === item.conversationId && key.originNodeId === item.originNodeId));
    }),
    getCompactionCandidatePage: vi.fn(async (
      _conversationId: string,
      options: { afterCoveredVersion: Readonly<Record<string, number>> },
      callOptions?: { signal?: AbortSignal },
    ) => {
      callOptions?.signal?.throwIfAborted();
      const page = {
        messages: [],
        nextCoveredVersion: { ...options.afterCoveredVersion },
        newlyCoveredMessageCountByOrigin: {},
        newlyCoveredUserTurnCountByOrigin: {},
        hasMore: false,
      };
      callOptions?.signal?.throwIfAborted();
      return page;
    }),
    getRetainedCompactionControls: vi.fn(async (
      _conversationId: string,
      _options: unknown,
      callOptions?: { signal?: AbortSignal },
    ) => {
      callOptions?.signal?.throwIfAborted();
      const page = { items: [], hasMore: false, invalidated: false };
      callOptions?.signal?.throwIfAborted();
      return page;
    }),
    upsertConversationMetadata: vi.fn(async (meta: ConversationMeta) => {
      state.conversations.set(meta.conversationId, meta);
    }),
    getConversationMeta: vi.fn(async (conversationId: string) => state.conversations.get(conversationId) ?? null),
    getAttachment: vi.fn(async () => null),
    saveAttachment: vi.fn(async () => undefined),
    conversationReferencesAttachment: vi.fn(async () => false),
    getAgentDefinition: vi.fn(async () => null),
    saveAgentInstance: vi.fn(async () => undefined),
  };

  return Object.assign(storage, overrides, { state });
}
