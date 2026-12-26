import type { BackgroundLedger } from 'memeloop';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SQLiteAgentStorage } from '../sqliteStorage.js';
import { revokeWriterLease } from '../writerLease.js';

function ledger(conversationId: string, version = 1): BackgroundLedger {
  return {
    conversationId,
    version,
    tasks: [{
      conversationId,
      taskId: 't',
      kind: 'terminal',
      label: '任务',
      revision: 2,
      updatedAt: 10,
      ownerNodeId: 'a',
      state: 'active',
      restart: { command: 'test', args: ['--watch'] },
    }],
    transfer: { conversationId, transferId: 'transfer', fromNodeId: 'a', toNodeId: 'b', phase: 'prepared' },
  };
}

describe('SQLiteAgentStorage.backgroundTaskStore', () => {
  let storage: SQLiteAgentStorage;
  let directory: string | undefined;
  afterEach(() => {
    storage.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it('reopens versioned ledgers without leaking other local settings and fences a revoked writer', async () => {
    directory = mkdtempSync(join(tmpdir(), 'memeloop-background-'));
    const filename = join(directory, 'agent.sqlite');
    storage = new SQLiteAgentStorage({ filename });
    await storage.appendLocalEvent({
      kind: 'metadataPatch',
      conversationId: 'main',
      originNodeId: 'a',
      eventId: 'start',
      timestamp: 1,
      patch: { definitionId: 'memeloop:test' },
    });
    await storage.setMainConversationId('main');
    const original = ledger('main');
    await storage.backgroundTaskStore.commit([original, ledger('child')]);
    original.tasks[0].restart!.args.push('changed');
    storage.close();
    storage = new SQLiteAgentStorage({ filename });
    const store = storage.backgroundTaskStore;
    expect(await store.listConversationIds()).toEqual(['child', 'main']);
    expect(await store.load('main')).toEqual(ledger('main'));
    expect(await storage.getMainConversationId()).toBe('main');
    await store.commit([ledger('main', 2)]);
    revokeWriterLease(filename);
    await expect(store.commit([ledger('child', 2)])).rejects.toMatchObject({ code: 'STALE_EPOCH' });
    expect(await store.load('child')).toEqual(ledger('child'));
    expect(await store.load('main')).toEqual(ledger('main', 2));
  });

  it('rolls back both inserts and updates if a descendant is stale, missing or duplicated', async () => {
    storage = new SQLiteAgentStorage();
    const store = storage.backgroundTaskStore;
    await expect(store.commit([ledger('missing', 2)])).rejects.toThrow('background_version_conflict');
    expect(await store.listConversationIds()).toEqual([]);
    await store.commit([ledger('parent'), ledger('child')]);
    for (const stale of [ledger('child'), ledger('child', 3), ledger('missing', 2), ledger('parent', 3)]) {
      await expect(store.commit([ledger('parent', 2), ledger('new'), stale])).rejects.toThrow('background_version_conflict');
      expect(await store.load('parent')).toEqual(ledger('parent'));
      expect(await store.load('new')).toBeUndefined();
    }
    await store.commit([ledger('parent', 2), ledger('child', 2)]);
    expect(await store.load('parent')).toEqual(ledger('parent', 2));
    expect(await store.load('child')).toEqual(ledger('child', 2));
  });

  it('preserves trash, erases on purge and blocks late recreation of a purged ledger', async () => {
    storage = new SQLiteAgentStorage();
    const store = storage.backgroundTaskStore;
    const change = (state: 'trash' | 'purged', at: number) =>
      storage.appendLocalEvent({
        kind: 'metadataPatch',
        conversationId: 'c',
        originNodeId: 'a',
        eventId: `state:${at}`,
        timestamp: at,
        patch: { lifecycle: { state, at } },
      });
    await store.commit([ledger('c'), ledger('other')]);
    await change('trash', 1);
    expect(await store.load('c')).toEqual(ledger('c'));
    await change('purged', 2);
    expect(await store.load('c')).toBeUndefined();
    expect(await store.listConversationIds()).toEqual(['other']);
    await expect(store.commit([ledger('other', 2), ledger('c')])).rejects.toThrow('conversation_purged');
    expect(await store.load('other')).toEqual(ledger('other'));
  });
});
