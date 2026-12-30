import type Database from 'better-sqlite3';
import { buildConversationTimelinePage, type ConversationEvent, messageToConversationEvent } from 'memeloop';
import { expect, it } from 'vitest';
import { SQLiteAgentStorage } from '../sqliteStorage.js';

function metadata(conversationId: string, clock = 1): ConversationEvent {
  return {
    conversationId,
    eventId: `${conversationId}-meta-${clock}`,
    kind: 'metadataPatch',
    originNodeId: 'meta',
    originSequence: clock === 1 ? 1 : 2,
    timestamp: clock,
    lamportClock: clock,
    patch: { definitionId: 'test', title: `Title ${clock}` },
  };
}

function message(clock: number, timestamp = clock, root = clock, conversationId = 'main') {
  const messageId = `${conversationId}-${clock}`;
  return messageToConversationEvent({
    conversationId,
    messageId,
    turnId: `${conversationId}-${root}`,
    timestamp,
    originNodeId: 'sync',
    originSequence: clock,
    lamportClock: clock,
    role: root === clock ? 'user' : 'assistant',
    content: messageId,
    parts: [{ type: 'text', text: messageId }],
  });
}

it('matches the portable timeline across sync pages, tied history, late roots and turn deletion', async ({ onTestFinished }) => {
  const storage = new SQLiteAgentStorage();
  onTestFinished(() => {
    storage.close();
  });
  const options = { limit: 50, maxBytes: 256 * 1024 };
  const events = [metadata('main')];
  await storage.insertEventsIfAbsent([...events, metadata('other'), message(1, 1, 1, 'other')]);
  const other = await storage.getConversationTimelinePage('other', options);

  async function sync(page: ConversationEvent[], count: number) {
    await storage.insertEventsIfAbsent(page);
    events.push(...page);
    for (let start = 0; start < count; start += options.limit) {
      const window = { ...options, aroundEntryIndex: Math.min(start + 25, count - 1) };
      const actual = await storage.getConversationTimelinePage('main', window);
      expect(actual).toMatchObject({ reset: false, totalMessages: count });
      expect(actual).toEqual(buildConversationTimelinePage(events, 'main', window, actual.revision));
    }
    expect(await storage.getConversationTimelinePage('other', options)).toEqual(other);
  }

  for (let start = 0; start < 256; start += 128) {
    await sync(Array.from({ length: 128 }, (_, i) => message(2 * (start + i + 1))), start + 128);
  }
  await sync([message(129, 128)], 257);
  await sync([message(514, 514, 513)], 258);
  await sync([message(513)], 259);
  await sync([{
    kind: 'tombstone',
    eventId: 'delete-turn',
    conversationId: 'main',
    targetTurnId: 'main-513',
    originNodeId: 'sync',
    originSequence: 515,
    lamportClock: 515,
    timestamp: 515,
    reason: 'redaction',
  }], 257);
});

it('advances the replicated clock without changing the last message for omitted events', async ({ onTestFinished }) => {
  const storage = new SQLiteAgentStorage();
  onTestFinished(() => {
    storage.close();
  });
  await storage.insertEventsIfAbsent([metadata('main'), message(1)]);
  await storage.insertEventsIfAbsent([{
    kind: 'omitted', eventId: 'placeholder', conversationId: 'main',
    originNodeId: 'peer', originSequence: 1, lamportClock: 20, timestamp: 20,
  }]);
  await storage.insertEventsIfAbsent([message(2)]);
  expect(await storage.getConversationMeta('main')).toMatchObject({
    originNodeId: 'sync', originClock: 20, messageCount: 2, lastMessagePreview: 'main-2', lastMessageTimestamp: 2,
  });
});

it('bounds SQLite writes for a tail insert, metadata edit and duplicate sync page', async ({ onTestFinished }) => {
  const storage = new SQLiteAgentStorage();
  onTestFinished(() => {
    storage.close();
  });
  const db = (storage as unknown as { db: Database.Database }).db;
  const changes = db.prepare('SELECT total_changes()').pluck();
  async function writes(page: ConversationEvent[]) {
    const before = Number(changes.get());
    await storage.insertEventsIfAbsent(page);
    return Number(changes.get()) - before;
  }

  await storage.insertEventsIfAbsent([metadata('main')]);
  const events = Array.from({ length: 1024 }, (_, i) => message(i + 1));
  for (let i = 0; i < events.length; i += 128) {
    await storage.insertEventsIfAbsent(events.slice(i, i + 128));
  }
  expect.soft(await writes([message(1025)])).toBeLessThan(32);
  expect.soft(await writes([metadata('main', 1026)])).toBeLessThan(16);
  expect(await writes(events.slice(-128))).toBe(0);
  expect(await storage.getConversationMeta('main')).toMatchObject({ title: 'Title 1026', messageCount: 1025 });
  expect(await writes(Array.from({ length: 128 }, (_, i) => message(1026 + i)))).toBeLessThan(128 * 10);
  expect(await writes([message(1154, 1149)])).toBeLessThan(32);
  const before = Number(changes.get());
  await storage.appendLocalEvent({
    kind: 'message', eventId: 'local-tail', conversationId: 'main', originNodeId: 'local', timestamp: 1155,
    message: { messageId: 'local-tail', turnId: 'local-tail', role: 'user', content: 'local', parts: [{ type: 'text', text: 'local' }] },
  });
  expect(Number(changes.get()) - before).toBeLessThan(32);
});
