import { describe, expect, it, vi } from 'vitest';

import type { ChatMessage, ConversationCompactionEvent, ConversationEvent, ConversationEventDraft } from '../../conversation/index.js';
import type { ConversationEventStore, ConversationFullContentMessagePage, GetCompactionCandidatePageOptions, GetFullContentMessagePageOptions } from '../../storage/ports.js';
import { compactModelContextPrefix, loadBoundedModelContext } from '../agent-tool-loop/boundedModelContext.js';

function message(sequence: number, role: ChatMessage['role'] = sequence % 2 ? 'user' : 'assistant'): ChatMessage {
  const turnSequence = role === 'user' ? sequence : sequence - 1;
  return {
    messageId: `message-${sequence}`,
    turnId: `message-${turnSequence}`,
    conversationId: 'long',
    originNodeId: 'node-a',
    originSequence: sequence,
    timestamp: sequence,
    lamportClock: sequence,
    role,
    content: `content-${sequence}`,
    parts: [{ type: 'text', text: `content-${sequence}` }],
  };
}

function cursor(value: ChatMessage) {
  return {
    timestamp: value.timestamp,
    lamportClock: value.lamportClock,
    originNodeId: value.originNodeId,
    messageId: value.messageId,
  };
}

function boundedStore(source: readonly ChatMessage[]) {
  const appended: ConversationCompactionEvent[] = [];
  let localSequence = source.length + 1;
  const getFullContentMessagePage = vi.fn(async (
    _conversationId: string,
    options: GetFullContentMessagePageOptions,
  ): Promise<ConversationFullContentMessagePage> => {
    let end = source.length;
    if (options.before) {
      end = source.findIndex(item => item.messageId === options.before!.messageId);
      if (end < 0) throw new Error('unknown test cursor');
    }
    const start = Math.max(0, end - options.limit);
    const items = source.slice(start, end);
    return {
      reset: false as const,
      conversationId: 'long',
      revision: 'revision-1',
      items: [...items],
      hasMoreBefore: start > 0,
      hasMoreAfter: end < source.length,
      ...(items[0] ? { startCursor: cursor(items[0]) } : {}),
      ...(items.at(-1) ? { endCursor: cursor(items.at(-1)!) } : {}),
    };
  });
  const getCompactionCandidatePage = vi.fn(async (
    _conversationId: string,
    options: GetCompactionCandidatePageOptions,
  ) => {
    const after = options.afterCoveredVersion['node-a'] ?? 0;
    const beforeTimestamp = options.beforeDisplayCursor?.timestamp ?? Number.POSITIVE_INFINITY;
    const eligible = source.filter(item => item.originSequence > after && item.timestamp < beforeTimestamp);
    const messages = eligible.slice(0, options.maxMessages);
    const last = messages.at(-1);
    return {
      messages: [...messages],
      nextCoveredVersion: last ? { 'node-a': last.originSequence } : { ...options.afterCoveredVersion },
      newlyCoveredMessageCountByOrigin: last ? { 'node-a': messages.length } : {},
      newlyCoveredUserTurnCountByOrigin: last
        ? { 'node-a': messages.filter(item => item.role === 'user').length }
        : {},
      hasMore: eligible.length > messages.length,
    };
  });
  const appendLocalEvent = vi.fn(async (draft: ConversationEventDraft): Promise<ConversationEvent> => {
    const event = {
      ...draft,
      originSequence: localSequence++,
      lamportClock: localSequence,
    } as ConversationEvent;
    if (event.kind === 'compaction') appended.push(event);
    return event;
  });
  const storage = {
    getMessageById: async (_id: string, id: string) => source.find(item => item.messageId === id),
    getFullContentMessagePage,
    getCompactionCandidatePage,
    getRetainedCompactionControls: vi.fn(async () => ({
      items: appended.at(-1) === undefined
        ? [] as ConversationCompactionEvent[]
        : [appended.at(-1)!],
      hasMore: false,
      invalidated: false,
    })),
    appendLocalEvent,
  } as unknown as ConversationEventStore;
  return { storage, appended };
}

describe('tool batches across a durable summary', () => {
  it.each([true, false])('reloads the first batch (full reset: %s)', async fullReset => {
    const root = message(1);
    root.content = 'scan'.repeat(8000);
    root.parts = [{ type: 'text', text: root.content }];
    const sequence = fullReset ? 3 : 2;
    const call = { toolCallId: 'read', toolName: 'tiddler-read' };
    const batch: ChatMessage[] = [
      { ...message(sequence, 'assistant'), turnId: root.turnId, content: '', parts: [{ type: 'tool-call', ...call, arguments: {} }] },
      { ...message(sequence + 1, 'tool'), turnId: root.turnId, content: 'done', parts: [{ type: 'tool-result', ...call, result: 'done' }] },
    ];
    const source = fullReset ? [root] : [root, ...batch];
    const writer = boundedStore(source);
    const options = { conversationId: 'long', localNodeId: 'node-a', signal: new AbortController().signal };
    const summary = await compactModelContextPrefix(
      {
        ...options,
        storage: writer.storage,
        now: () => fullReset ? 2 : 4,
        createId: () => '12345678-test-reset',
        summarize: async () => 'bounded handoff',
      },
      [root],
      fullReset ? undefined : batch[0],
    );
    if (fullReset) {
      const reset = await loadBoundedModelContext({ ...options, storage: writer.storage });
      expect(reset.messages).toEqual([summary]);
      source.push(...batch);
    }
    const reader = boundedStore(structuredClone(source));
    reader.appended.push(...structuredClone(writer.appended));
    const loaded = await loadBoundedModelContext({ ...options, storage: reader.storage });
    expect(loaded.messages.map(item => item.messageId)).toEqual([
      summary.messageId,
      ...(fullReset ? [] : [root.messageId]),
      ...batch.map(item => item.messageId),
    ]);
  });
});
