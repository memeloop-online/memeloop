import { describe, expect, it } from 'vitest';

import { createTestStorage } from '../../__tests__/testStorage.js';
import type { ConversationMetadataPatchEvent, ConversationMetadataPatchFields } from '../../conversation/events.js';
import { ChatSyncEngine, type ChatSyncStorage } from '../chatSyncEngine.js';
import { mainConversationEvent, mainConversationSyncStorage } from '../mainConversationSync.js';

const conversationId = 'chat';

function metadata(sequence: number, patch: ConversationMetadataPatchFields, originNodeId = 'desktop'): ConversationMetadataPatchEvent {
  return {
    kind: 'metadataPatch',
    eventId: `${originNodeId}:${sequence}`,
    conversationId,
    originNodeId,
    originSequence: sequence,
    lamportClock: sequence,
    timestamp: sequence,
    patch,
  };
}

/** Pull one main conversation over the real frontier/event path, with no device transport. */
async function pull(source: ChatSyncStorage, destination: ChatSyncStorage) {
  const engine = new ChatSyncEngine({
    nodeId: 'destination',
    storage: destination,
    conversationIds: [conversationId],
    failOnMessageSyncError: true,
    peers: () => [{
      nodeId: 'source',
      async exchangeVersionFrontierPage(_local, after, includeRemote, conversationIds) {
        const remotePage = includeRemote ? await source.getEventVersionFrontierPage({ limit: 128, after, conversationIds }) : { items: [] };
        return { remotePage, missingForRemote: [] };
      },
      async pullMissingEvents(id, ranges, after) {
        const page = await source.getConversationEventPage(id, { limit: 128, ranges, after, direction: 'forward' });
        return { items: page.items, nextCursor: page.hasMoreAfter ? page.endCursor : undefined };
      },
    }],
  });
  expect((await engine.syncOnce()).complete).toBe(true);
}

describe('main conversation attachments', () => {
  it.each(['user', 'assistant'] as const)('keeps attachment-only %s messages, but drops hidden messages, reasoning and tool payloads', async role => {
    const reference = { contentHash: `sha256:${'a'.repeat(64)}`, filename: 'drawing.png', mimeType: 'image/png', size: 2 ** 31 - 1 };
    const attachment = { type: 'attachment' as const, attachment: reference };
    const storage = createTestStorage();
    const main = mainConversationSyncStorage(storage);
    const { patch: _, ...base } = metadata(2, {});
    const message = {
      messageId: base.eventId,
      turnId: base.eventId,
      role,
      content: 'private fallback',
      metadata: { trace: 'private' },
      attachments: [reference],
      parts: [{ type: 'reasoning' as const, text: 'private' }, attachment],
    };
    const source = { ...base, kind: 'message' as const, message };
    const expected = {
      ...base,
      kind: 'message',
      message: { messageId: base.eventId, turnId: base.eventId, role, content: '', parts: [attachment], attachments: [reference] },
    };
    expect(mainConversationEvent(source)).toEqual(expected);
    expect(mainConversationEvent({ ...source, message: { ...message, hidden: true } })).toEqual({ ...base, kind: 'omitted' });
    expect(mainConversationEvent({ ...source, message: { ...message, role: 'tool' } })).toEqual({ ...base, kind: 'omitted' });
    await main.insertEventsIfAbsent([metadata(1, { isUserInitiated: true }), source]);
    expect(storage.state.events[1]).toEqual(expected);
    const replica = createTestStorage();
    await pull(main, mainConversationSyncStorage(replica));
    expect(replica.state.events[1]).toEqual(expected);
  });
});

describe('main conversation tool selection', () => {
  it('pins the main-sync metadata manifest without forwarding private settings', () => {
    // Make new metadata fields an explicit wire-format decision. Lifecycle is a standalone patch.
    const shared = {
      title: 'Chat',
      shortName: 'Chat',
      definitionId: 'assistant',
      executionPeerId: 'executor',
      folder: { nodeId: 'executor', path: '/projects/sample' },
      wiki: { nodeId: 'desktop', workspaceId: 'notes' },
      resources: [{ nodeId: 'other', type: 'wiki' as const, workspaceId: 'notes', name: 'Other notes' }],
      isUserInitiated: true,
      disabledTools: ['tiddler-search'],
    };
    const patch = {
      ...shared,
      avatar: null,
      sourceChannel: { channelId: 'channel', platform: 'local', imUserId: 'user' },
      instanceDelta: { toolPolicy: { disabledTools: ['private'] }, contributions: { prompts: [{ id: 'test', text: 'private' }] } },
    } satisfies Required<Omit<ConversationMetadataPatchFields, 'lifecycle'>>;
    const projected = mainConversationEvent(metadata(1, patch));
    expect(projected).toEqual(metadata(1, shared));
    shared.disabledTools.push('later-edit');
    expect(projected).toEqual(metadata(1, { ...shared, disabledTools: ['tiddler-search'] }));
    shared.resources[0].name = 'Changed';
    expect(projected).toMatchObject({ patch: { resources: [{ name: 'Other notes' }] } });
    const reset = metadata(2, { wiki: null, folder: null, resources: [] });
    expect(mainConversationEvent(reset)).toEqual(reset);
  });

  it('relays only the top-level selection, preserving origin identity and a later explicit clear', async () => {
    const desktop = createTestStorage();
    const relay = createTestStorage();
    const executor = createTestStorage();
    const from = mainConversationSyncStorage(desktop);
    const via = mainConversationSyncStorage(relay);
    const to = mainConversationSyncStorage(executor);
    const created = metadata(1, { definitionId: 'assistant', isUserInitiated: true, executionPeerId: 'executor' });
    const instanceDelta = { toolPolicy: { disabledTools: ['local'] }, contributions: { prompts: [{ id: 'test', text: 'private' }] }, modelConfig: { providerId: 'private' } };
    const selection = metadata(3, { disabledTools: ['tiddler-search'], resources: [{ type: 'folder', nodeId: 'executor', path: '/project' }] });
    await desktop.insertEventsIfAbsent([created, metadata(2, { instanceDelta }), metadata(3, { ...selection.patch, instanceDelta })]);
    await pull(from, via);
    await pull(via, to);
    const { patch: _patch, ...identity } = metadata(2, {});
    for (const storage of [relay, executor]) {
      expect(storage.state.events).toEqual([created, { ...identity, kind: 'omitted' }, selection]);
      const meta = await storage.getConversationMeta(conversationId);
      expect(meta?.disabledTools).toEqual(['tiddler-search']);
      expect(meta?.resources).toEqual(selection.patch.resources);
      expect(meta?.instanceDelta).toBeUndefined();
    }
    const clear = metadata(4, { disabledTools: [], resources: [] });
    await desktop.insertEventsIfAbsent([clear, metadata(5, { title: 'Renamed' })]);
    await pull(from, via);
    await pull(via, to);
    expect(executor.state.events.slice(3)).toEqual([clear, metadata(5, { title: 'Renamed' })]);
    expect(await executor.getConversationMeta(conversationId)).toMatchObject({ disabledTools: [], resources: [], title: 'Renamed' });
  });

  it('chooses a whole list by field clock, origin and event ID, independent of delivery order, messages and title updates', async () => {
    const first = { ...metadata(1, { disabledTools: ['older'] }, 'a'), timestamp: 999 };
    const second = { ...metadata(1, { disabledTools: ['a'] }, 'b'), lamportClock: 2 };
    const third = { ...metadata(1, { disabledTools: ['b'] }, 'c'), lamportClock: 2 };
    const winner = { ...metadata(2, { disabledTools: ['winner'] }, 'c'), lamportClock: 2 };
    for (const events of [[first, second, third, winner], [winner, third, second, first]]) {
      const storage = createTestStorage();
      const main = mainConversationSyncStorage(storage);
      await main.insertEventsIfAbsent([metadata(9, { title: 'Updated', isUserInitiated: true }), ...events]);
      await storage.appendLocalEvent({
        kind: 'message',
        eventId: 'turn',
        conversationId,
        originNodeId: 'executor',
        timestamp: 10,
        message: { role: 'user', messageId: 'turn', turnId: 'turn', parts: [], content: 'hello' },
      });
      expect(await storage.getConversationMeta(conversationId)).toMatchObject({ disabledTools: ['winner'], title: 'Updated' });
    }
  });

  it('rejects malformed metadata before filtering or advancing the destination frontier', async () => {
    const storage = createTestStorage();
    const main = mainConversationSyncStorage(storage);
    const valid = metadata(1, { isUserInitiated: true });
    for (
      const invalid of [
        metadata(2, { title: 'Keep', disabledTools: [''] }),
        metadata(2, { disabledTools: ['valid', ' invalid'] }),
        metadata(2, { lifecycle: { state: 'trash', at: 1 }, disabledTools: [] }),
      ]
    ) {
      expect(() => mainConversationEvent(invalid)).toThrow(/invalid canonical conversation event/);
      await expect(main.insertEventsIfAbsent([valid, invalid])).rejects.toThrow(/invalid canonical conversation event/);
    }
    expect(storage.state.events).toEqual([]);
    expect(await storage.getConversationMeta(conversationId)).toBeNull();
  });

  it('erases selections for purged conversations but still rejects an invalid mixed lifecycle patch', async () => {
    const storage = createTestStorage();
    const lifecycle = { state: 'purged' as const, at: 1 };
    storage.state.conversations.set(conversationId, {
      conversationId,
      lifecycle,
      definitionId: 'assistant',
      title: '',
      lastMessagePreview: '',
      lastMessageTimestamp: 0,
      messageCount: 0,
      originNodeId: 'desktop',
      originClock: 1,
      isUserInitiated: true,
    });
    const main = mainConversationSyncStorage(storage);
    await main.insertEventsIfAbsent([metadata(1, { disabledTools: ['private'] })]);
    await expect(main.insertEventsIfAbsent([metadata(2, { lifecycle, disabledTools: ['private'] })])).rejects.toThrow(/invalid canonical/);
    expect(storage.state.events).toEqual([{
      kind: 'omitted',
      eventId: 'desktop:1',
      conversationId,
      originNodeId: 'desktop',
      originSequence: 1,
      lamportClock: 1,
      timestamp: 1,
    }]);
  });
});
