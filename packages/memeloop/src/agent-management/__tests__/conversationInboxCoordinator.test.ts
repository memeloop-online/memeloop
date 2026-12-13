import { afterEach, expect, it, vi } from 'vitest';
import { createInboxFixture } from '../../__tests__/conversationInboxFixture.js';
import type { ConversationInboxDelivery } from '../conversationInbox.js';
import { type ConversationInboxCoordinator, createConversationInboxCoordinator } from '../conversationInboxCoordinator.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
const delivery = { sourceConversationId: 'source', targetConversationId: 'target', deliveryId: 'first', messageIds: ['m1'] };

async function fixture() {
  const source = createInboxFixture();
  await source.addSource('m1', 'A reference, not a synthetic instruction');
  const busy = new Set<string>();
  const terminals = new Map<string, () => void>();
  const errors: unknown[] = [];
  const wake = vi.fn(async (item: ConversationInboxDelivery, requestId: string) => {
    expect(await source.storage.getMessageById?.(item.targetConversationId, requestId)).toMatchObject({ role: 'user', turnId: requestId });
    busy.add(item.targetConversationId);
  });
  const options = {
    ...source.host,
    store: source.store,
    lifecycle: {
      isBusy: async (id: string) => busy.has(id),
      subscribe: async (id: string, terminal: () => void) => {
        terminals.set(id, terminal);
        return () => {
          terminals.delete(id);
        };
      },
      onError: (error: unknown) => {
        errors.push(error);
      },
    },
    wake,
  };
  const coordinator = createConversationInboxCoordinator(options);
  const coordinators: ConversationInboxCoordinator[] = [coordinator];
  cleanups.push(() => {
    for (const instance of coordinators) instance.dispose();
    source.database.close();
  });
  return { ...source, options, coordinator, coordinators, busy, terminals, errors, wake };
}

it('coalesces a large concurrent delivery burst and leaves later model boundaries to the active run', async () => {
  const f = await fixture();
  await Promise.all(Array.from({ length: 30 }, (_, index) => f.coordinator.send({ ...delivery, deliveryId: String(index) })));
  expect(f.wake).toHaveBeenCalledTimes(1);
  const roots = f.storage.state.messages.filter(message => message.metadata?.conversationInbox !== undefined);
  expect(roots).toHaveLength(1);
  expect((roots[0].metadata?.conversationInbox as { references: unknown[] }).references).toHaveLength(16);
  expect((await f.coordinator.freeze({ conversationId: 'target', batchId: 'next-model-boundary' })).deliveries).toHaveLength(14);
  f.busy.delete('target');
  f.terminals.get('target')?.();
  await vi.waitFor(() => {
    expect(f.terminals.size).toBe(0);
  });
  expect(f.wake).toHaveBeenCalledTimes(1);
  expect(f.errors).toEqual([]);
});

it('admits independent targets concurrently and preserves distinct deterministic request identities', async () => {
  const f = await fixture();
  const targets = Array.from({ length: 8 }, (_, index) => 'target-' + String(index));
  targets.forEach(target => {
    f.allowed.add(target);
  });
  await Promise.all(targets.map(target => f.coordinator.send({ ...delivery, deliveryId: target, targetConversationId: target })));
  expect(f.wake).toHaveBeenCalledTimes(8);
  expect(new Set(f.wake.mock.calls.map(call => call[1])).size).toBe(8);
  expect(f.errors).toEqual([]);
});

it('shares concurrent recovery work and retries the persisted wake identity once', async () => {
  const f = await fixture();
  f.wake.mockRejectedValueOnce(new Error('acceptance interrupted'));
  await expect(f.coordinator.send(delivery)).rejects.toThrow('acceptance interrupted');
  f.coordinator.dispose();
  const restarted = createConversationInboxCoordinator(f.options);
  f.coordinators.push(restarted);
  await Promise.all([restarted.restore(), restarted.restore(), restarted.restore()]);
  expect(f.wake).toHaveBeenCalledTimes(2);
  expect(f.wake.mock.calls[0][1]).toBe(f.wake.mock.calls[1][1]);
  expect(f.storage.state.messages.filter(message => message.metadata?.conversationInbox !== undefined)).toHaveLength(1);
  expect(f.errors).toEqual([]);
});

it('unsubscribes on disposal and leaves pending deliveries for the next host instance', async () => {
  const f = await fixture();
  f.busy.add('target');
  await f.coordinator.send(delivery);
  expect(f.terminals.size).toBe(1);
  const terminal = f.terminals.get('target');
  f.coordinator.dispose();
  f.busy.delete('target');
  terminal?.();
  await f.coordinator.restore();
  expect(f.terminals.size).toBe(0);
  expect(f.wake).not.toHaveBeenCalled();
  expect(await f.store.listPending({ conversationId: 'target' })).toHaveLength(1);
  await expect(f.coordinator.send(delivery)).rejects.toThrow('coordinator_disposed');
});

const mention = { sourceConversationId: 'source', requestId: 'mention-request', recipientConversationIds: ['target', 'other'], text: 'Please review this shared message' };

it('saves a mention once and deduplicates reordered concurrent recipient retries', async () => {
  const f = await fixture();
  f.allowed.add('other');
  await Promise.all([
    f.coordinator.deliverMention(mention),
    f.coordinator.deliverMention({ ...mention, recipientConversationIds: ['other', 'target', 'other'] }),
  ]);
  expect(f.storage.state.messages.filter(message => message.metadata?.conversationMention)).toHaveLength(1);
  expect(f.wake).toHaveBeenCalledTimes(2);
  const batches = await f.store.listWakeBatches({});
  expect(batches.flatMap(batch => batch.deliveries)).toHaveLength(2);
  expect(new Set(batches.flatMap(batch => batch.deliveries.map(item => item.deliveryId))).size).toBe(2);
  await expect(f.coordinator.deliverMention({ ...mention, text: 'Changed content' })).rejects.toThrow('delivery_conflict');
  await expect(f.coordinator.deliverMention({ ...mention, recipientConversationIds: ['target'] })).rejects.toThrow('delivery_conflict');
  expect(f.wake).toHaveBeenCalledTimes(2);
});

it('validates every mention target before writing a source or delivery', async () => {
  const f = await fixture();
  await expect(f.coordinator.deliverMention(mention)).rejects.toThrow('access_denied');
  expect(f.storage.state.messages.filter(message => message.metadata?.conversationMention)).toHaveLength(0);
  expect(await f.store.listPending({})).toHaveLength(0);
  expect(f.wake).not.toHaveBeenCalled();
});

it('resumes a partially persisted mention without changing identities when recipient order changes', async () => {
  const f = await fixture();
  f.allowed.add('other');
  const append = f.store.appendDeliveryIfAbsent.bind(f.store);
  let failed = false;
  vi.spyOn(f.store, 'appendDeliveryIfAbsent').mockImplementation(async input => {
    if (input.targetConversationId === 'target' && !failed) {
      failed = true;
      throw new Error('write interrupted');
    }
    return append(input);
  });
  await expect(f.coordinator.deliverMention(mention)).rejects.toThrow('write interrupted');
  expect(f.wake).not.toHaveBeenCalled();
  expect(await f.store.listPending({})).toHaveLength(1);
  await f.coordinator.deliverMention({ ...mention, recipientConversationIds: ['other', 'target'] });
  expect(f.storage.state.messages.filter(message => message.metadata?.conversationMention)).toHaveLength(1);
  expect((await f.store.listWakeBatches({})).flatMap(batch => batch.deliveries)).toHaveLength(2);
  expect(f.wake).toHaveBeenCalledTimes(2);
});
