import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { buildConversationTimelinePage, canonicalJsonString, ChatSyncEngine, isConversationEvent, messageToConversationEvent, versionVectorKey } from 'memeloop';
import type {
  AgentDefinition,
  AgentRunRecord,
  AttachmentReference,
  ChatMessage,
  ChatSyncPeer,
  ConversationEvent,
  ConversationMessageListProjection,
  ConversationMeta,
  ConversationToolActivity,
  VersionRange,
} from 'memeloop';
import { nextLamportClockForConversation } from 'memeloop/loop-api';

import { CANONICAL_SQLITE_TABLE_COLUMNS, SQLITE_SCHEMA_VERSION } from '../sqliteSchema.js';
import { SQLiteAgentStorage } from '../sqliteStorage.js';
import { acquireWriterLease } from '../writerLease.js';

async function transitionAsExecutor(
  storage: SQLiteAgentStorage,
  runId: string,
  expectedStates: readonly AgentRunRecord['state'][],
  next: AgentRunRecord,
): Promise<boolean> {
  const lease = await storage.claimExecution(runId, 'sqlite-storage-test-owner', Date.now(), 60_000);
  if (!lease) throw new Error(`unable to claim test execution lease for ${runId}`);
  return storage.transition(runId, expectedStates, next, { executionLease: lease });
}

function createConversationMeta(overrides: Partial<ConversationMeta> = {}): ConversationMeta {
  return {
    conversationId: 'c1',
    title: 'Test',
    lastMessagePreview: 'hi',
    lastMessageTimestamp: Date.now(),
    messageCount: 1,
    originNodeId: 'node-1',
    originClock: 1,
    definitionId: 'memeloop:test',
    isUserInitiated: true,
    ...overrides,
  };
}

function createMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  const messageId = overrides.messageId ?? 'm1';
  const lamportClock = overrides.lamportClock ?? 1;
  const role = overrides.role ?? 'user';
  const content = overrides.content ?? 'hello';
  const parts = overrides.parts ?? (role === 'tool'
    ? [{ type: 'tool-result' as const, toolName: 'test', result: content }]
    : [{ type: 'text' as const, text: content }]);
  return {
    messageId,
    turnId: overrides.turnId ?? (role === 'user' ? messageId : messageId),
    conversationId: 'c1',
    originNodeId: 'node-1',
    timestamp: Date.now(),
    originSequence: overrides.originSequence ?? lamportClock,
    lamportClock,
    role,
    parts,
    content,
    ...overrides,
  };
}

async function persistMessages(
  storage: SQLiteAgentStorage,
  messages: readonly ChatMessage[],
): Promise<void> {
  for (const conversationId of new Set(messages.map(message => message.conversationId))) {
    if (await storage.getConversationMeta(conversationId)) continue;
    const first = messages.find(message => message.conversationId === conversationId)!;
    await storage.upsertConversationMetadata(createConversationMeta({
      conversationId,
      definitionId: 'memeloop:test-explicit',
      lastMessageTimestamp: 0,
      messageCount: 0,
      originNodeId: first.originNodeId,
      originClock: 0,
    }));
  }
  await storage.insertEventsIfAbsent(messages.map(messageToConversationEvent));
}

async function readAllMessages(
  storage: SQLiteAgentStorage,
  conversationId: string,
): Promise<ChatMessage[]> {
  const messages: ChatMessage[] = [];
  let after: Extract<Awaited<ReturnType<SQLiteAgentStorage['getFullContentMessagePage']>>, { reset: false }>['endCursor'];
  let expectedRevision: string | undefined;
  for (;;) {
    const page = await storage.getFullContentMessagePage(conversationId, {
      direction: 'forward',
      limit: 50,
      maxBytes: 256 * 1024,
      ...(after === undefined ? {} : { after, expectedRevision }),
    });
    if (page.reset) break;
    messages.push(...page.items);
    expectedRevision = page.revision;
    if (!page.hasMoreAfter || page.endCursor === undefined) break;
    after = page.endCursor;
  }
  return messages;
}

async function initializeConversation(
  storage: SQLiteAgentStorage,
  conversationId: string,
  overrides: Partial<ConversationMeta> = {},
): Promise<void> {
  await storage.upsertConversationMetadata(createConversationMeta({
    conversationId,
    title: conversationId,
    lastMessagePreview: '',
    lastMessageTimestamp: 0,
    messageCount: 0,
    originClock: 0,
    definitionId: 'memeloop:test-explicit',
    ...overrides,
  }));
}

function sqliteSyncPeer(nodeId: string, storage: SQLiteAgentStorage): ChatSyncPeer {
  return {
    nodeId,
    async exchangeVersionFrontierPage(
      localFrontiers,
      remoteAfter,
      includeRemotePage,
      conversationIds,
      options,
    ) {
      const remotePage = includeRemotePage
        ? await storage.getEventVersionFrontierPage({
          limit: 128,
          ...(remoteAfter ? { after: remoteAfter } : {}),
          ...(conversationIds ? { conversationIds } : {}),
          signal: options?.signal,
        })
        : { items: [] };
      const storedForLocal = await storage.getEventVersionFrontiersForKeys(
        localFrontiers.map(frontier => ({
          conversationId: frontier.conversationId,
          originNodeId: frontier.originNodeId,
        })),
        { signal: options?.signal },
      );
      const storedByKey = new Map(storedForLocal.map(frontier => [
        versionVectorKey(frontier.conversationId, frontier.originNodeId),
        frontier.maxContiguousOriginSequence,
      ]));
      const missingForRemote: VersionRange[] = localFrontiers.flatMap(frontier => {
        const stored = storedByKey.get(versionVectorKey(
          frontier.conversationId,
          frontier.originNodeId,
        )) ?? 0;
        return frontier.maxContiguousOriginSequence > stored
          ? [{
            conversationId: frontier.conversationId,
            originNodeId: frontier.originNodeId,
            fromExclusive: stored,
            toInclusive: frontier.maxContiguousOriginSequence,
          }]
          : [];
      });
      return { remotePage, missingForRemote };
    },
    async pullMissingEvents(conversationId, ranges, cursor, options) {
      const page = await storage.getConversationEventPage(conversationId, {
        limit: 128,
        direction: 'forward',
        ...(cursor ? { after: cursor } : {}),
        ranges: ranges.map(range => ({
          originNodeId: range.originNodeId,
          fromExclusive: range.fromExclusive,
          toInclusive: range.toInclusive,
        })),
        signal: options?.signal,
      });
      return {
        items: page.items,
        ...(page.hasMoreAfter && page.endCursor ? { nextCursor: page.endCursor } : {}),
      };
    },
    async pushEvents(events) {
      await storage.insertEventsIfAbsent(events);
    },
    async pullAttachmentChunk(_conversationId, hash, offset, maxBytes, options) {
      const reference = await storage.getAttachment(hash);
      if (!reference) return null;
      const data = await storage.readAttachmentRange(hash, offset, maxBytes, options);
      if (!data) return null;
      return { ...reference, data, offset, totalSize: reference.size, done: offset + data.byteLength === reference.size };
    },
    async pushAttachmentChunk(_conversationId, contentHash, chunk, options) {
      await storage.stageAttachmentChunk(
        {
          contentHash,
          filename: chunk.filename,
          mimeType: chunk.mimeType,
          size: chunk.totalSize,
        },
        chunk.offset,
        chunk.data,
        options,
      );
      if (chunk.done) await storage.commitStagedAttachment(contentHash, options);
    },
  };
}

async function syncSqliteStores(
  localNodeId: string,
  local: SQLiteAgentStorage,
  remoteNodeId: string,
  remote: SQLiteAgentStorage,
): Promise<void> {
  await new ChatSyncEngine({
    nodeId: localNodeId,
    storage: local,
    peers: () => [sqliteSyncPeer(remoteNodeId, remote)],
    failOnMessageSyncError: true,
  }).syncOnce();
}

describe('SQLiteAgentStorage', () => {
  it('syncs the independent tool selection winner through paging, replay and restart', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'memeloop-tool-selection-'));
    const filename = join(directory, 'host.sqlite');
    let host = new SQLiteAgentStorage({ filename });
    const owner = new SQLiteAgentStorage({ filename: ':memory:' });
    const base = { kind: 'metadataPatch', conversationId: 'c1', timestamp: 1, originNodeId: 'host' } as const;
    const instanceDelta = { modelConfig: { providerId: 'local', modelId: 'private' } };
    try {
      const created = await host.appendLocalEvent({ ...base, eventId: 'create', patch: { definitionId: 'agent' } });
      await owner.insertEventsIfAbsent([created]);
      expect(await host.getConversationMeta('c1')).not.toHaveProperty('disabledTools');
      const disabledTools = ['terminal.execute', 'wiki-search'];
      await owner.appendLocalEvent({ ...base, originNodeId: 'owner', eventId: 'disable', patch: { disabledTools } });
      // Newer, unrelated winners on the host must not suppress the tool patch.
      await host.appendLocalEvent({ ...base, eventId: 'model', patch: { instanceDelta } });
      await host.appendLocalEvent({ ...base, eventId: 'rename', patch: { title: 'Host' } });
      await syncSqliteStores('owner', owner, 'host', host);
      const expected = { title: 'Host', instanceDelta, disabledTools };
      expect(await host.getConversationMeta('c1')).toMatchObject(expected);
      const options = { limit: 1, maxBytes: 65536 };
      const page = await host.listConversationsPage(options);
      if (page.reset) throw new Error('Unexpected initial page reset');
      expect(page.items).toMatchObject([expected]);
      await expect(host.listConversationsPage({ ...options, maxBytes: Buffer.byteLength(canonicalJsonString(page)) - 1 }))
        .rejects.toThrow('conversation_list_item_exceeds_byte_budget');
      host.close();
      host = new SQLiteAgentStorage({ filename });
      expect(await host.getConversationMeta('c1')).toMatchObject(expected);

      await owner.appendLocalEvent({ ...base, originNodeId: 'owner', eventId: 'clear', patch: { disabledTools: [] } });
      await syncSqliteStores('owner', owner, 'host', host);
      await expect(host.listConversationsPage({ ...options, expectedRevision: page.revision })).resolves.toMatchObject({ reset: true });
      // A previously unseen, stale event arrives later with a newer wall clock.
      await host.insertEventsIfAbsent([{
        ...base,
        eventId: 'offline',
        originNodeId: 'offline',
        originSequence: 1,
        lamportClock: 2,
        timestamp: 100,
        patch: { disabledTools: ['bash'] },
      }]);
      host.close();
      host = new SQLiteAgentStorage({ filename });
      expect(await host.getConversationMeta('c1')).toMatchObject({ ...expected, disabledTools: [] });
      await expect(host.listConversationsPage(options)).resolves.toMatchObject({ items: [{ ...expected, disabledTools: [] }] });
    } finally {
      host.close();
      owner.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('relays trash, restore and erasure across three stores, including stale offline writes and a fresh replica', async () => {
    const a = new SQLiteAgentStorage();
    const relay = new SQLiteAgentStorage();
    const b = new SQLiteAgentStorage();
    const base = { conversationId: 'c1', timestamp: 1, originNodeId: 'a' };
    await a.appendLocalEvent({
      ...base,
      kind: 'metadataPatch',
      eventId: 'create',
      patch: { definitionId: 'memeloop:test', title: 'private title', isUserInitiated: true, disabledTools: ['file-write'] },
    });
    const message = messageToConversationEvent(createMessage({ content: 'private text', originNodeId: 'a', originSequence: 2, lamportClock: 2 }));
    await a.insertEventsIfAbsent([message]);
    const transfer = async () => {
      await syncSqliteStores('a', a, 'relay', relay);
      await syncSqliteStores('relay', relay, 'b', b);
    };
    const change = (state: 'active' | 'trash' | 'purged', at: number) =>
      a.appendLocalEvent({
        ...base,
        timestamp: at,
        kind: 'metadataPatch',
        eventId: `state:${at}`,
        patch: { lifecycle: { state, at } },
      });
    await change('trash', 3);
    await transfer();
    const list = (scope: 'active' | 'trash') => b.listConversationsPage({ query: { scope }, limit: 10, maxBytes: 65536 });
    expect(await list('active')).toMatchObject({ items: [] });
    expect(await list('trash')).toMatchObject({ items: [{ title: 'private title', disabledTools: ['file-write'] }] });
    await change('active', 4);
    await transfer();
    expect(await list('active')).toMatchObject({ items: [{ messageCount: 1, disabledTools: ['file-write'] }] });
    await change('trash', 5);
    await change('purged', 6);
    await transfer();
    await b.insertEventsIfAbsent([message, messageToConversationEvent(createMessage({ messageId: 'offline', originNodeId: 'b', lamportClock: 20, originSequence: 1 }))]);
    await transfer();
    const fresh = new SQLiteAgentStorage();
    await syncSqliteStores('b', b, 'fresh', fresh);
    for (const storage of [b, relay, fresh]) {
      expect(await storage.getConversationMeta('c1')).toMatchObject({ title: '', messageCount: 0, lifecycle: { state: 'purged' } });
      expect(await storage.getConversationMeta('c1')).not.toHaveProperty('disabledTools');
      const page = await storage.getConversationEventPage('c1', { limit: 20, direction: 'forward' });
      expect(page.items.filter(event => event.kind !== 'omitted')).toMatchObject([{ patch: { lifecycle: { state: 'purged' } } }]);
    }
  });

  it('resumes a multichunk attachment after interruption with durable staging', async () => {
    const local = new SQLiteAgentStorage();
    await local.upsertConversationMetadata(createConversationMeta({ definitionId: 'memeloop:test-explicit' }));
    const remote = new SQLiteAgentStorage();
    const data = new Uint8Array(7 * 1024 * 1024).fill(42);
    const reference = {
      contentHash: `sha256:${createHash('sha256').update(data).digest('hex')}`,
      filename: 'resume.bin',
      mimeType: 'application/octet-stream',
      size: data.byteLength,
    };
    await remote.saveAttachment(reference, data);
    await persistMessages(remote, [createMessage({ attachments: [reference] })]);
    const peer = sqliteSyncPeer('remote', remote);
    const pull = peer.pullAttachmentChunk!;
    let interrupted = false;
    peer.pullAttachmentChunk = async (...args) => {
      if (!interrupted && args[2] === 6 * 1024 * 1024) {
        interrupted = true;
        throw new Error('disconnected');
      }
      return pull(...args);
    };
    const run = () =>
      new ChatSyncEngine({
        nodeId: 'local',
        storage: local,
        peers: () => [peer],
      }).syncOnce();
    expect((await run()).complete).toBe(false);
    expect(await local.getAttachment(reference.contentHash)).toBeNull();
    expect((await run()).complete).toBe(true);
    expect(await local.verifyAttachment(reference.contentHash)).toBe(true);
    expect((await readAllMessages(local, 'c1'))[0]?.attachments).toEqual([reference]);
  });

  it('recovers from a corrupt complete staging attempt', async () => {
    const storage = new SQLiteAgentStorage();
    const data = new TextEncoder().encode('abc');
    const reference = {
      contentHash: `sha256:${createHash('sha256').update(data).digest('hex')}`,
      filename: 'good.txt',
      mimeType: 'text/plain',
      size: 3,
    };
    await storage.stageAttachmentChunk(reference, 0, new TextEncoder().encode('bad'));
    await expect(storage.commitStagedAttachment(reference.contentHash)).rejects.toThrow('attachment_hash_mismatch');
    await storage.stageAttachmentChunk(reference, 0, data);
    await storage.commitStagedAttachment(reference.contentHash);
    expect(await storage.verifyAttachment(reference.contentHash)).toBe(true);
  });

  it('restarts corrupt unverified prefixes and recovers corruption after a matching prefix', async () => {
    const storage = new SQLiteAgentStorage();
    const data = new Uint8Array([1, 2, 3]);
    const reference = {
      contentHash: `sha256:${createHash('sha256').update(data).digest('hex')}`,
      filename: 'good.bin',
      mimeType: 'application/octet-stream',
      size: 3,
    };
    await storage.stageAttachmentChunk(reference, 0, new Uint8Array([9]));
    expect(await storage.stageAttachmentChunk(reference, 0, data.subarray(0, 1))).toBe(1);
    await storage.stageAttachmentChunk(reference, 1, new Uint8Array([9]));
    expect(await storage.stageAttachmentChunk(reference, 0, data.subarray(0, 1))).toBe(2);
    await storage.stageAttachmentChunk(reference, 2, data.subarray(2));
    await expect(storage.commitStagedAttachment(reference.contentHash)).rejects.toThrow('hash_mismatch');
    await storage.stageAttachmentChunk(reference, 0, data.subarray(0, 1));
    expect(await storage.stageAttachmentChunk(reference, 0, data)).toBe(3);
    await storage.commitStagedAttachment(reference.contentHash);
    expect(await storage.verifyAttachment(reference.contentHash)).toBe(true);
  });

  it('syncs identical bytes with distinct immutable event attachment names', async () => {
    const local = new SQLiteAgentStorage();
    const remote = new SQLiteAgentStorage();
    const data = new TextEncoder().encode('abc');
    const first = {
      contentHash: `sha256:${createHash('sha256').update(data).digest('hex')}`,
      filename: 'a.txt',
      mimeType: 'text/plain',
      size: 3,
    };
    const second = { ...first, filename: 'b.bin', mimeType: 'application/octet-stream' };
    await local.saveAttachment(first, data);
    await remote.saveAttachment(second, data);
    await persistMessages(local, [createMessage({ messageId: 'a', originNodeId: 'local', attachments: [first] })]);
    await persistMessages(remote, [createMessage({ messageId: 'b', originNodeId: 'remote', attachments: [second] })]);
    const result = await new ChatSyncEngine({
      nodeId: 'local',
      storage: local,
      peers: () => [sqliteSyncPeer('remote', remote)],
    }).syncOnce();
    expect(result.complete).toBe(true);
    for (const storage of [local, remote]) {
      const messages = await readAllMessages(storage, 'c1');
      expect(messages.find(message => message.messageId === 'a')?.attachments).toEqual([first]);
      expect(messages.find(message => message.messageId === 'b')?.attachments).toEqual([second]);
    }
  });
  it('merges 100k shuffled remote messages linearly and revisions compaction/tombstone pages', async () => {
    const storage = new SQLiteAgentStorage();
    await initializeConversation(storage, 'scale-merge');
    const events = Array.from({ length: 100_000 }, (_, index): ConversationEvent => {
      const sequence = (index * 7_919) % 100_000 + 1;
      const eventId = `remote-${sequence.toString().padStart(6, '0')}`;
      return {
        eventId,
        conversationId: 'scale-merge',
        originNodeId: 'remote-origin',
        originSequence: sequence,
        lamportClock: sequence,
        timestamp: sequence,
        kind: 'message',
        message: {
          messageId: eventId,
          turnId: eventId,
          role: 'user',
          parts: [{ type: 'text', text: `remote ${sequence}` }],
          content: `remote ${sequence}`,
        },
      };
    });
    const db = (storage as unknown as { db: Database.Database }).db;
    const prepare = vi.spyOn(db, 'prepare');
    const startedAt = performance.now();
    await storage.insertEventsIfAbsent(events);
    const elapsedMs = performance.now() - startedAt;

    expect(prepare.mock.calls.length).toBeLessThanOrEqual(4);
    expect(prepare.mock.calls.map(call => call[0]).join('\n'))
      .not.toMatch(/anchorIndex|SET\s+turnIndex|SET\s+entryIndex/i);
    expect(elapsedMs).toBeLessThan(30_000);
    prepare.mockRestore();

    const timeline = await storage.getConversationTimelinePage('scale-merge', {
      limit: 50,
      maxBytes: 256 * 1024,
    });
    if (timeline.reset) throw new Error('unexpected timeline reset');
    expect(timeline).toMatchObject({
      totalMessages: 100_000,
      totalTurns: 100_000,
      totalEntries: 100_000,
    });
    expect(timeline.items).toHaveLength(50);
    expect(timeline.items.at(-1)?.entryId).toBe('remote-100000');
    const randomSeekStartedAt = performance.now();
    for (const entryIndex of [1, 12_345, 49_999, 75_432, 99_998]) {
      const page = await storage.getConversationTimelinePage('scale-merge', {
        limit: 9,
        maxBytes: 256 * 1024,
        aroundEntryIndex: entryIndex,
        expectedRevision: timeline.revision,
      });
      if (page.reset) throw new Error('unexpected random timeline reset');
      expect(page.items.some(item => item.entryIndex === entryIndex)).toBe(true);
    }
    expect(performance.now() - randomSeekStartedAt).toBeLessThan(1_000);
    const ordinalPlan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT * FROM conversation_timeline_entries_v2
      WHERE conversationId = ? AND entryOrdinal >= ?
      ORDER BY entryOrdinal LIMIT ?
    `).all('scale-merge', 50_000, 9) as Array<{ detail: string }>;
    expect(ordinalPlan.map(row => row.detail).join('\n'))
      .toMatch(/idx_timeline_entries_v2_ordinal/);
    const middleTimeline = await storage.getConversationTimelinePage('scale-merge', {
      limit: 1,
      maxBytes: 256 * 1024,
      aroundEntryIndex: 50_000,
      expectedRevision: timeline.revision,
    });
    if (middleTimeline.reset || middleTimeline.items[0]?.kind !== 'message') {
      throw new Error('missing middle message marker');
    }
    const middleWindowStartedAt = performance.now();
    const middleWindow = await storage.getMessageWindowAround('scale-merge', {
      focus: {
        kind: 'message',
        messageId: middleTimeline.items[0].messageId,
        turnId: middleTimeline.items[0].turnId,
        cursor: middleTimeline.items[0].cursor,
      },
      expectedRevision: timeline.revision,
      maxMessages: 9,
      maxBytes: 256 * 1024,
    });
    expect(middleWindow.reset).toBe(false);
    expect(performance.now() - middleWindowStartedAt).toBeLessThan(500);
    const messageSeekPlan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT message.* FROM messages AS message
      WHERE message.conversationId = ?
        AND (message.timestamp, message.lamportClock, message.originNodeId, message.messageId)
            > (?, ?, ?, ?)
      ORDER BY message.timestamp, message.lamportClock, message.originNodeId, message.messageId
      LIMIT ?
    `).all('scale-merge', 50_000, 50_000, 'remote-origin', 'remote-050000', 9) as Array<{ detail: string }>;
    expect(messageSeekPlan.map(row => row.detail).join('\n'))
      .toMatch(/idx_messages_conversation_cursor/);
    const messageTail = await storage.getMessagePage('scale-merge', {
      limit: 50,
      maxBytes: 256 * 1024,
    });
    if (messageTail.reset) throw new Error('unexpected message page reset');
    expect(messageTail.items).toHaveLength(50);

    await storage.insertEventsIfAbsent([{
      eventId: 'scale-summary',
      conversationId: 'scale-merge',
      originNodeId: 'compactor',
      originSequence: 1,
      lamportClock: 100_001,
      timestamp: 50_000,
      kind: 'compaction',
      mode: 'summary',
      boundary: {
        version: 2,
        coveredVersion: { 'remote-origin': 100_000 },
        coveredMessageCountByOrigin: { 'remote-origin': 100_000 },
        coveredUserTurnCountByOrigin: { 'remote-origin': 100_000 },
        droppedMessageCount: 100_000,
        droppedTurnCount: 100_000,
      },
      summary: { turnId: 'scale-summary-turn', content: 'scale summary' },
    }]);
    expect(
      await storage.getConversationTimelinePage('scale-merge', {
        limit: 50,
        maxBytes: 256 * 1024,
        beforeCursor: timeline.startCursor,
        expectedRevision: timeline.revision,
      }),
    ).toMatchObject({ reset: true });
    expect(
      await storage.getMessagePage('scale-merge', {
        limit: 50,
        maxBytes: 256 * 1024,
        before: messageTail.startCursor,
        expectedRevision: messageTail.revision,
      }),
    ).toMatchObject({ reset: true });

    await storage.insertEventsIfAbsent([{
      eventId: 'scale-delete',
      conversationId: 'scale-merge',
      originNodeId: 'deleter',
      originSequence: 1,
      lamportClock: 100_002,
      timestamp: 100_002,
      kind: 'tombstone',
      targetTurnId: 'remote-050000',
    }]);
    const finalTimeline = await storage.getConversationTimelinePage('scale-merge', {
      limit: 50,
      maxBytes: 256 * 1024,
    });
    if (finalTimeline.reset) throw new Error('unexpected timeline reset');
    expect(finalTimeline).toMatchObject({
      totalMessages: 99_999,
      totalTurns: 99_999,
      totalEntries: 100_000,
    });
    expect(finalTimeline.items.some(item => item.entryId === 'remote-050000')).toBe(false);
  }, 60_000);

  it('reads a one-event delta over 100k real rows with two indexed queries', async () => {
    const storage = new SQLiteAgentStorage();
    const db = (storage as unknown as { db: Database.Database }).db;
    db.exec(`
      WITH RECURSIVE sequence(value) AS (
        SELECT 1 UNION ALL SELECT value + 1 FROM sequence WHERE value < 100000
      )
      INSERT INTO conversation_events (
        eventId, conversationId, originNodeId, originSequence,
        lamportClock, timestamp, kind, turnId, eventJson
      )
      SELECT
        'event-' || value, 'scale', 'origin', value,
        value, value, 'message', 'event-' || value,
        json_object(
          'eventId', 'event-' || value,
          'conversationId', 'scale',
          'originNodeId', 'origin',
          'originSequence', value,
          'lamportClock', value,
          'timestamp', value,
          'kind', 'message',
          'message', json_object(
            'messageId', 'event-' || value,
            'turnId', 'event-' || value,
            'role', 'user',
            'parts', json_array(json_object('type', 'text', 'text', 'body')),
            'content', 'body'
          )
        )
      FROM sequence;
      INSERT INTO conversation_event_sequences (
        conversationId, originNodeId, lastSequence, contiguousFrontier
      ) VALUES ('scale', 'origin', 100000, 100000);
    `);
    const prepare = vi.spyOn(db, 'prepare');
    const frontierStartedAt = performance.now();
    const frontier = await storage.getEventVersionFrontierPage({ limit: 128 });
    const frontierMs = performance.now() - frontierStartedAt;
    const deltaStartedAt = performance.now();
    const delta = await storage.getConversationEventPage('scale', {
      limit: 128,
      direction: 'forward',
      ranges: [{ originNodeId: 'origin', fromExclusive: 99_999, toInclusive: 100_000 }],
    });
    const deltaMs = performance.now() - deltaStartedAt;

    expect(frontier.items).toEqual([{
      conversationId: 'scale',
      originNodeId: 'origin',
      maxContiguousOriginSequence: 100_000,
    }]);
    expect(delta.items.map(event => event.originSequence)).toEqual([100_000]);
    expect(prepare).toHaveBeenCalledTimes(2);
    const sql = prepare.mock.calls.map(call => call[0]).join('\n');
    expect(sql).toContain('FROM conversation_event_sequences');
    expect(sql).toContain('originSequence > ? AND originSequence <= ?');
    expect(frontierMs).toBeLessThan(1_000);
    expect(deltaMs).toBeLessThan(1_000);
  }, 15_000);

  it('stages large attachment chunks idempotently and publishes only after hash verification', async () => {
    const storage = new SQLiteAgentStorage();
    const bytes = new Uint8Array(7 * 1024 * 1024 + 17);
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = index % 251;
    const contentHash = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const reference = {
      contentHash,
      filename: 'large.bin',
      mimeType: 'application/octet-stream',
      size: bytes.byteLength,
    };
    const first = bytes.slice(0, 3 * 1024 * 1024);
    expect(await storage.stageAttachmentChunk(reference, 0, first)).toBe(first.byteLength);
    expect(await storage.stageAttachmentChunk(reference, 0, first)).toBe(first.byteLength);
    await expect(storage.stageAttachmentChunk(reference, 1, new Uint8Array(first.byteLength)))
      .rejects.toThrow('attachment_chunk_retry_conflict');
    let offset = first.byteLength;
    while (offset < bytes.byteLength) {
      const chunk = bytes.slice(offset, offset + 3 * 1024 * 1024);
      offset = await storage.stageAttachmentChunk(reference, offset, chunk);
    }
    expect(await storage.getAttachment(contentHash)).toBeNull();
    await storage.commitStagedAttachment(contentHash);
    expect(await storage.verifyAttachment(contentHash)).toBe(true);
    expect((await storage.readAttachmentRange(contentHash, 0, 3 * 1024 * 1024))?.byteLength)
      .toBe(3 * 1024 * 1024);

    const controller = new AbortController();
    controller.abort(new Error('cancelled_chunk_read'));
    await expect(storage.readAttachmentRange(contentHash, 0, 1, {
      signal: controller.signal,
    })).rejects.toThrow('cancelled_chunk_read');
  }, 15_000);

  it('keyset-pages 100k origins without OR lists or SQLite bind growth', async () => {
    const storage = new SQLiteAgentStorage();
    const db = (storage as unknown as { db: Database.Database }).db;
    db.exec(`
      WITH RECURSIVE sequence(value) AS (
        SELECT 1 UNION ALL SELECT value + 1 FROM sequence WHERE value < 100000
      )
      INSERT INTO conversation_event_sequences (
        conversationId, originNodeId, lastSequence, contiguousFrontier
      )
      SELECT 'many-origins', printf('origin-%06d', value), 1, 1 FROM sequence;
    `);
    const prepare = vi.spyOn(db, 'prepare');
    const startedAt = performance.now();
    let after: { conversationId: string; originNodeId: string } | undefined;
    let count = 0;
    do {
      const page = await storage.getEventVersionFrontierPage({
        limit: 256,
        ...(after ? { after } : {}),
      });
      count += page.items.length;
      after = page.nextCursor;
    } while (after);
    const elapsedMs = performance.now() - startedAt;

    expect(count).toBe(100_000);
    expect(prepare).toHaveBeenCalledTimes(Math.ceil(100_000 / 256));
    expect(prepare.mock.calls.every(call => !call[0].includes(' OR '))).toBe(true);
    expect(elapsedMs).toBeLessThan(2_000);
  }, 15_000);
  it('lists conversations metadata-only', async () => {
    const storage = new SQLiteAgentStorage();
    const meta = createConversationMeta();

    // 直接插入一条 conversation 行，模拟已有会话

    const db: any = (storage as any).db;
    db.prepare(
      `
      INSERT INTO conversations (
        conversationId, title, lastMessagePreview, lastMessageTimestamp,
        messageCount, originNodeId, originClock, definitionId,
        instanceDeltaJson, isUserInitiated, sourceChannelJson
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
    `,
    ).run(
      meta.conversationId,
      meta.title,
      meta.lastMessagePreview,
      meta.lastMessageTimestamp,
      meta.messageCount,
      meta.originNodeId,
      meta.originClock,
      meta.definitionId,
      null,
      meta.isUserInitiated ? 1 : 0,
      null,
    );

    const page = await storage.listConversationsPage({ limit: 50, maxBytes: 256 * 1024 });
    expect(page.reset).toBe(false);
    expect(page.reset ? [] : page.items).toHaveLength(1);
    expect(page.reset ? undefined : page.items[0]?.conversationId).toBe('c1');

    const one = await storage.getConversationMeta('c1');
    expect(one?.definitionId).toBe('memeloop:test');
    expect(await storage.getConversationMeta('missing')).toBeNull();
  });

  it('revision-fences filtered conversation list keysets and enforces exact byte budgets', async () => {
    const storage = new SQLiteAgentStorage();
    for (let index = 0; index < 6; index += 1) {
      await initializeConversation(storage, `directory-${index}`, {
        definitionId: index % 2 === 0 ? 'definition-even' : 'definition-odd',
        lastMessageTimestamp: index + 1,
        sourceChannel: { channelId: index % 2 === 0 ? 'even' : 'odd' } as ConversationMeta['sourceChannel'],
      });
    }
    const first = await storage.listConversationsPage({
      limit: 2,
      maxBytes: 256 * 1024,
      query: { definitionId: 'definition-even', sourceChannelId: 'even' },
    });
    if (first.reset) throw new Error('unexpected conversation list reset');
    expect(first.items.map(item => item.conversationId)).toEqual(['directory-4', 'directory-2']);
    expect(first.total).toBe(3);
    expect(first.hasMoreBefore).toBe(true);

    const second = await storage.listConversationsPage({
      limit: 2,
      maxBytes: 256 * 1024,
      query: { definitionId: 'definition-even', sourceChannelId: 'even' },
      beforeCursor: first.endCursor,
      expectedRevision: first.revision,
    });
    if (second.reset) throw new Error('unexpected conversation list reset');
    expect(second.items.map(item => item.conversationId)).toEqual(['directory-0']);

    const scopedOptions = {
      limit: 1,
      maxBytes: 256 * 1024,
      query: { conversationIds: ['directory-0', 'directory-2', 'directory-3'], definitionIds: ['definition-even'] },
    };
    const newest = await storage.listConversationsPage(scopedOptions);
    if (newest.reset) throw new Error('unexpected scoped conversation list reset');
    expect(newest).toMatchObject({ total: 2, items: [{ conversationId: 'directory-2' }], hasMoreBefore: true, hasMoreAfter: false });
    const scopedContinuation = { ...scopedOptions, expectedRevision: newest.revision };
    const oldest = await storage.listConversationsPage({ ...scopedContinuation, beforeCursor: newest.endCursor });
    if (oldest.reset) throw new Error('unexpected scoped conversation list reset');
    expect(oldest).toMatchObject({ total: 2, items: [{ conversationId: 'directory-0' }], hasMoreBefore: false, hasMoreAfter: true });
    for (const cursor of [{ beforeCursor: oldest.endCursor }, { afterCursor: newest.startCursor }]) {
      expect(await storage.listConversationsPage({ ...scopedContinuation, ...cursor })).toEqual({
        reset: false,
        revision: newest.revision,
        total: 2,
        items: [],
        hasMoreBefore: false,
        hasMoreAfter: false,
      });
    }
    for (const emptyScope of [{ definitionIds: [] }, { conversationIds: [] }]) {
      expect(await storage.listConversationsPage({ ...scopedOptions, query: emptyScope })).toMatchObject({ total: 0, items: [] });
    }

    expect(
      await storage.listConversationsPage({
        limit: 2,
        maxBytes: 256 * 1024,
        query: { definitionId: 'definition-odd' },
        beforeCursor: first.endCursor,
        expectedRevision: first.revision,
      }),
    ).toEqual({ reset: true, revision: first.revision });

    const exactBytes = Buffer.byteLength(canonicalJsonString(first), 'utf8');
    expect(
      await storage.listConversationsPage({
        limit: 2,
        maxBytes: exactBytes,
        query: { definitionId: 'definition-even', sourceChannelId: 'even' },
      }),
    ).toEqual(first);
    const smaller = await storage.listConversationsPage({
      limit: 2,
      maxBytes: exactBytes - 1,
      query: { definitionId: 'definition-even', sourceChannelId: 'even' },
    });
    if (smaller.reset) throw new Error('unexpected conversation list reset');
    expect(smaller.items).toHaveLength(1);
    expect(Buffer.byteLength(canonicalJsonString(smaller), 'utf8')).toBeLessThanOrEqual(exactBytes - 1);

    await initializeConversation(storage, 'directory-new', {
      definitionId: 'definition-even',
      lastMessageTimestamp: 10,
    });
    expect(
      await storage.listConversationsPage({
        limit: 2,
        maxBytes: 256 * 1024,
        beforeCursor: first.endCursor,
        expectedRevision: first.revision,
        query: { definitionId: 'definition-even', sourceChannelId: 'even' },
      }),
    ).toMatchObject({ reset: true });
  });

  it('appends and reads messages by conversation', async () => {
    const storage = new SQLiteAgentStorage();
    const msg1 = createMessage({ messageId: 'm1', content: 'hello' });
    const msg2 = createMessage({ messageId: 'm2', content: 'world', lamportClock: 2 });

    await persistMessages(storage, [msg1, msg2]);

    const msgs = await readAllMessages(storage, 'c1');
    expect(msgs.map((m) => m.messageId)).toEqual(['m1', 'm2']);
  });

  it('keyset-pages exact bounded full-content rows separately from list projections', async () => {
    const storage = new SQLiteAgentStorage();
    await persistMessages(storage, [
      createMessage({
        conversationId: 'full-content-page',
        messageId: 'full-1',
        turnId: 'full-1',
        timestamp: 1,
        lamportClock: 1,
        originSequence: 1,
        content: 'first',
      }),
      createMessage({
        conversationId: 'full-content-page',
        messageId: 'full-2',
        turnId: 'full-1',
        timestamp: 2,
        lamportClock: 2,
        originSequence: 2,
        role: 'assistant',
        content: 'second answer',
        parts: [{ type: 'text', text: 'second answer' }],
        reasoning_content: 'private chain of thought',
        metadata: { exact: { nested: true } },
      }),
      createMessage({
        conversationId: 'full-content-page',
        messageId: 'full-3',
        turnId: 'full-3',
        timestamp: 3,
        lamportClock: 3,
        originSequence: 3,
        content: 'third',
      }),
    ]);

    const full = await storage.getFullContentMessagePage('full-content-page', {
      limit: 2,
      maxBytes: 256 * 1024,
    });
    if (full.reset) throw new Error('unexpected full-content page reset');
    expect(full.items.map(item => item.messageId)).toEqual(['full-2', 'full-3']);
    expect(full.items[0]).toMatchObject({
      parts: [{ type: 'text', text: 'second answer' }],
      reasoning_content: 'private chain of thought',
      metadata: { exact: { nested: true } },
    });

    const interactive = await storage.getMessagePage('full-content-page', {
      limit: 2,
      maxBytes: 256 * 1024,
    });
    if (interactive.reset) throw new Error('unexpected interactive page reset');
    expect(interactive.items[0]).not.toHaveProperty('parts');
    expect(interactive.items[0]).not.toHaveProperty('reasoning_content');
    expect(interactive.items[0]).toMatchObject({
      reasoning: { text: '', hasMore: true },
    });

    const exactBytes = Buffer.byteLength(canonicalJsonString(full), 'utf8');
    expect(
      await storage.getFullContentMessagePage('full-content-page', {
        limit: 2,
        maxBytes: exactBytes,
      }),
    ).toEqual(full);
    const byteTrimmed = await storage.getFullContentMessagePage('full-content-page', {
      limit: 2,
      maxBytes: exactBytes - 1,
    });
    if (byteTrimmed.reset) throw new Error('unexpected byte-trimmed page reset');
    expect(byteTrimmed.items.map(item => item.messageId)).toEqual(['full-3']);
    expect(byteTrimmed.hasMoreBefore).toBe(true);

    const older = await storage.getFullContentMessagePage('full-content-page', {
      limit: 2,
      maxBytes: 256 * 1024,
      before: full.startCursor,
      expectedRevision: full.revision,
    });
    if (older.reset) throw new Error('unexpected older full-content page reset');
    expect(older.items.map(item => item.messageId)).toEqual(['full-1']);
    expect(
      await storage.getFullContentMessagePage('full-content-page', {
        limit: 2,
        maxBytes: 256 * 1024,
        before: full.startCursor,
        expectedRevision: 'stale',
      }),
    ).toMatchObject({ reset: true, revision: full.revision });

    const uncovered = await storage.getFullContentMessagePage('full-content-page', {
      direction: 'forward',
      limit: 2,
      maxBytes: 256 * 1024,
      afterCoveredVersion: { 'node-1': 1 },
    });
    if (uncovered.reset) throw new Error('unexpected uncovered page reset');
    expect(uncovered.items.map(item => item.messageId)).toEqual(['full-2', 'full-3']);

    await expect(storage.getFullContentMessagePage('full-content-page', {
      limit: 51,
      maxBytes: 256 * 1024,
    })).rejects.toThrow('invalid_conversation_message_page_options');
    await expect(storage.getFullContentMessagePage('full-content-page', {
      limit: 2,
      maxBytes: 256 * 1024 + 1,
    })).rejects.toThrow('invalid_conversation_message_page_options');
  });

  it('only marks list rows whose parts carry detail beyond text or reasoning', async () => {
    const storage = new SQLiteAgentStorage();
    await persistMessages(storage, [
      createMessage({
        conversationId: 'list-parts-marker',
        messageId: 'list-text',
        turnId: 'list-text',
        originSequence: 1,
        lamportClock: 1,
        timestamp: 1,
        role: 'assistant',
        content: 'short answer',
        parts: [{ type: 'text', text: 'short answer' }],
      }),
      createMessage({
        conversationId: 'list-parts-marker',
        messageId: 'list-reasoning',
        turnId: 'list-reasoning',
        originSequence: 2,
        lamportClock: 2,
        timestamp: 2,
        role: 'assistant',
        content: 'reasoned answer',
        parts: [{ type: 'reasoning', text: 'private reasoning' }],
        reasoning_content: 'private reasoning',
      }),
      createMessage({
        conversationId: 'list-parts-marker',
        messageId: 'list-tool',
        turnId: 'list-tool',
        originSequence: 3,
        lamportClock: 3,
        timestamp: 3,
        role: 'tool',
        content: 'tool output',
        parts: [{ type: 'tool-result', toolName: 'file-search', result: 'tool output' }],
      }),
    ]);

    const page = await storage.getMessagePage('list-parts-marker', {
      limit: 50,
      maxBytes: 256 * 1024,
    });
    if (page.reset) throw new Error('unexpected list-parts-marker page reset');
    expect(page.items).toHaveLength(3);
    expect(page.items.map(item => item.messageId).sort()).toEqual([
      'list-reasoning',
      'list-text',
      'list-tool',
    ]);
    const byId = new Map(page.items.map(item => [item.messageId, item]));
    expect(byId.get('list-text')?.metadata?.displayTruncation).toBeUndefined();
    expect(byId.get('list-reasoning')?.metadata?.displayTruncation).toBeUndefined();
    expect(byId.get('list-tool')?.metadata?.displayTruncation).toMatchObject({
      omittedFields: ['parts'],
      contentTruncated: true,
    });
  });

  it('bounds a giant Unicode row before interactive projection and full-content parsing', async () => {
    const storage = new SQLiteAgentStorage();
    const giant = createMessage({
      conversationId: 'giant-row',
      messageId: 'giant-row-1',
      turnId: 'giant-row-1',
      content: '😀'.repeat(300_000),
    });
    await persistMessages(storage, [giant]);

    const page = await storage.getMessagePage('giant-row', {
      limit: 1,
      maxBytes: 256 * 1024,
    });
    if (page.reset) throw new Error('unexpected giant row reset');
    expect(page.items).toHaveLength(1);
    expect(page.items[0].content.length).toBeLessThan(40_000);
    expect(page.items[0].metadata?.displayTruncation).toMatchObject({
      truncated: true,
      contentTruncated: true,
      omittedFields: [],
      originalEstimatedBytes: expect.any(Number),
    });
    expect(Buffer.byteLength(canonicalJsonString(page), 'utf8')).toBeLessThanOrEqual(256 * 1024);

    await expect(storage.getFullContentMessagePage('giant-row', {
      limit: 1,
      maxBytes: 256 * 1024,
    })).rejects.toThrow('conversation_full_content_message_page_exceeds_byte_budget');
    await expect(storage.getCompactionCandidatePage('giant-row', {
      afterCoveredVersion: {},
      maxMessages: 1,
      maxBytes: 256 * 1024,
    })).rejects.toThrow('compaction candidate message exceeds maxBytes');
  });

  it('persists compaction metadata and keyset-pages a long conversation', async () => {
    const storage = new SQLiteAgentStorage();
    const messages = Array.from({ length: 1_000 }, (_, index) =>
      createMessage({
        messageId: `long-${index.toString().padStart(4, '0')}`,
        conversationId: 'long',
        timestamp: 1_000 + index,
        lamportClock: index + 1,
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: `${index % 2 === 0 ? 'prompt' : 'response'} ${index}`,
        ...(index === 501
          ? { metadata: { contextCompaction: { droppedMessageCount: 500 } } }
          : {}),
      }));
    await storage.upsertConversationMetadata(createConversationMeta({
      conversationId: 'long',
      messageCount: 0,
    }));
    await persistMessages(storage, messages);

    const tail = await storage.getMessagePage('long', {
      limit: 50,
      maxBytes: 256 * 1024,
    });
    expect(tail.reset).toBe(false);
    if (tail.reset) throw new Error('unexpected message page reset');
    expect(tail.items).toHaveLength(50);
    expect(tail.items[0].messageId).toBe('long-0950');
    expect(tail.hasMoreBefore).toBe(true);
    expect(tail.hasMoreAfter).toBe(false);
    const older = await storage.getMessagePage('long', {
      limit: 50,
      maxBytes: 256 * 1024,
      before: tail.startCursor,
      expectedRevision: tail.revision,
    });
    if (older.reset) throw new Error('unexpected message page reset');
    expect(older.items.at(-1)?.messageId).toBe('long-0949');

    expect((await readAllMessages(storage, 'long'))[501].metadata).toEqual({
      contextCompaction: { droppedMessageCount: 500 },
    });
    const timeline = await storage.getConversationTimelinePage('long', {
      limit: 40,
      maxBytes: 256 * 1024,
    });
    if (timeline.reset) throw new Error('unexpected timeline reset');
    expect(timeline.totalMessages).toBe(1_000);
    expect(timeline.totalTurns).toBe(500);
    expect(timeline.items).toHaveLength(40);
    expect(timeline.items.at(-1)).toMatchObject({
      kind: 'message',
      messageId: 'long-0999',
      role: 'assistant',
    });
    expect(timeline.items.at(-1)).not.toHaveProperty('turnIndex');
  });

  it('uses one filtered index lookahead instead of rechecking both edges on initial reads', async () => {
    const storage = new SQLiteAgentStorage();
    try {
      await persistMessages(
        storage,
        [1, 2, 3].map(index =>
          createMessage({
            conversationId: 'edges',
            messageId: `edge-${index}`,
            timestamp: index,
            lamportClock: index,
          })
        ),
      );
      const db = (storage as unknown as { db: Database.Database }).db;
      const prepare = vi.spyOn(db, 'prepare');
      const options = { limit: 1, maxBytes: 65536, afterCoveredVersion: { 'node-1': 1 } };
      for (const method of ['getMessagePage', 'getFullContentMessagePage'] as const) {
        expect(await storage[method]('edges', options)).toMatchObject({
          items: [{ messageId: 'edge-3' }],
          hasMoreBefore: true,
          hasMoreAfter: false,
        });
        expect(await storage[method]('edges', { ...options, direction: 'forward' })).toMatchObject({
          items: [{ messageId: 'edge-2' }],
          hasMoreBefore: false,
          hasMoreAfter: true,
        });
        expect(await storage[method]('edges', { ...options, limit: 2 })).toMatchObject({
          hasMoreBefore: false,
          hasMoreAfter: false,
        });
      }
      expect(prepare.mock.calls.map(([sql]) => sql).join('\n')).not.toMatch(/SELECT 1 FROM messages\s+WHERE/iu);
    } finally {
      storage.close();
    }
  });

  it('scopes turn-detail rows, navigation probes and cursor membership to the requested turn', async () => {
    const storage = new SQLiteAgentStorage();
    await initializeConversation(storage, 'turn-pages');
    await storage.insertEventsIfAbsent(Array.from({ length: 5 }, (_, index) =>
      messageToConversationEvent(createMessage({
        conversationId: 'turn-pages',
        messageId: `message-${index}`,
        turnId: index === 3 ? 'message-1' : `message-${index}`,
        originNodeId: 'origin',
        originSequence: index + 1,
        timestamp: index + 1,
        lamportClock: index + 1,
        role: index === 3 ? 'assistant' : 'user',
        content: `message ${index}`,
      }))));
    const options = { turnId: 'message-1', limit: 1, maxBytes: 256 * 1024, direction: 'forward' as const };
    const first = await storage.getMessagePage('turn-pages', options);
    if (first.reset) throw new Error('unexpected reset');
    expect(first.items.map(item => item.messageId)).toEqual(['message-1']);
    expect(first.hasMoreBefore).toBe(false);
    expect(first.hasMoreAfter).toBe(true);
    const second = await storage.getMessagePage('turn-pages', { ...options, after: first.endCursor, expectedRevision: first.revision });
    if (second.reset) throw new Error('unexpected reset');
    expect(second.items.map(item => item.messageId)).toEqual(['message-3']);
    expect(second.hasMoreBefore).toBe(true);
    expect(second.hasMoreAfter).toBe(false);
    const all = await storage.getMessagePage('turn-pages', { ...options, turnId: undefined });
    if (all.reset) throw new Error('unexpected reset');
    expect(await storage.getMessagePage('turn-pages', { ...options, after: all.endCursor, expectedRevision: all.revision }))
      .toMatchObject({ reset: true });
    storage.close();
  });

  it('enforces canonical UTF-8 page bytes and revision-resets every visible mutation', async () => {
    const storage = new SQLiteAgentStorage();
    await initializeConversation(storage, 'message-revisions');
    await storage.insertEventsIfAbsent(Array.from({ length: 3 }, (_, index) =>
      messageToConversationEvent(createMessage({
        conversationId: 'message-revisions',
        messageId: `revision-${index + 1}`,
        turnId: `revision-${index + 1}`,
        originNodeId: 'origin',
        originSequence: index + 1,
        timestamp: index + 1,
        lamportClock: index + 1,
        role: 'user',
        content: `消息 😀 ${index + 1}`,
      }))));
    const full = await storage.getMessagePage('message-revisions', {
      limit: 3,
      maxBytes: 256 * 1024,
    });
    if (full.reset) throw new Error('unexpected message page reset');
    const exactBytes = Buffer.byteLength(canonicalJsonString(full), 'utf8');
    expect(
      await storage.getMessagePage('message-revisions', {
        limit: 3,
        maxBytes: exactBytes,
      }),
    ).toEqual(full);
    const trimmed = await storage.getMessagePage('message-revisions', {
      limit: 3,
      maxBytes: exactBytes - 1,
    });
    if (trimmed.reset) throw new Error('unexpected message page reset');
    expect(trimmed.items.length).toBeLessThan(3);
    expect(Buffer.byteLength(canonicalJsonString(trimmed), 'utf8')).toBeLessThanOrEqual(exactBytes - 1);

    await storage.insertEventsIfAbsent([messageToConversationEvent(createMessage({
      conversationId: 'message-revisions',
      messageId: 'revision-4',
      turnId: 'revision-4',
      originNodeId: 'origin',
      originSequence: 4,
      timestamp: 4,
      lamportClock: 4,
      role: 'user',
      content: 'four',
    }))]);
    expect(
      await storage.getMessagePage('message-revisions', {
        limit: 3,
        maxBytes: 256 * 1024,
        before: full.startCursor,
        expectedRevision: full.revision,
      }),
    ).toMatchObject({ reset: true });

    const afterInsert = await storage.getMessagePage('message-revisions', {
      limit: 3,
      maxBytes: 256 * 1024,
    });
    if (afterInsert.reset) throw new Error('unexpected message page reset');
    await storage.insertEventsIfAbsent([{
      eventId: 'revision-delete',
      conversationId: 'message-revisions',
      originNodeId: 'deleter',
      originSequence: 1,
      timestamp: 5,
      lamportClock: 5,
      kind: 'tombstone',
      targetTurnId: 'revision-2',
    }]);
    expect(
      await storage.getMessagePage('message-revisions', {
        limit: 3,
        maxBytes: 256 * 1024,
        before: afterInsert.startCursor,
        expectedRevision: afterInsert.revision,
      }),
    ).toMatchObject({ reset: true });

    const afterDelete = await storage.getMessagePage('message-revisions', {
      limit: 3,
      maxBytes: 256 * 1024,
    });
    if (afterDelete.reset) throw new Error('unexpected message page reset');
    await storage.insertEventsIfAbsent([{
      eventId: 'revision-summary',
      conversationId: 'message-revisions',
      originNodeId: 'compactor',
      originSequence: 1,
      timestamp: 6,
      lamportClock: 6,
      kind: 'compaction',
      mode: 'summary',
      boundary: {
        version: 2,
        coveredVersion: { origin: 4 },
        coveredMessageCountByOrigin: { origin: 4 },
        coveredUserTurnCountByOrigin: { origin: 4 },
        droppedMessageCount: 4,
        droppedTurnCount: 4,
      },
      summary: { turnId: 'revision-summary-turn', content: 'summary' },
    }]);
    expect(
      await storage.getMessagePage('message-revisions', {
        limit: 3,
        maxBytes: 256 * 1024,
        before: afterDelete.startCursor,
        expectedRevision: afterDelete.revision,
      }),
    ).toMatchObject({ reset: true });

    const db = (storage as unknown as { db: Database.Database }).db;
    const prepare = vi.spyOn(db, 'prepare');
    await expect(storage.getMessagePage('message-revisions', {
      limit: 81,
      maxBytes: 256 * 1024,
    })).rejects.toMatchObject({ code: 'INVALID' });
    await expect(storage.getMessagePage('message-revisions', {
      limit: 50,
      maxBytes: 4 * 1024 * 1024 + 1,
    })).rejects.toMatchObject({ code: 'INVALID' });
    expect(prepare).not.toHaveBeenCalled();
  });

  it('matches portable cursor direction, BINARY ordering, and timeline semantics', async () => {
    const cursorMessages = [
      createMessage({
        conversationId: 'cursor-order',
        messageId: 'same-a',
        originNodeId: 'a',
        timestamp: 10,
        lamportClock: 10,
      }),
      createMessage({
        conversationId: 'cursor-order',
        messageId: 'same-Z',
        originNodeId: 'Z',
        timestamp: 10,
        lamportClock: 10,
      }),
      ...Array.from({ length: 8 }, (_, index) =>
        createMessage({
          conversationId: 'cursor-order',
          messageId: `later-${index}`,
          timestamp: 20 + index,
          lamportClock: 20 + index,
        })),
    ];
    const cursorStorage = new SQLiteAgentStorage();
    await persistMessages(cursorStorage, cursorMessages);
    const forward = await cursorStorage.getMessagePage('cursor-order', {
      limit: 2,
      maxBytes: 256 * 1024,
      direction: 'forward',
    });
    if (forward.reset) throw new Error('unexpected message page reset');
    expect(forward.items.map(item => item.messageId)).toEqual(['same-Z', 'same-a']);
    const backwardAfter = await cursorStorage.getMessagePage('cursor-order', {
      limit: 2,
      maxBytes: 256 * 1024,
      after: {
        timestamp: 21,
        lamportClock: 21,
        originNodeId: 'node-1',
        messageId: 'later-1',
      },
      expectedRevision: forward.revision,
      direction: 'backward',
    });
    if (backwardAfter.reset) throw new Error('unexpected message page reset');
    expect(backwardAfter.items.map(item => item.messageId)).toEqual(['later-6', 'later-7']);

    const timelineMessages = Array.from({ length: 20 }, (_, index) =>
      createMessage({
        conversationId: 'timeline-parity',
        messageId: `timeline-${index}`,
        timestamp: 1_000 + index,
        lamportClock: index + 1,
        role: index % 2 === 0 ? 'user' : 'assistant',
        turnId: `timeline-${index % 2 === 0 ? index : index - 1}`,
        content: `  ${index % 2 === 0 ? 'prompt' : 'response'} ${index}\nmore detail`,
        ...(index === 5 ? { metadata: { note: 'mentions "contextCompaction" only' } } : {}),
      }));
    timelineMessages.push(createMessage({
      conversationId: 'timeline-parity',
      messageId: 'timeline-summary',
      timestamp: 1_007,
      lamportClock: 1_000,
      role: 'assistant',
      content: '  Earlier work summary',
      metadata: { contextCompaction: { droppedMessageCount: 8 } },
    }));
    await persistMessages(cursorStorage, timelineMessages);

    const timelineEvents = timelineMessages.map(messageToConversationEvent);
    const timelineOptions = { limit: 20, maxBytes: 256 * 1024 };
    const sqlite = await cursorStorage.getConversationTimelinePage(
      'timeline-parity',
      timelineOptions,
    );
    if (sqlite.reset) throw new Error('unexpected timeline reset');
    const portable = buildConversationTimelinePage(
      timelineEvents,
      'timeline-parity',
      timelineOptions,
      sqlite.revision,
    );
    expect(sqlite).toEqual(portable);
    expect(sqlite.items).toContainEqual(expect.objectContaining({
      kind: 'message',
      entryId: 'timeline-5',
      messageId: 'timeline-5',
      turnId: 'timeline-4',
      role: 'assistant',
      turnIndex: 2,
    }));
    const shortOptions = { limit: 4, maxBytes: 256 * 1024 };
    expect(await cursorStorage.getConversationTimelinePage('timeline-parity', shortOptions))
      .toEqual(buildConversationTimelinePage(
        timelineEvents,
        'timeline-parity',
        shortOptions,
        sqlite.revision,
      ));
  });

  it('keeps Unicode previews byte-identical when a reply arrives before its turn root', async () => {
    const storage = new SQLiteAgentStorage();
    await initializeConversation(storage, 'preview-parity');
    const messages = [
      createMessage({
        conversationId: 'preview-parity',
        messageId: 'preview-turn',
        turnId: 'preview-turn',
        originNodeId: 'preview-origin',
        originSequence: 1,
        timestamp: 1,
        lamportClock: 1,
        role: 'user',
        content: `\n \t \n${'a'.repeat(94)}😀suffix\nignored`,
      }),
      createMessage({
        conversationId: 'preview-parity',
        messageId: 'preview-answer',
        turnId: 'preview-turn',
        originNodeId: 'preview-origin',
        originSequence: 2,
        timestamp: 2,
        lamportClock: 2,
        role: 'assistant',
        content: `\n\n${'b'.repeat(94)}😀suffix`,
      }),
    ];
    const events = messages.map(messageToConversationEvent);
    await storage.insertEventsIfAbsent(events);
    const options = { limit: 50, maxBytes: 256 * 1024, previewLength: 96 };
    const incremental = await storage.getConversationTimelinePage('preview-parity', options);
    if (incremental.reset) throw new Error('unexpected timeline reset');
    expect(incremental).toEqual(buildConversationTimelinePage(
      events,
      'preview-parity',
      options,
      incremental.revision,
    ));
    expect(incremental.items).toEqual([
      expect.objectContaining({
        kind: 'message',
        messageId: 'preview-turn',
        role: 'user',
        preview: `${'a'.repeat(94)}…`,
        turnIndex: 0,
      }),
      expect.objectContaining({
        kind: 'message',
        messageId: 'preview-answer',
        turnId: 'preview-turn',
        actorId: 'preview-origin',
        actorLabel: 'preview-origin',
        preview: `${'b'.repeat(94)}…`,
        role: 'assistant',
        turnIndex: 0,
      }),
    ]);
    expect(JSON.stringify(incremental)).not.toContain('\uFFFD');

    const internal = storage as unknown as {
      db: Database.Database;
      timelinePreview(content: unknown): string;
    };
    expect(() => internal.timelinePreview({ content: 'not-a-string' }))
      .toThrow('timeline preview content must be a string');
    const replica = new SQLiteAgentStorage();
    await initializeConversation(replica, 'preview-parity');
    await replica.insertEventsIfAbsent([events[1]]);
    const previous = await replica.getConversationTimelinePage('preview-parity', options);
    if (previous.reset) throw new Error('unexpected timeline reset');
    await replica.insertEventsIfAbsent([events[0]]);
    const rebuilt = await replica.getConversationTimelinePage('preview-parity', options);
    if (rebuilt.reset) throw new Error('unexpected timeline reset');
    expect(rebuilt.revision).not.toBe(previous.revision);
    expect(rebuilt).toEqual(buildConversationTimelinePage(
      events,
      'preview-parity',
      options,
      rebuilt.revision,
    ));
    expect({ ...rebuilt, revision: incremental.revision })
      .toEqual(incremental);
    expect(
      await replica.getConversationTimelinePage('preview-parity', {
        ...options,
        beforeCursor: previous.endCursor,
        expectedRevision: previous.revision,
      }),
    ).toEqual({ reset: true, revision: rebuilt.revision });
    replica.close();

    const prepare = vi.spyOn(internal.db, 'prepare');
    await expect(storage.getConversationTimelinePage('preview-parity', {
      limit: 51,
      maxBytes: 256 * 1024,
    })).rejects.toThrow('invalid_conversation_timeline_page_limit');
    await expect(storage.getConversationTimelinePage('preview-parity', {
      limit: 50,
      maxBytes: 256 * 1024 + 1,
    })).rejects.toThrow('invalid_conversation_timeline_page_byte_budget');
    expect(prepare).not.toHaveBeenCalled();
  });

  it('atomically seeks bounded message windows around message and compaction timeline entries', async () => {
    const storage = new SQLiteAgentStorage();
    await initializeConversation(storage, 'around-window');
    const messages = Array.from({ length: 16 }, (_, index) => {
      const turn = Math.floor(index / 2);
      return createMessage({
        conversationId: 'around-window',
        messageId: index % 2 === 0 ? `around-turn-${turn}` : `around-answer-${turn}`,
        turnId: `around-turn-${turn}`,
        originNodeId: 'around-origin',
        originSequence: index + 1,
        timestamp: index + 1,
        lamportClock: index + 1,
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: `${index % 2 === 0 ? 'question' : 'answer'} ${turn}`,
      });
    });
    await storage.insertEventsIfAbsent(messages.map(messageToConversationEvent));
    const timeline = await storage.getConversationTimelinePage('around-window', {
      limit: 50,
      maxBytes: 256 * 1024,
    });
    if (timeline.reset) throw new Error('unexpected timeline reset');
    const marker = timeline.items.find(item => item.kind === 'message' && item.messageId === 'around-turn-4');
    if (!marker || marker.kind !== 'message') throw new Error('missing timeline message marker');

    const db = (storage as unknown as { db: Database.Database }).db;
    const prepare = vi.spyOn(db, 'prepare');
    const window = await storage.getMessageWindowAround('around-window', {
      focus: {
        kind: 'message',
        messageId: marker.messageId,
        turnId: marker.turnId,
        cursor: marker.cursor,
      },
      expectedRevision: timeline.revision,
      maxMessages: 5,
      maxBytes: 256 * 1024,
    });
    if (window.reset) throw new Error('unexpected message window reset');
    expect(window.items.length).toBeLessThanOrEqual(5);
    expect(window.items.map(item => item.turnId)).toContain('around-turn-4');
    expect(window.focus).toEqual({
      kind: 'message',
      messageId: 'around-turn-4',
      turnId: 'around-turn-4',
      cursor: marker.cursor,
    });
    expect(window.recenterAnchor).toEqual({
      messageId: 'around-turn-4',
      turnId: 'around-turn-4',
    });
    expect(prepare.mock.calls.length).toBeLessThanOrEqual(7);
    const aroundSql = prepare.mock.calls.map(call => call[0]).join('\n');
    expect(aroundSql).not.toMatch(/\bOFFSET\b|SELECT COUNT\(\*\).*prior/is);
    expect(aroundSql).not.toMatch(/SELECT message\.\*/g);
    expect(aroundSql).toMatch(/message\.messageId/);
    expect(aroundSql).toMatch(/<= \(\?, \?, \?, \?\)/);
    expect(aroundSql).toMatch(/> \(\?, \?, \?, \?\)/);
    prepare.mockRestore();

    const exactBytes = Buffer.byteLength(canonicalJsonString(window), 'utf8');
    expect(
      await storage.getMessageWindowAround('around-window', {
        focus: {
          kind: 'message',
          messageId: marker.messageId,
          turnId: marker.turnId,
          cursor: marker.cursor,
        },
        expectedRevision: timeline.revision,
        maxMessages: 5,
        maxBytes: exactBytes,
      }),
    ).toEqual(window);

    await storage.insertEventsIfAbsent([{
      eventId: 'around-summary',
      conversationId: 'around-window',
      originNodeId: 'around-compactor',
      originSequence: 1,
      timestamp: 9,
      lamportClock: 100,
      kind: 'compaction',
      mode: 'summary',
      boundary: {
        version: 2,
        coveredVersion: { 'around-origin': 8 },
        coveredMessageCountByOrigin: { 'around-origin': 8 },
        coveredUserTurnCountByOrigin: { 'around-origin': 4 },
        droppedMessageCount: 8,
        droppedTurnCount: 4,
      },
      summary: { turnId: 'around-summary-turn', content: 'Earlier context summary' },
    }]);
    const withCompaction = await storage.getConversationTimelinePage('around-window', {
      limit: 50,
      maxBytes: 256 * 1024,
    });
    if (withCompaction.reset) throw new Error('unexpected timeline reset');
    const compaction = withCompaction.items.find(item => item.kind === 'compaction');
    if (!compaction || compaction.kind !== 'compaction') throw new Error('missing compaction entry');
    const compactionWindow = await storage.getMessageWindowAround('around-window', {
      focus: { kind: 'timeline-entry', entryId: compaction.entryId, cursor: compaction.cursor },
      expectedRevision: withCompaction.revision,
      maxMessages: 5,
      maxBytes: 256 * 1024,
    });
    if (compactionWindow.reset) throw new Error('unexpected message window reset');
    expect(compactionWindow.focus).toMatchObject({
      kind: 'compaction',
      entry: { entryId: 'around-summary', cursor: compaction.cursor },
      nearestPosition: 'after',
      nearestMessageId: 'around-answer-4',
      nearestTurnId: 'around-turn-4',
    });
    expect(compactionWindow.recenterAnchor).toEqual({
      messageId: 'around-answer-4',
      turnId: 'around-turn-4',
    });
    expect(compactionWindow.items.length).toBeLessThanOrEqual(5);

    await storage.insertEventsIfAbsent([{
      eventId: 'around-delete',
      conversationId: 'around-window',
      originNodeId: 'around-deleter',
      originSequence: 1,
      timestamp: 101,
      lamportClock: 101,
      kind: 'tombstone',
      targetTurnId: 'around-turn-4',
    }]);
    expect(
      await storage.getMessageWindowAround('around-window', {
        focus: {
          kind: 'message',
          messageId: marker.messageId,
          turnId: marker.turnId,
          cursor: marker.cursor,
        },
        expectedRevision: withCompaction.revision,
        maxMessages: 5,
        maxBytes: 256 * 1024,
      }),
    ).toMatchObject({ reset: true });

    const controller = new AbortController();
    controller.abort(new Error('cancel around'));
    const abortedPrepare = vi.spyOn(db, 'prepare');
    await expect(storage.getMessageWindowAround('around-window', {
      focus: { kind: 'timeline-entry', entryId: compaction.entryId, cursor: compaction.cursor },
      expectedRevision: withCompaction.revision,
      maxMessages: 5,
      maxBytes: 256 * 1024,
    }, { signal: controller.signal })).rejects.toThrow('cancel around');
    expect(abortedPrepare).not.toHaveBeenCalled();
  });

  it('keeps a 10k-message tool-heavy timeline result and previews bounded', async () => {
    const storage = new SQLiteAgentStorage();
    const messages = Array.from({ length: 10_000 }, (_, index) => {
      const position = index % 5;
      const role: ChatMessage['role'] = position === 0 ? 'user' : position === 1 ? 'assistant' : 'tool';
      return createMessage({
        conversationId: 'tool-heavy',
        messageId: `heavy-${index.toString().padStart(5, '0')}`,
        timestamp: 10_000 + index,
        lamportClock: index + 1,
        role,
        turnId: `heavy-${(index - position).toString().padStart(5, '0')}`,
        content: role === 'tool' ? 'x'.repeat(4_096) : `${role} ${index}`,
      });
    });
    await persistMessages(storage, messages);

    const startedAt = performance.now();
    const timeline = await storage.getConversationTimelinePage('tool-heavy', {
      limit: 50,
      maxBytes: 256 * 1024,
      previewLength: 48,
    });
    const elapsedMs = performance.now() - startedAt;

    if (timeline.reset) throw new Error('unexpected timeline reset');
    expect(timeline.totalMessages).toBe(10_000);
    expect(timeline.totalTurns).toBe(2_000);
    expect(timeline.items).toHaveLength(50);
    expect(timeline.items.every(entry => entry.kind === 'compaction' || entry.preview.length <= 48)).toBe(true);
    expect(elapsedMs).toBeLessThan(5_000);
  });

  it('reuses prepared statements on the append hot path', async () => {
    const storage = new SQLiteAgentStorage();
    const db = (storage as unknown as { db: Database.Database }).db;
    await initializeConversation(storage, 'c1');
    const prepare = vi.spyOn(db, 'prepare');

    await storage.insertEventsIfAbsent([
      createMessage({ messageId: 'prepared-1' }),
      createMessage({ messageId: 'prepared-2', lamportClock: 2 }),
    ].map(messageToConversationEvent));

    expect(prepare).not.toHaveBeenCalled();
  });

  it('persists canonical toolCalls/attachments for a conversationId without a colon', async () => {
    const storage = new SQLiteAgentStorage();
    await persistMessages(storage, [
      createMessage({
        conversationId: 'noColon',
        messageId: 'm-nc',
        content: '123',
        toolCalls: [{ id: 't1', toolName: 'test', arguments: { x: 1 } }] as any,
        attachments: [{ contentHash: `sha256:${'a'.repeat(64)}`, filename: 'x', mimeType: 'text/plain', size: 1 }] as any,
      }),
    ]);
    const meta = await storage.getConversationMeta('noColon');
    expect(meta?.definitionId).toBe('memeloop:test-explicit');
    const msgs = await readAllMessages(storage, 'noColon');
    expect(msgs[0]?.toolCalls?.[0]?.id).toBe('t1');
    expect(msgs[0]?.attachments?.[0]?.contentHash).toBe(`sha256:${'a'.repeat(64)}`);
    expect(
      await storage.conversationReferencesAttachment(
        'noColon',
        `sha256:${'a'.repeat(64)}`,
      ),
    ).toBe(true);
    expect(
      await storage.conversationReferencesAttachment(
        'another-conversation',
        `sha256:${'a'.repeat(64)}`,
      ),
    ).toBe(false);
  });

  it('requires explicit definition metadata and never derives it from opaque conversation ids', async () => {
    const storage = new SQLiteAgentStorage();
    const message = createMessage({
      conversationId: 'opaque:with:many:colons',
      messageId: 'opaque-message',
      turnId: 'opaque-message',
      originNodeId: 'remote',
      originSequence: 2,
      lamportClock: 2,
      timestamp: 2,
    });
    await expect(storage.insertEventsIfAbsent([messageToConversationEvent(message)]))
      .rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(storage.appendLocalEvent({
      eventId: 'local-without-metadata',
      conversationId: 'opaque-local',
      originNodeId: 'local',
      timestamp: 1,
      kind: 'message',
      message: {
        messageId: 'local-without-metadata',
        turnId: 'local-without-metadata',
        role: 'user',
        parts: [{ type: 'text', text: 'must reject' }],
        content: 'must reject',
      },
    })).rejects.toMatchObject({ code: 'CONFLICT' });

    const metadata: ConversationEvent = {
      eventId: 'opaque-metadata',
      conversationId: 'opaque:with:many:colons',
      originNodeId: 'remote',
      originSequence: 1,
      lamportClock: 1,
      timestamp: 1,
      kind: 'metadataPatch',
      patch: { definitionId: 'definition-explicit', title: 'Opaque' },
    };
    // A remote sync page itself may be shuffled; the explicit metadata event
    // establishes identity for the whole atomic page without id parsing.
    await storage.insertEventsIfAbsent([messageToConversationEvent(message), metadata]);
    expect(await storage.getConversationMeta('opaque:with:many:colons'))
      .toMatchObject({ definitionId: 'definition-explicit', title: 'Opaque' });
    expect(await storage.getConversationMeta('opaque-local')).toBeNull();
    await expect(storage.upsertConversationMetadata(createConversationMeta({
      conversationId: 'invalid-definition',
      definitionId: '',
    }))).rejects.toMatchObject({ code: 'INVALID' });
    await expect(storage.insertEventsIfAbsent([{
      eventId: 'invalid-definition-patch',
      conversationId: 'opaque:with:many:colons',
      originNodeId: 'invalid-origin',
      originSequence: 1,
      lamportClock: 3,
      timestamp: 3,
      kind: 'metadataPatch',
      patch: { definitionId: { inferred: true } },
    } as unknown as ConversationEvent])).rejects.toMatchObject({ code: 'INVALID' });
    expect((await storage.getConversationMeta('opaque:with:many:colons'))?.definitionId)
      .toBe('definition-explicit');
  });

  it('persists and reads structured message parts', async () => {
    const storage = new SQLiteAgentStorage();
    await persistMessages(storage, [
      createMessage({
        messageId: 'm-parts',
        role: 'tool',
        content: 'Result from grep: found',
        parts: [{
          type: 'tool-result',
          toolName: 'file-search',
          parameters: { pattern: 'foo' },
          result: 'found',
        }],
      }),
    ]);

    const msgs = await readAllMessages(storage, 'c1');
    expect(msgs.find((message) => message.messageId === 'm-parts')?.parts).toEqual([
      expect.objectContaining({ type: 'tool-result', toolName: 'file-search', result: 'found' }),
    ]);
  });

  it('uses explicit metadata instead of inferring conversation semantics from an opaque id', async () => {
    const storage = new SQLiteAgentStorage();
    const cid = 'terminal:sess-xyz';
    await initializeConversation(storage, cid, { isUserInitiated: false });
    await storage.insertEventsIfAbsent([
      createMessage({
        messageId: 't1',
        conversationId: cid,
        role: 'tool',
        content: '[stdout] x',
      }),
    ].map(messageToConversationEvent));
    const meta = await storage.getConversationMeta(cid);
    expect(meta?.isUserInitiated).toBe(false);
  });

  it('persists and reads detailRef on messages', async () => {
    const storage = new SQLiteAgentStorage();
    const detailRef = {
      type: 'terminal-session' as const,
      sessionId: 'sess-1',
      nodeId: 'node-a',
      exitCode: 0,
    };
    await persistMessages(storage, [
      createMessage({
        messageId: 'm-dr',
        role: 'tool',
        content: 'summary',
        detailRef,
      }),
    ]);
    const msgs = await readAllMessages(storage, 'c1');
    expect(msgs[0]?.detailRef).toEqual(detailRef);
  });

  it('fails closed when opening a pre-event messages schema', () => {
    const dir = mkdtempSync(join(tmpdir(), 'memeloop-sqlite-'));
    const file = join(dir, 'legacy.db');
    const raw = new Database(file);
    raw.exec(`
      CREATE TABLE messages (
        messageId TEXT PRIMARY KEY,
        conversationId TEXT NOT NULL,
        originNodeId TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        lamportClock INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        partsJson TEXT,
        toolCallsJson TEXT,
        attachmentsJson TEXT
      );
    `);
    raw.close();

    expect(() => new SQLiteAgentStorage({ filename: file })).toThrow(
      'incompatible SQLite schema',
    );
  });

  it('commits the entire schema and all fencing triggers once, with no schema writes on reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'memeloop-sqlite-commits-'));
    const filename = join(dir, 'fresh.db');
    const lease = acquireWriterLease(filename);
    // In rollback-journal mode SQLite advances the file change counter once per
    // writing transaction. Hold the same lease so we measure only schema work.
    const changeCounter = () => readFileSync(filename).readUInt32BE(24);
    try {
      const before = changeCounter();
      new SQLiteAgentStorage({ filename, lease }).close();
      expect(changeCounter()).toBe(before + 1);
      new SQLiteAgentStorage({ filename, lease }).close();
      expect(changeCounter()).toBe(before + 1);
    } finally {
      lease.release();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rolls back schema and version and releases the writer if installing a fence fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'memeloop-sqlite-rollback-'));
    const filename = join(dir, 'retry.db');
    try {
      // CREATE TABLE IF NOT EXISTS accepts an existing view, but a BEFORE
      // trigger on it fails after the first tables and fences have been built.
      const raw = new Database(filename);
      try {
        raw.exec("CREATE VIEW local_conversation_settings AS SELECT 'key' AS key, 'value' AS value");
        expect(() => new SQLiteAgentStorage({ filename })).toThrow(/BEFORE trigger on view/i);
        expect(raw.pragma('user_version', { simple: true })).toBe(0);
        expect(raw.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger')").pluck().all()).toEqual(['memeloop_writer_lease']);
        expect(raw.prepare('SELECT held FROM memeloop_writer_lease').pluck().get()).toBe(0);
        raw.exec('DROP VIEW local_conversation_settings');
      } finally {
        raw.close();
      }
      new SQLiteAgentStorage({ filename }).close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates the immutable schema and every lease-fencing trigger from the schema contract', () => {
    const dir = mkdtempSync(join(tmpdir(), 'memeloop-sqlite-schema-contract-'));
    const file = join(dir, 'canonical.db');
    const storage = new SQLiteAgentStorage({ filename: file });
    const db: Database.Database = (storage as unknown as { db: Database.Database }).db;

    expect(Number(db.pragma('user_version', { simple: true }))).toBe(SQLITE_SCHEMA_VERSION);
    const tables = db.prepare<[], { name: string }>(`
      SELECT name FROM sqlite_master
      WHERE type = 'table'
        AND name NOT LIKE 'sqlite_%'
        AND name <> 'memeloop_writer_lease'
        AND name <> 'memeloop_agent_run_execution_leases'
      ORDER BY name
    `).all();
    expect(tables.map(row => row.name)).toEqual(Object.keys(CANONICAL_SQLITE_TABLE_COLUMNS).sort());
    for (const [table, columns] of Object.entries(CANONICAL_SQLITE_TABLE_COLUMNS)) {
      const actual = db.prepare<[], { name: string }>(`PRAGMA table_info(${table})`).all();
      expect(actual.map(column => column.name)).toEqual(columns);
    }

    const fencedTables = [
      'conversation_edit_drafts',
      'conversation_edit_forks',
      'local_conversation_settings',
      'pending_agent_sends',
      'conversations',
      'messages',
      'conversation_events',
      'conversation_event_sequences',
      'conversation_turn_tombstones',
      'conversation_metadata_fields',
      'agent_runs',
      'memeloop_agent_run_execution_leases',
      'conversation_timeline_state_v2',
      'conversation_timeline_entries_v2',
      'conversation_list_state_v2',
      'attachments',
      'attachment_sync_staging',
      'attachment_sync_chunks',
      'conversation_attachment_references',
      'agent_instances',
      'agent_definitions',
      'im_bindings',
      'permissions',
    ];
    const expectedTriggers = fencedTables.flatMap(table => ['insert', 'update', 'delete'].map(operation => `memeloop_fence_${table}_${operation}`)).sort();
    const triggers = db.prepare<[], { name: string; sql: string }>(`
      SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name
    `).all();
    expect(triggers.map(trigger => trigger.name)).toEqual(expectedTriggers);
    expect(triggers.every(trigger =>
      trigger.sql.includes('memeloop_writer_token()') &&
      trigger.sql.includes('memeloop_raise_stale_epoch()')
    )).toBe(true);
    storage.close();
  });

  it('accepts only a fresh canonical schema version and exact table/column shape', () => {
    const dir = mkdtempSync(join(tmpdir(), 'memeloop-sqlite-schema-'));
    const canonical = join(dir, 'canonical.db');
    const canonicalStorage = new SQLiteAgentStorage({ filename: canonical });
    canonicalStorage.close();
    const makeCanonical = (suffix: string): string => {
      const file = join(dir, `${suffix}.db`);
      copyFileSync(canonical, file);
      return file;
    };

    const oldVersion = makeCanonical('old-version');
    const oldDb = new Database(oldVersion);
    oldDb.pragma('user_version = 0');
    oldDb.close();
    expect(() => new SQLiteAgentStorage({ filename: oldVersion })).toThrow(/version 0/);

    const extraTable = makeCanonical('extra-table');
    const extraDb = new Database(extraTable);
    extraDb.exec('CREATE TABLE legacy_alias (value TEXT)');
    extraDb.close();
    expect(() => new SQLiteAgentStorage({ filename: extraTable })).toThrow(/tables differ/);

    const missingTable = makeCanonical('missing-table');
    const missingDb = new Database(missingTable);
    missingDb.exec('DROP TABLE attachments');
    missingDb.close();
    expect(() => new SQLiteAgentStorage({ filename: missingTable })).toThrow(/tables differ/);

    const extraColumn = makeCanonical('extra-column');
    const extraColumnDb = new Database(extraColumn);
    extraColumnDb.exec('ALTER TABLE messages ADD COLUMN legacyContent TEXT');
    extraColumnDb.close();
    expect(() => new SQLiteAgentStorage({ filename: extraColumn })).toThrow(/columns differ for messages/);

    const reorderedColumn = makeCanonical('reordered-column');
    const reorderedDb = new Database(reorderedColumn);
    reorderedDb.exec('ALTER TABLE messages RENAME TO messages_old');
    reorderedDb.exec(`
      CREATE TABLE messages (
        conversationId TEXT NOT NULL,
        messageId TEXT PRIMARY KEY,
        originNodeId TEXT NOT NULL,
        originSequence INTEGER NOT NULL,
        turnId TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        lamportClock INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        partsJson TEXT,
        toolCallsJson TEXT,
        attachmentsJson TEXT,
        detailRefJson TEXT,
        reasoningContent TEXT,
        contentType TEXT,
        hidden INTEGER,
        duration INTEGER,
        metadataJson TEXT,
        canonicalBytes INTEGER NOT NULL,
        canonicalJson TEXT
      )
    `);
    reorderedDb.exec('DROP TABLE messages_old');
    reorderedDb.close();
    expect(() => new SQLiteAgentStorage({ filename: reorderedColumn })).toThrow(/columns differ for messages/);
  });

  it('upserts conversation metadata and insertMessagesIfAbsent merges without duplicate', async () => {
    const storage = new SQLiteAgentStorage();
    const meta = createConversationMeta({ conversationId: 'c-merge', messageCount: 0 });
    await storage.upsertConversationMetadata(meta);
    const m1 = createMessage({
      conversationId: 'c-merge',
      messageId: 'mid-1',
      lamportClock: 1,
    });
    const m2 = createMessage({
      conversationId: 'c-merge',
      messageId: 'mid-2',
      lamportClock: 2,
    });
    await persistMessages(storage, [m1, m2]);
    await persistMessages(storage, [m1]);
    const msgs = await readAllMessages(storage, 'c-merge');
    expect(msgs).toHaveLength(2);
    const list = await storage.listConversationsPage({ limit: 50, maxBytes: 256 * 1024 });
    if (list.reset) throw new Error('unexpected conversation list reset');
    const row = list.items.find((c) => c.conversationId === 'c-merge');
    expect(row?.messageCount).toBe(2);
  });

  it('allows a directory-only tool choice until the first event winner and ignores stale snapshots thereafter', async () => {
    const storage = new SQLiteAgentStorage({ filename: ':memory:' });
    try {
      const wiki = { type: 'wiki' as const, nodeId: 'node', workspaceId: 'notes' };
      const snapshot = createConversationMeta({ disabledTools: ['bash'], resources: [wiki, wiki], originClock: 50 });
      await storage.upsertConversationMetadata(snapshot);
      await storage.upsertConversationMetadata(createConversationMeta());
      expect((await storage.getConversationMeta('c1'))?.disabledTools).toEqual(['bash']);
      expect((await storage.getConversationMeta('c1'))?.resources).toEqual([wiki]);
      await storage.upsertConversationMetadata({ ...snapshot, disabledTools: [] });
      expect((await storage.getConversationMeta('c1'))?.disabledTools).toEqual([]);
      await storage.appendLocalEvent({
        kind: 'metadataPatch',
        eventId: 'selection',
        originNodeId: 'owner',
        timestamp: 1,
        conversationId: 'c1',
        patch: { disabledTools: ['file-write'], resources: [] },
      });
      await storage.upsertConversationMetadata(snapshot);
      expect((await storage.getConversationMeta('c1'))?.disabledTools).toEqual(['file-write']);
      expect((await storage.getConversationMeta('c1'))?.resources).toEqual([]);
      await expect(storage.upsertConversationMetadata({ ...snapshot, resources: [{ ...wiki, nodeId: '' }] })).rejects.toThrow('invalid conversation resources');
      await expect(storage.upsertConversationMetadata({ ...snapshot, disabledTools: [''] })).rejects.toThrow('invalid conversation disabledTools');
    } finally {
      storage.close();
    }
  });

  it('upsertConversationMetadata stores instanceDelta + sourceChannel and insertMessagesIfAbsent handles empty', async () => {
    const storage = new SQLiteAgentStorage();
    await storage.upsertConversationMetadata(
      createConversationMeta({
        conversationId: 'c-meta',
        instanceDelta: { contributions: { prompts: [] }, toolPolicy: { disabledTools: ['file-write'] } },
        sourceChannel: { channelId: 'ch', imUserId: 'u', platform: 'telegram' } as any,
        isUserInitiated: false,
      }),
    );
    const meta = await storage.getConversationMeta('c-meta');
    expect(meta?.instanceDelta).toEqual({ contributions: { prompts: [] }, toolPolicy: { disabledTools: ['file-write'] } });
    expect((meta as any)?.sourceChannel?.channelId).toBe('ch');
    await persistMessages(storage, []);
  });

  it('saves and reads attachments by contentHash', async () => {
    const storage = new SQLiteAgentStorage();
    const ref: AttachmentReference = {
      contentHash: `sha256:${createHash('sha256').update('abc').digest('hex')}`,
      filename: 'a.txt',
      mimeType: 'text/plain',
      size: 3,
    };

    await storage.saveAttachment(ref, Buffer.from('abc'));

    const loaded = await storage.getAttachment(ref.contentHash);
    expect(loaded).not.toBeNull();
    expect(loaded?.filename).toBe('a.txt');
    storage.close();
  });

  it('returns bytes or null and never replaces a content hash with unrelated bytes', async () => {
    const storage = new SQLiteAgentStorage();
    expect(await storage.readAttachmentData('missing')).toBeNull();
    const ref = { contentHash: `sha256:${createHash('sha256').update(Buffer.from([1, 2, 3])).digest('hex')}`, filename: 'r.bin', mimeType: 'application/octet-stream', size: 3 };
    await storage.saveAttachment(ref, new Uint8Array([1, 2, 3]));
    const data1 = await storage.readAttachmentData(ref.contentHash);
    expect(Array.from(data1 ?? [])).toEqual([1, 2, 3]);
    await expect(storage.saveAttachment({ ...ref, size: 1 }, new Uint8Array([9]))).rejects.toThrow('attachment_hash_mismatch');
    const data2 = await storage.readAttachmentData(ref.contentHash);
    expect(Array.from(data2 ?? [])).toEqual([1, 2, 3]);
    storage.close();
  });

  it('seedAgentDefinitions + getAgentDefinition round-trip', async () => {
    const storage = new SQLiteAgentStorage();
    const def: AgentDefinition = {
      id: 'memeloop:seed-test',
      name: 'Seed',
      description: 'd',
      workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
      contributions: { prompts: [{ id: 'system', role: 'system', text: 'sys' }], promptTrees: { review: [] } },
      workflowInputs: { path: 'local' },
      toolPolicy: { disabledTools: ['file-write'], options: { 'file-read': { limit: 2 } } },
    };
    storage.seedAgentDefinitions([def]);
    const loaded = await storage.getAgentDefinition('memeloop:seed-test');
    expect(loaded).toStrictEqual(def);
    expect(await storage.getAgentDefinition('missing')).toBeNull();
  });

  it('rejects invalid definitions before seeding any rows and ignores invalid stored shapes', async () => {
    const storage = new SQLiteAgentStorage();
    const valid = { id: 'ok', name: 'Test', description: '' };
    const invalid = { ...valid, id: 'bad', tools: [] };
    expect(() => {
      storage.seedAgentDefinitions([valid, invalid]);
    }).toThrow();
    expect(await storage.getAgentDefinition('ok')).toBeNull();
    const db = (storage as any).db;
    db.prepare('INSERT INTO agent_definitions (definitionId, definitionJson, updatedAt) VALUES (?, ?, ?)').run('bad', JSON.stringify(invalid), 1);
    expect(await storage.getAgentDefinition('bad')).toBeNull();
    storage.close();
  });

  it('getAgentDefinition returns null on invalid JSON row', async () => {
    const storage = new SQLiteAgentStorage();

    const db: any = (storage as any).db;
    db.prepare(
      `INSERT OR REPLACE INTO agent_definitions (definitionId, definitionJson, updatedAt) VALUES (?, ?, ?);`,
    ).run('bad', '{not-json', Date.now());
    expect(await storage.getAgentDefinition('bad')).toBeNull();
  });

  it('saveAgentInstance stores definitionDeltaJson null/defined', async () => {
    const storage = new SQLiteAgentStorage();
    await storage.saveAgentInstance({
      instanceId: 'i1',
      definitionId: 'd1',
      nodeId: 'n1',
      conversationId: 'c1',
      createdAt: 1,
      updatedAt: 2,
    } as any);
    await storage.saveAgentInstance({
      instanceId: 'i2',
      definitionId: 'd2',
      nodeId: 'n1',
      conversationId: 'c2',
      createdAt: 1,
      updatedAt: 2,
      definitionDelta: { contributions: { prompts: [] }, workflowInputs: { note: 'local' }, toolPolicy: { disabledTools: ['file-read'] } },
    } as any);
  });

  it('persists IM binding pendingQuestionId', async () => {
    const storage = new SQLiteAgentStorage();
    await storage.setImBinding({
      channelId: 'ch1',
      imUserId: 'u1',
      activeConversationId: 'conv1',
      createdAt: 123,
      pendingQuestionId: 'q1',
    });
    const row = await storage.getImBinding('ch1', 'u1');
    expect(row?.pendingQuestionId).toBe('q1');
    expect(row?.createdAt).toBe(123);
    await storage.setImBinding({
      channelId: 'ch1',
      imUserId: 'u1',
      activeConversationId: 'conv1',
      createdAt: 999,
    });
    const cleared = await storage.getImBinding('ch1', 'u1');
    expect(cleared?.pendingQuestionId).toBeUndefined();
    expect(cleared?.createdAt).toBe(123);
  });

  it('getImBinding returns null when missing', async () => {
    const storage = new SQLiteAgentStorage();
    expect(await storage.getImBinding('none', 'u')).toBeNull();
  });

  it('getMaxLamportClockForConversation uses SQL MAX', async () => {
    const storage = new SQLiteAgentStorage();
    await persistMessages(storage, [
      createMessage({ messageId: 'a', lamportClock: 7 }),
      createMessage({ messageId: 'b', lamportClock: 42, content: 'x' }),
    ]);
    const max = await storage.getMaxLamportClockForConversation('c1');
    expect(max).toBe(42);
  });

  it('restores the durable event frontier and Lamport clock after reopening', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'memeloop-lamport-reopen-'));
    const filename = join(directory, 'agent.db');
    const storage = new SQLiteAgentStorage({ filename });
    await initializeConversation(storage, 'durable-clock');
    await storage.insertEventsIfAbsent([
      {
        eventId: 'remote-metadata-1',
        conversationId: 'durable-clock',
        originNodeId: 'remote-peer',
        originSequence: 1,
        lamportClock: 80,
        timestamp: 80,
        kind: 'metadataPatch',
        patch: { title: 'remote title' },
      },
      {
        eventId: 'remote-tombstone-2',
        conversationId: 'durable-clock',
        originNodeId: 'remote-peer',
        originSequence: 2,
        lamportClock: 90,
        timestamp: 90,
        kind: 'tombstone',
        targetTurnId: 'remote-deleted-turn',
      },
    ]);
    expect(await nextLamportClockForConversation(storage, 'durable-clock')).toBe(91);
    storage.close();

    const reopened = new SQLiteAgentStorage({ filename });
    try {
      expect(await nextLamportClockForConversation(reopened, 'durable-clock')).toBe(91);
      await expect(reopened.getEventVersionFrontierPage({ limit: 10 })).resolves.toEqual({
        items: [{
          conversationId: 'durable-clock',
          originNodeId: 'remote-peer',
          maxContiguousOriginSequence: 2,
        }],
      });
      await expect(reopened.appendLocalEvent({
        eventId: 'local-metadata-1',
        conversationId: 'durable-clock',
        originNodeId: 'local-peer',
        timestamp: 91,
        kind: 'metadataPatch',
        patch: { title: 'local title' },
      })).resolves.toMatchObject({
        originSequence: 1,
        lamportClock: 91,
      });
    } finally {
      reopened.close();
    }
  });

  it('does not let a stale UI metadata snapshot delete remotely merged messages', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'memeloop-remote-merge-reopen-'));
    const filename = join(directory, 'agent.db');
    const storage = new SQLiteAgentStorage({ filename });
    await initializeConversation(storage, 'remote-merge');
    const remote = createMessage({
      conversationId: 'remote-merge',
      messageId: 'remote-message',
      turnId: 'remote-message',
      originNodeId: 'remote-peer',
      originSequence: 1,
      lamportClock: 7,
      content: 'durable remote content',
    });
    await storage.insertEventsIfAbsent([messageToConversationEvent(remote)]);

    // A renderer/UI snapshot may lag behind sync and still report zero visible
    // messages. Metadata is an independent projection and must never replace
    // the authoritative append-only event log.
    await storage.upsertConversationMetadata(createConversationMeta({
      conversationId: 'remote-merge',
      title: 'stale UI snapshot',
      messageCount: 0,
      originNodeId: 'local-peer',
      originClock: 0,
    }));
    expect(await readAllMessages(storage, 'remote-merge')).toEqual([
      expect.objectContaining({
        messageId: 'remote-message',
        content: 'durable remote content',
        originNodeId: 'remote-peer',
      }),
    ]);
    storage.close();

    const reopened = new SQLiteAgentStorage({ filename });
    try {
      expect(await readAllMessages(reopened, 'remote-merge')).toEqual([
        expect.objectContaining({
          messageId: 'remote-message',
          content: 'durable remote content',
          originNodeId: 'remote-peer',
        }),
      ]);
    } finally {
      reopened.close();
    }
  });

  it('budgets compaction by canonical message bytes, not the larger stored event envelope', async () => {
    const storage = new SQLiteAgentStorage();
    try {
      const message = createMessage({ messageId: 'message-"一"', content: 'résumé\n🧭' });
      await persistMessages(storage, [message]);
      const maxBytes = Buffer.byteLength(canonicalJsonString(message));
      const options = { afterCoveredVersion: {}, maxMessages: 1, maxBytes };
      await expect(storage.getCompactionCandidatePage(message.conversationId, options))
        .resolves.toMatchObject({ messages: [message], hasMore: false });
      await expect(storage.getCompactionCandidatePage(message.conversationId, { ...options, maxBytes: maxBytes - 1 }))
        .rejects.toMatchObject({ code: 'EXHAUSTED' });
    } finally {
      storage.close();
    }
  });

  it('pages compaction candidates across controls and tombstones with exact origin counts', async () => {
    const storage = new SQLiteAgentStorage();
    await initializeConversation(storage, 'coverage');
    const base = {
      conversationId: 'coverage',
      timestamp: 1,
      lamportClock: 1,
    };
    const message = (
      eventId: string,
      originNodeId: string,
      originSequence: number,
      role: 'user' | 'assistant',
      turnId = eventId,
    ): ConversationEvent => ({
      ...base,
      eventId,
      originNodeId,
      originSequence,
      lamportClock: originSequence,
      timestamp: originSequence,
      kind: 'message',
      message: {
        messageId: eventId,
        turnId,
        role,
        parts: [{ type: 'text', text: eventId }],
        content: eventId,
      },
    });
    const events: ConversationEvent[] = [
      message('a-1', 'a', 1, 'user'),
      { ...base, eventId: 'a-control', originNodeId: 'a', originSequence: 2, lamportClock: 2, timestamp: 2, kind: 'metadataPatch', patch: { title: 'covered' } },
      message('a-3-hidden', 'a', 3, 'user'),
      message('a-4', 'a', 4, 'assistant', 'a-1'),
      message('a-5', 'a', 5, 'assistant', 'a-1'),
      message('b-1', 'b', 1, 'user'),
      { ...base, eventId: 'b-tombstone', originNodeId: 'b', originSequence: 2, lamportClock: 2, timestamp: 2, kind: 'tombstone', targetTurnId: 'a-3-hidden' },
    ];
    await storage.insertEventsIfAbsent(events);

    const first = await storage.getCompactionCandidatePage('coverage', {
      afterCoveredVersion: {},
      maxMessages: 2,
      maxBytes: 256 * 1024,
    });
    expect(first).toMatchObject({
      messages: [{ messageId: 'a-1' }, { messageId: 'a-4' }],
      nextCoveredVersion: { a: 4 },
      newlyCoveredMessageCountByOrigin: { a: 2 },
      newlyCoveredUserTurnCountByOrigin: { a: 1 },
      hasMore: true,
    });

    const second = await storage.getCompactionCandidatePage('coverage', {
      afterCoveredVersion: { a: 4, b: 2 },
      maxMessages: 50,
      maxBytes: 256 * 1024,
    });
    expect(second).toMatchObject({
      messages: [{ messageId: 'a-5' }],
      nextCoveredVersion: { a: 5, b: 2 },
      newlyCoveredMessageCountByOrigin: { a: 1 },
      newlyCoveredUserTurnCountByOrigin: {},
      hasMore: false,
    });
  });

  it('syncs raw compaction controls and invalidates a summary after a later remote tombstone', async () => {
    const source = new SQLiteAgentStorage();
    const destination = new SQLiteAgentStorage();
    const boundary = {
      version: 2 as const,
      coveredVersion: { 'message-origin': 1 },
      coveredMessageCountByOrigin: { 'message-origin': 1 },
      coveredUserTurnCountByOrigin: { 'message-origin': 1 },
      droppedMessageCount: 1,
      droppedTurnCount: 1,
    };
    const initialEvents: ConversationEvent[] = [
      {
        eventId: 'redaction-sync-metadata',
        conversationId: 'redaction-sync',
        originNodeId: 'metadata-origin',
        originSequence: 1,
        lamportClock: 1,
        timestamp: 0,
        kind: 'metadataPatch',
        patch: { definitionId: 'memeloop:test-explicit' },
      },
      {
        eventId: 'coverage-sync-metadata',
        conversationId: 'coverage-sync',
        originNodeId: 'metadata-origin',
        originSequence: 1,
        lamportClock: 1,
        timestamp: 0,
        kind: 'metadataPatch',
        patch: { definitionId: 'memeloop:test-explicit' },
      },
      {
        eventId: 'message-before-summary',
        conversationId: 'redaction-sync',
        originNodeId: 'message-origin',
        originSequence: 1,
        lamportClock: 1,
        timestamp: 1,
        kind: 'message',
        message: {
          messageId: 'message-before-summary',
          turnId: 'message-before-summary',
          role: 'user',
          parts: [{ type: 'text', text: 'erase me later' }],
          content: 'erase me later',
        },
      },
      {
        eventId: 'summary-before-delete',
        conversationId: 'redaction-sync',
        originNodeId: 'summary-origin',
        originSequence: 1,
        lamportClock: 2,
        timestamp: 2,
        kind: 'compaction',
        mode: 'summary',
        boundary,
        summary: { turnId: 'summary-turn', content: 'polluted summary' },
      },
      {
        eventId: 'coverage-control',
        conversationId: 'coverage-sync',
        originNodeId: 'coverage-origin',
        originSequence: 1,
        lamportClock: 1,
        timestamp: 1,
        kind: 'compaction',
        mode: 'coverage-only',
        boundary: {
          version: 2,
          coveredVersion: { 'covered-origin': 1 },
          coveredMessageCountByOrigin: { 'covered-origin': 1 },
          coveredUserTurnCountByOrigin: { 'covered-origin': 1 },
          droppedMessageCount: 1,
          droppedTurnCount: 1,
        },
        summary: null,
      },
    ];
    expect(initialEvents.every(isConversationEvent)).toBe(true);
    await source.insertEventsIfAbsent(initialEvents);

    await syncSqliteStores('destination', destination, 'source', source);
    expect(
      await destination.getRetainedCompactionControls('redaction-sync', {
        limit: 32,
        maxBytes: 1024 * 1024,
      }),
    ).toMatchObject({
      invalidated: false,
      items: [{ eventId: 'summary-before-delete', mode: 'summary' }],
    });
    const coverageEvents = (await destination.getConversationEventPage('coverage-sync', {
      limit: 8,
      direction: 'forward',
    })).items;
    expect(coverageEvents.find(event => event.eventId === 'coverage-control'))
      .toMatchObject({ eventId: 'coverage-control', mode: 'coverage-only', summary: null });
    expect(await readAllMessages(destination, 'coverage-sync')).toEqual([]);

    await source.insertEventsIfAbsent([{
      eventId: 'delete-after-summary',
      conversationId: 'redaction-sync',
      originNodeId: 'delete-origin',
      originSequence: 1,
      lamportClock: 3,
      timestamp: 3,
      kind: 'tombstone',
      targetTurnId: 'message-before-summary',
      reason: 'redaction',
    }]);
    await syncSqliteStores('destination', destination, 'source', source);

    expect(
      await destination.getRetainedCompactionControls('redaction-sync', {
        limit: 32,
        maxBytes: 1024 * 1024,
      }),
    ).toEqual({ items: [], invalidated: true, hasMore: false });
  });

  it('preserves the accepted outbox and clears it on cancellation', async () => {
    const storage = new SQLiteAgentStorage();
    const identity = {
      runId: 'waiting-run',
      conversationId: 'conversation',
      definitionId: 'definition-1',
      turnId: 'waiting-turn',
      requestPeerId: 'peer',
      requestId: 'send-request',
      payloadDigest: 'a'.repeat(64),
      acceptedAt: 10,
      updatedAt: 10,
    };
    const pendingSend = { message: 'next', order: 4, sendMode: 'shorten', compactFirst: true };
    await storage.createOrGet({ ...identity, state: 'accepted', pendingSend });
    expect((await storage.get(identity.runId))?.pendingSend).toEqual(pendingSend);
    expect(await storage.transition(identity.runId, ['accepted'], { ...identity, state: 'cancelled', finishedAt: 11, updatedAt: 11 })).toBe(true);
    expect(await storage.get(identity.runId)).not.toHaveProperty('pendingSend');
    storage.close();
  });

  it('persists run idempotency and enforces lifecycle CAS across restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memeloop-runs-'));
    const file = join(dir, 'runs.db');
    const accepted: AgentRunRecord = {
      runId: 'run-1',
      conversationId: 'run-conversation',
      definitionId: 'definition',
      turnId: 'turn-1',
      requestPeerId: 'peer',
      requestId: 'request',
      payloadDigest: 'digest',
      state: 'accepted',
      acceptedAt: 1,
      updatedAt: 1,
    };
    const storage = new SQLiteAgentStorage({ filename: file });
    expect(await storage.createOrGet(accepted)).toEqual(accepted);
    expect(await storage.createOrGet({ ...accepted, runId: 'ignored-same-request' })).toEqual(accepted);
    await expect(storage.createOrGet({
      ...accepted,
      runId: 'drift',
      payloadDigest: 'different',
    })).rejects.toThrow('payload drift');
    expect(
      await storage.transition('run-1', ['accepted'], {
        ...accepted,
        state: 'completed',
        updatedAt: 2,
      }),
    ).toBe(false);
    const queued = { ...accepted, state: 'queued' as const, updatedAt: 2 };
    expect(await transitionAsExecutor(storage, 'run-1', ['accepted'], queued)).toBe(true);
    expect(
      await storage.transition('run-1', ['accepted'], {
        ...queued,
        state: 'cancelled',
        updatedAt: 3,
      }),
    ).toBe(false);
    const failedAccepted: AgentRunRecord = {
      ...accepted,
      runId: 'run-failed',
      turnId: 'turn-failed',
      requestId: 'request-failed',
    };
    const failed: AgentRunRecord = {
      ...failedAccepted,
      state: 'failed',
      updatedAt: 3,
      finishedAt: 3,
      error: {
        code: 'INTERNAL',
        messageKey: 'agent.run.error.internal',
        retryable: false,
        diagnosticId: 'diagnostic-failed-transition',
      },
    };
    expect(await storage.createOrGet(failedAccepted)).toEqual(failedAccepted);
    expect(await transitionAsExecutor(storage, 'run-failed', ['accepted'], failed)).toBe(true);
    expect(await storage.get('run-failed')).toEqual(failed);
    storage.close();

    const reopened = new SQLiteAgentStorage({ filename: file });
    expect(await reopened.get('run-1')).toEqual(queued);
    expect(await reopened.getByTurn('run-conversation', 'turn-1', 'peer')).toEqual(queued);
    expect(await reopened.listActive()).toEqual([queued]);
    expect(await reopened.get('run-failed')).toEqual(failed);
    reopened.close();
  });

  it('uses a durable execution fence to reject a stale runtime after takeover', async () => {
    const storage = new SQLiteAgentStorage();
    const now = Date.now();
    const accepted: AgentRunRecord = {
      runId: 'fenced-run',
      conversationId: 'fenced-conversation',
      definitionId: 'definition',
      turnId: 'fenced-turn',
      requestPeerId: 'peer',
      requestId: 'fenced-request',
      payloadDigest: 'fenced-digest',
      state: 'accepted',
      acceptedAt: now,
      updatedAt: now,
    };
    await storage.createOrGet(accepted);
    const first = await storage.claimExecution('fenced-run', 'runtime:first', now, 10_000);
    expect(first).toMatchObject({ fencingEpoch: 1 });
    expect(await storage.claimExecution('fenced-run', 'runtime:second', now + 1, 10_000)).toBeUndefined();
    const second = await storage.claimExecution('fenced-run', 'runtime:second', now + 10_001, 10_000);
    expect(second).toMatchObject({ fencingEpoch: 2 });
    const queued = { ...accepted, state: 'queued' as const, updatedAt: now + 10_001 };
    expect(await storage.transition('fenced-run', ['accepted'], queued)).toBe(false);
    expect(await storage.transition('fenced-run', ['accepted'], queued, { executionLease: first! })).toBe(false);
    expect(await storage.transition('fenced-run', ['accepted'], queued, { executionLease: second! })).toBe(true);
    storage.close();
  });

  it('keeps local allocation gap-free across retries, drift, and batch rollback', async () => {
    const storage = new SQLiteAgentStorage();
    await initializeConversation(storage, 'atomic');
    const draft = {
      eventId: 'local-1',
      conversationId: 'atomic',
      originNodeId: 'local-node',
      timestamp: 1,
      kind: 'message' as const,
      message: {
        messageId: 'local-1',
        turnId: 'local-1',
        role: 'user' as const,
        parts: [{ type: 'text' as const, text: 'one' }],
        content: 'one',
      },
    };
    const first = await storage.appendLocalEvent(draft);
    expect((await storage.appendLocalEvent(draft)).originSequence).toBe(1);
    await expect(storage.appendLocalEvent({
      ...draft,
      message: { ...draft.message, content: 'drift' },
    })).rejects.toThrow('different payload');
    const second = await storage.appendLocalEvent({
      ...draft,
      eventId: 'local-2',
      timestamp: 2,
      message: {
        ...draft.message,
        messageId: 'local-2',
        turnId: 'local-2',
        parts: [{ type: 'text', text: 'two' }],
        content: 'two',
      },
    });
    expect([first.originSequence, second.originSequence]).toEqual([1, 2]);

    const remote = (eventId: string): ConversationEvent => ({
      eventId,
      conversationId: 'atomic',
      originNodeId: 'remote-node',
      originSequence: 1,
      lamportClock: 3,
      timestamp: 3,
      kind: 'message',
      message: {
        messageId: eventId,
        turnId: eventId,
        role: 'user',
        parts: [{ type: 'text', text: eventId }],
        content: eventId,
      },
    });
    await expect(storage.insertEventsIfAbsent([remote('remote-1'), remote('remote-conflict')]))
      .rejects.toThrow('already occupied');
    expect(
      (await storage.getEventVersionFrontierPage({
        limit: 128,
        conversationIds: ['atomic'],
      })).items,
    ).toEqual([
      { conversationId: 'atomic', originNodeId: 'local-node', maxContiguousOriginSequence: 2 },
    ]);
  });

  it('hides a turn whether its tombstone arrives before or after late messages', async () => {
    const storage = new SQLiteAgentStorage();
    await initializeConversation(storage, 'delete-before');
    await storage.insertEventsIfAbsent([{
      eventId: 'delete-first',
      conversationId: 'delete-before',
      originNodeId: 'remote',
      originSequence: 1,
      lamportClock: 1,
      timestamp: 1,
      kind: 'tombstone',
      targetTurnId: 'late-turn',
      reason: 'user-delete',
    }, {
      eventId: 'late-assistant',
      conversationId: 'delete-before',
      originNodeId: 'remote',
      originSequence: 2,
      lamportClock: 2,
      timestamp: 2,
      kind: 'message',
      message: {
        messageId: 'late-assistant',
        turnId: 'late-turn',
        role: 'assistant',
        parts: [{ type: 'text', text: 'must stay hidden' }],
        content: 'must stay hidden',
      },
    }]);
    expect(await readAllMessages(storage, 'delete-before')).toEqual([]);
    expect((await storage.getConversationMeta('delete-before'))?.messageCount).toBe(0);

    await initializeConversation(storage, 'delete-after');
    const rootDraft = {
      eventId: 'visible-turn',
      conversationId: 'delete-after',
      originNodeId: 'local',
      timestamp: 1,
      kind: 'message' as const,
      message: {
        messageId: 'visible-turn',
        turnId: 'visible-turn',
        role: 'user' as const,
        parts: [{ type: 'text' as const, text: 'visible first' }],
        content: 'visible first',
      },
    };
    await storage.appendLocalEvent(rootDraft);
    await storage.appendLocalEvent({
      eventId: 'visible-answer',
      conversationId: 'delete-after',
      originNodeId: 'local',
      timestamp: 2,
      kind: 'message',
      message: {
        messageId: 'visible-answer',
        turnId: 'visible-turn',
        role: 'assistant',
        parts: [{ type: 'text', text: 'answer' }],
        content: 'answer',
      },
    });
    await storage.appendLocalEvent({
      eventId: 'delete-after-event',
      conversationId: 'delete-after',
      originNodeId: 'local',
      timestamp: 3,
      kind: 'tombstone',
      targetTurnId: 'visible-turn',
      reason: 'user-delete',
    });
    expect(await readAllMessages(storage, 'delete-after')).toEqual([]);
    expect(
      await storage.getConversationTimelinePage('delete-after', {
        limit: 50,
        maxBytes: 256 * 1024,
      }),
    ).toMatchObject({
      reset: false,
      items: [],
      totalMessages: 0,
      totalTurns: 0,
      totalEntries: 0,
    });
    expect(await storage.getConversationMeta('delete-after')).toMatchObject({
      messageCount: 0,
      lastMessagePreview: '',
    });
  });

  it('finds retained incomparable summaries beyond a 10k tail and filters covered pages', async () => {
    const storage = new SQLiteAgentStorage();
    await initializeConversation(storage, 'retained');
    const summary = (
      eventId: string,
      originNodeId: string,
      originSequence: number,
      coveredVersion: Record<string, number>,
    ): ConversationEvent => ({
      eventId,
      conversationId: 'retained',
      originNodeId,
      originSequence,
      lamportClock: originSequence,
      timestamp: originSequence,
      kind: 'compaction',
      mode: 'summary',
      boundary: {
        version: 2,
        coveredVersion,
        coveredMessageCountByOrigin: Object.fromEntries(
          Object.keys(coveredVersion).map(origin => [origin, 1]),
        ),
        coveredUserTurnCountByOrigin: Object.fromEntries(
          Object.keys(coveredVersion).map(origin => [origin, 1]),
        ),
        droppedMessageCount: Object.keys(coveredVersion).length,
        droppedTurnCount: 1,
      },
      summary: { turnId: eventId, content: eventId },
    });
    const coverage = (
      eventId: string,
      originNodeId: string,
      originSequence: number,
      coveredVersion: Record<string, number>,
    ): ConversationEvent => ({
      eventId,
      conversationId: 'retained',
      originNodeId,
      originSequence,
      lamportClock: originSequence + 20,
      timestamp: originSequence + 20,
      kind: 'compaction',
      mode: 'coverage-only',
      boundary: {
        version: 2,
        coveredVersion,
        coveredMessageCountByOrigin: Object.fromEntries(
          Object.keys(coveredVersion).map(origin => [origin, 1]),
        ),
        coveredUserTurnCountByOrigin: Object.fromEntries(
          Object.keys(coveredVersion).map(origin => [origin, 1]),
        ),
        droppedMessageCount: Object.keys(coveredVersion).length,
        droppedTurnCount: 1,
      },
      summary: null,
    });
    await storage.insertEventsIfAbsent([
      summary('summary-a', 'summary-origin-a', 1, { a: 2 }),
      summary('summary-b', 'summary-origin-b', 1, { b: 2 }),
      summary('summary-a-new', 'summary-origin-a', 2, { a: 3 }),
      coverage('coverage-a-newest', 'coverage-origin', 1, { a: 5 }),
      summary('summary-a-deleted', 'summary-origin-a', 3, { a: 4 }),
      {
        eventId: 'delete-summary-a-deleted',
        conversationId: 'retained',
        originNodeId: 'delete-origin',
        originSequence: 1,
        lamportClock: 4,
        timestamp: 4,
        kind: 'tombstone',
        targetTurnId: 'summary-a-deleted',
      },
      {
        eventId: 'covered-message',
        conversationId: 'retained',
        originNodeId: 'a',
        originSequence: 1,
        lamportClock: 10,
        timestamp: 10,
        kind: 'message',
        message: {
          messageId: 'covered-message',
          turnId: 'covered-message',
          role: 'user',
          parts: [{ type: 'text', text: 'covered' }],
          content: 'covered',
        },
      },
      {
        eventId: 'unknown-origin-message',
        conversationId: 'retained',
        originNodeId: 'unknown',
        originSequence: 1,
        lamportClock: 11,
        timestamp: 11,
        kind: 'message',
        message: {
          messageId: 'unknown-origin-message',
          turnId: 'unknown-origin-message',
          role: 'user',
          parts: [{ type: 'text', text: 'must remain' }],
          content: 'must remain',
        },
      },
      ...Array.from({ length: 10_001 }, (_, index): ConversationEvent => ({
        eventId: `tail-${index}`,
        conversationId: 'retained',
        originNodeId: 'tail-origin',
        originSequence: index + 1,
        lamportClock: index + 100,
        timestamp: index + 100,
        kind: 'message',
        message: {
          messageId: `tail-${index}`,
          turnId: 'tail-turn',
          role: 'tool',
          parts: [{ type: 'tool-result', toolName: 'test', result: 'tail' }],
          content: 'tail',
        },
      })),
    ]);
    await expect(storage.getRetainedCompactionControls('retained', {
      limit: 33,
      maxBytes: 1024 * 1024,
    }))
      .rejects.toMatchObject({ code: 'INVALID' });
    const db = (storage as unknown as { db: Database.Database }).db;
    const prepare = vi.spyOn(db, 'prepare');
    const controls = await storage.getRetainedCompactionControls('retained', {
      limit: 32,
      maxBytes: 1024 * 1024,
    });
    expect(controls.items.map(event => event.eventId)).toEqual([
      'coverage-a-newest',
      'summary-a-new',
      'summary-b',
    ]);
    expect(controls.items.find(event => event.eventId === 'coverage-a-newest'))
      .toMatchObject({ mode: 'coverage-only', summary: null });
    expect(controls.invalidated).toBe(false);
    expect(controls.hasMore).toBe(false);
    expect(prepare).toHaveBeenCalledTimes(1);
    prepare.mockRestore();
    const page = await storage.getMessagePage('retained', {
      limit: 50,
      maxBytes: 256 * 1024,
      direction: 'forward',
      afterCoveredVersion: { a: 1, 'tail-origin': 10_001 },
    });
    if (page.reset) throw new Error('unexpected message page reset');
    expect(page.items.map(message => message.messageId)).toEqual(['unknown-origin-message']);
    expect(page.hasMoreBefore).toBe(false);
    expect(page.hasMoreAfter).toBe(false);
  });
});

it('pages only the selected persisted tool field with Unicode and legacy rows', async () => {
  const storage = new SQLiteAgentStorage();
  const content = '漢🙂'.repeat(210000);
  const selected = createMessage({
    messageId: 'detail',
    role: 'tool',
    content,
    parts: [{ type: 'tool-result', toolName: 'inspect', toolCallId: 'selected', parameters: { query: 'selected 漢🙂'.repeat(9000) }, result: content }],
  });
  await persistMessages(storage, [selected, createMessage({ messageId: 'sibling', originSequence: 2, lamportClock: 2, content: 'private sibling' })]);
  const { conversationId, messageId, turnId, originNodeId, originSequence, timestamp, lamportClock } = selected;
  const request = { identity: { conversationId, messageId, turnId, originNodeId, originSequence, timestamp, lamportClock }, maxBytes: 32768, toolResult: true };
  const first = await storage.readMessageDetailPage(request);
  expect(first?.text).not.toContain('private sibling');
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(32768);
  expect(first?.truncated).toBe(true);
  const input = await storage.readMessageDetailPage({ ...request, toolResult: false, toolInput: { name: 'inspect', callId: 'selected', index: 0 } });
  expect(input?.text).toContain('query: selected 漢🙂');
  await expect(storage.readMessageDetailPage({ ...request, cursor: input!.nextCursor })).rejects.toThrow();
  let text = first!.text;
  let cursor = first!.nextCursor;
  while (cursor) {
    const page = await storage.readMessageDetailPage({ ...request, cursor });
    text += page!.text;
    cursor = page!.nextCursor;
  }
  expect(text).toBe(content);
  const db = (storage as unknown as { db: Database.Database }).db;
  const small = createMessage({
    messageId: 'small',
    originSequence: 3,
    lamportClock: 3,
    role: 'tool',
    content: 'ok',
    parts: [{ type: 'tool-result', toolName: 'inspect', toolCallId: 'small-call', parameters: { command: 'echo 🙂', nested: { enabled: true } }, result: 'ok' }],
  });
  await persistMessages(storage, [small, createMessage({ messageId: 'hidden', originSequence: 4, lamportClock: 4, hidden: true, content })]);
  expect(db.prepare('SELECT messageId FROM message_display_details ORDER BY messageId').all()).toEqual([{ messageId: 'detail' }]);
  const smallIdentity = {
    conversationId: small.conversationId,
    messageId: small.messageId,
    turnId: small.turnId,
    originNodeId: small.originNodeId,
    originSequence: small.originSequence,
    timestamp: small.timestamp,
    lamportClock: small.lamportClock,
  };
  expect((await storage.readMessageDetailPage({ identity: smallIdentity, maxBytes: 32768, toolInput: { name: 'inspect', callId: 'small-call', index: 0 } }))?.text).toBe(
    'command: echo 🙂\nnested:\n  enabled: true',
  );
  db.prepare('DELETE FROM message_display_details WHERE messageId = ?').run(messageId);
  expect((await storage.readMessageDetailPage(request))?.text).toBe(first!.text);
  expect(await storage.readMessageDetailPage({ ...request, identity: { ...request.identity, conversationId: 'other' } })).toBeNull();
});

it('reads final turn conclusions outside the selected SQLite timeline page', async () => {
  const storage = new SQLiteAgentStorage();
  const messages = Array.from(
    { length: 6 },
    (_, index) =>
      createMessage({
        messageId: `conclusion-${index}`,
        turnId: 'conclusion-0',
        timestamp: index + 1,
        lamportClock: index + 1,
        role: index === 0 ? 'user' : 'assistant',
        content: index === 5 ? '最终答复' : 'private tool payload',
      }),
  );
  await persistMessages(storage, messages);
  const first = await storage.getConversationTimelinePage('c1', { limit: 2, maxBytes: 65536, aroundEntryIndex: 0 });
  expect(first.reset).toBe(false);
  if (first.reset) throw new Error('unexpected reset');
  expect(first.items).toHaveLength(2);
  expect(first.items.every(entry => entry.kind === 'message' && entry.turnConclusionPreview === '最终答复')).toBe(true);
  expect(first.items.some(entry => entry.entryId === 'conclusion-5')).toBe(false);
  await persistMessages(storage, [
    createMessage({ messageId: 'conclusion-6', turnId: 'conclusion-0', timestamp: 7, lamportClock: 7, role: 'tool', content: 'private tool payload' }),
  ]);
  const pending = await storage.getConversationTimelinePage('c1', { limit: 2, maxBytes: 65536, aroundEntryIndex: 0 });
  if (pending.reset) throw new Error('unexpected reset');
  expect(pending.items.every(entry => entry.kind === 'message' && entry.turnConclusionPreview === '')).toBe(true);
  storage.close();
});

it('keeps tool result and parameters out of a normal SQLite message page', async () => {
  const storage = new SQLiteAgentStorage();
  const body = 'private-output'.repeat(100000);
  await persistMessages(storage, [
    createMessage({
      messageId: 'large-tool',
      role: 'tool',
      content: body,
      parts: [{ type: 'tool-result', toolName: 'inspect', toolCallId: 'call', result: body, parameters: { query: 'private-input' } }],
    }),
  ]);
  const page = await storage.getMessagePage('c1', { limit: 50, maxBytes: 256 * 1024 });
  if (page.reset) throw new Error('unexpected reset');
  expect(page.items[0].content).toBe('');
  expect(JSON.stringify(page)).not.toContain('private-');
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(2048);
  expect(page.items[0].metadata?.toolActivity).toEqual([{ kind: 'result', name: 'inspect', callId: 'call', inputTruncated: true }]);
  storage.close();
});

it.each([24, 100])('preserves the 24th native call and reads its own input from %i persisted results', async count => {
  // Exercise the real UI sources in Vitest without compiling the sibling package into CLI dist.
  type Row = { message: ConversationMessageListProjection; index: number };
  type ToolEntry = { call?: unknown; results: { row: Row; activity?: ConversationToolActivity }[] };
  type WorkNode = { kind: 'tool'; entry: ToolEntry } | { kind: 'message' } | { kind: 'tools' | 'work'; children: WorkNode[] };
  type ReadDetail = SQLiteAgentStorage['readMessageDetailPage'];
  type DetailOptions = Omit<Parameters<ReadDetail>[0], 'identity'> & { limit: number; signal: AbortSignal };
  const { buildWorkDisclosure } = await vi.importActual<{
    buildWorkDisclosure(rows: Row[], options: { isRunning: boolean; hasMoreAfter: boolean }): WorkNode[];
  }>('../../../../memeloop-react-ui/src/chat/thread/workDisclosureModel.ts');
  const { createMessageTextDetailLoader, MEMELOOP_MESSAGE_DETAIL_LIMIT, MEMELOOP_MESSAGE_DETAIL_MAX_BYTES } = await vi.importActual<{
    createMessageTextDetailLoader(read: ReadDetail): (message: Row['message'], options: DetailOptions) => Promise<{ text: string; nextCursor?: string } | null>;
    MEMELOOP_MESSAGE_DETAIL_LIMIT: number;
    MEMELOOP_MESSAGE_DETAIL_MAX_BYTES: number;
  }>('../../../../memeloop-react-ui/src/chat/messageDetail.ts');
  const storage = new SQLiteAgentStorage();
  const calls = Array.from(
    { length: count },
    (_, index) => ({
      type: 'tool-call' as const,
      toolName: 'inspect',
      toolCallId: `call-${index + 1}`,
      arguments: { title: `title-${index + 1}`, query: count === 100 && index === 23 ? 'argument-24'.repeat(4000) : `argument-${index + 1}` },
    }),
  );
  const batch = createMessage({ messageId: 'batch', turnId: 'root', role: 'assistant', timestamp: 2, lamportClock: 2, content: '', parts: calls });
  await persistMessages(storage, [
    createMessage({ messageId: 'root', turnId: 'root', timestamp: 1, lamportClock: 1 }),
    batch,
    ...calls.map((call, index) =>
      createMessage({
        messageId: `result-${index + 1}`,
        turnId: 'root',
        role: 'tool',
        timestamp: index + 3,
        lamportClock: index + 3,
        content: `output-${index + 1}`,
        parts: [{
          type: 'tool-result',
          toolName: call.toolName,
          toolCallId: call.toolCallId,
          parameters: call.arguments,
          result: `output-${index + 1}`,
          ...(count === 24
            ? { payload: { conversationRef: { conversationId: `target-${index + 1}`, messageId: `anchor-${index + 1}`, title: `Target ${index + 1}` } } }
            : {
              detailRef: {
                type: 'agent-run' as const,
                runId: `run-${index + 1}`,
                conversationId: `target-${index + 1}`,
                messageId: `anchor-${index + 1}`,
                title: `Target ${index + 1}`,
              },
            }),
        }],
      })
    ),
  ]);
  let page = await storage.getMessagePage('c1', { limit: 50, maxBytes: 256 * 1024 });
  if (page.reset) throw new Error('unexpected reset');
  const loadedResults = new Set(page.items.filter(item => item.role === 'tool').map(item => item.messageId));
  if (count === 100) {
    expect(page.items.some(item => item.messageId === 'result-24')).toBe(false);
    page = await storage.getMessagePage('c1', { limit: 50, maxBytes: 256 * 1024, before: page.startCursor, expectedRevision: page.revision });
    if (page.reset) throw new Error('unexpected reset');
  }
  for (const item of page.items) if (item.role === 'tool') loadedResults.add(item.messageId);
  expect(loadedResults.size).toBe(count);
  const entries = (nodes: readonly WorkNode[]): ToolEntry[] => nodes.flatMap(node => node.kind === 'tool' ? [node.entry] : node.kind === 'message' ? [] : entries(node.children));
  const cards = entries(buildWorkDisclosure(page.items.map((message, index) => ({ message, index })), { isRunning: false, hasMoreAfter: page.hasMoreAfter }));
  const selected = cards.find(entry => entry.results.some(result => result.activity?.callId === 'call-24'));
  expect(selected).toBeDefined();
  expect(selected!.call).toBeUndefined();
  const result = selected!.results[0];
  expect(result.activity).toMatchObject({
    name: 'inspect',
    callId: 'call-24',
    inputTruncated: true,
    conversationRef: { conversationId: 'target-24', messageId: 'anchor-24', title: 'Target 24' },
  });
  const read = vi.spyOn(storage, 'readMessageDetailPage');
  const loader = createMessageTextDetailLoader(request => storage.readMessageDetailPage(request));
  const detail = await loader(result.row.message, {
    limit: MEMELOOP_MESSAGE_DETAIL_LIMIT,
    maxBytes: MEMELOOP_MESSAGE_DETAIL_MAX_BYTES,
    signal: new AbortController().signal,
    toolInput: { name: 'inspect', callId: 'call-24', index: 0 },
  });
  expect(read).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledWith(
    expect.objectContaining({ identity: expect.objectContaining({ messageId: 'result-24' }), toolInput: { name: 'inspect', callId: 'call-24', index: 0 } }),
  );
  expect(detail?.text).toContain('argument-24');
  expect(Buffer.byteLength(detail!.text)).toBeLessThanOrEqual(32768);
  let inputText = detail!.text;
  let cursor = detail?.nextCursor;
  while (cursor) {
    const continuation = await loader(result.row.message, {
      limit: MEMELOOP_MESSAGE_DETAIL_LIMIT,
      maxBytes: MEMELOOP_MESSAGE_DETAIL_MAX_BYTES,
      signal: new AbortController().signal,
      cursor,
      toolInput: { name: 'inspect', callId: 'call-24', index: 0 },
    });
    expect(Buffer.byteLength(continuation!.text)).toBeLessThanOrEqual(32768);
    inputText += continuation!.text;
    cursor = continuation?.nextCursor;
  }
  expect(inputText).toContain(`query: ${calls[23].arguments.query}`);
  expect(inputText).toContain('title: title-24');
  expect(inputText.length).toBe(`query: ${calls[23].arguments.query}\ntitle: title-24`.length);
  const batchDetail = await storage.readMessageDetailPage({ identity: batch, maxBytes: 32768, toolInput: { name: 'inspect', callId: 'call-24', index: 23 } });
  expect(batchDetail?.text).toBe(detail?.text);
  expect(page.items.length).toBeLessThanOrEqual(50);
  expect(JSON.stringify(page)).not.toContain('argument-24');
  read.mockRestore();
  storage.close();
});

it('retains a bounded prefix of tool identities when verbose IDs exceed the activity byte budget', async () => {
  const storage = new SQLiteAgentStorage();
  await persistMessages(storage, [
    createMessage({
      role: 'assistant',
      content: '',
      parts: Array.from(
        { length: 16 },
        (_, index) => ({ type: 'tool-call' as const, toolName: 'inspect', toolCallId: `${index}-${'c'.repeat(490)}`, parentCallId: 'p'.repeat(490), arguments: {} }),
      ),
    }),
  ]);
  const page = await storage.getMessagePage('c1', { limit: 50, maxBytes: 256 * 1024 });
  if (page.reset) throw new Error('unexpected reset');
  const activity = page.items[0].metadata?.toolActivity as Array<{ name: string; callId: string }>;
  expect(activity.length).toBeGreaterThan(0);
  expect(activity.length).toBeLessThan(16);
  expect(activity[0]).toMatchObject({ name: 'inspect', callId: `0-${'c'.repeat(490)}` });
  storage.close();
});
