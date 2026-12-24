import { describe, expect, it, vi } from 'vitest';
import { createInboxFixture } from '../../__tests__/conversationInboxFixture.js';
import { resolveAgentModelRoute } from '../../llm/prepareModelRequest.js';
import { ProviderRegistry } from '../../llm/providerRegistry.js';
import { conversationReadImpl, conversationSendImpl } from '../../tools/builtins/conversationInbox.js';
import type { BuiltinToolContext } from '../../tools/builtins/types.js';
import { canonicalizeToolResult } from '../../tools/structuredToolResult.js';
import type { ILLMProvider } from '../../types.js';
import { createConversationInbox } from '../conversationInbox.js';
import { createConversationInboxSummarizer } from '../conversationInboxSummarizer.js';
import { createSqliteConversationInboxStore } from '../sqliteConversationInbox.js';
const send = { sourceConversationId: 'source', targetConversationId: 'target', deliveryId: 'delivery', messageIds: ['m1'] };

describe('same-user reference inbox backed by SQLite', () => {
  it('stores references, source title, author and configurable Unicode previews, not full messages', async () => {
    const fixture = createInboxFixture();
    await fixture.addSource('m1', '界'.repeat(250));
    const delivery = await fixture.inbox.send({ ...send, summary: 'summary' });
    expect(delivery).toMatchObject({ sourceTitle: 'source title', summary: 'summary', messages: [{ messageId: 'm1', author: 'Author', preview: '界'.repeat(200) }] });
    expect(JSON.stringify(fixture.database.prepare('SELECT payload FROM memeloop_conversation_inbox').get())).not.toContain('界'.repeat(201));
    const shorter = createConversationInbox({ ...fixture.host, previewChars: 20 });
    expect((await shorter.send({ ...send, deliveryId: 'short' })).messages[0].preview).toHaveLength(20);
    fixture.database.close();
  });
  it('deduplicates replay after service recreation and rejects conflicting reuse', async () => {
    const fixture = createInboxFixture();
    await fixture.addSource('m1', 'hello');
    const first = await fixture.inbox.send(send);
    const restarted = createConversationInbox(fixture.host);
    expect(await restarted.send(send)).toEqual(first);
    await expect(restarted.send({ ...send, summary: 'different intent' })).rejects.toThrow('delivery_conflict');
    expect(fixture.database.prepare('SELECT COUNT(*) AS n FROM memeloop_conversation_inbox').get()).toMatchObject({ n: 1 });
    fixture.database.close();
  });
  it('freezes at safe request batches, retains empty snapshots and queues arrivals for the next boundary', async () => {
    const fixture = createInboxFixture();
    await fixture.addSource('m1', 'hello');
    const empty = await fixture.inbox.freeze({ conversationId: 'target', batchId: 'run:1' });
    await fixture.inbox.send(send);
    expect(await fixture.inbox.freeze({ conversationId: 'target', batchId: 'run:1' })).toEqual(empty);
    const first = await fixture.inbox.freeze({ conversationId: 'target', batchId: 'run:2' });
    await fixture.inbox.send({ ...send, deliveryId: 'later' });
    expect(await createConversationInbox(fixture.host).freeze({ conversationId: 'target', batchId: 'run:2' })).toEqual(first);
    expect((await fixture.inbox.freeze({ conversationId: 'target', batchId: 'run:3' })).deliveries.map(item => item.deliveryId)).toEqual(['later']);
    fixture.database.close();
  });
  it('enforces same-user access and source message existence, including replay and reads', async () => {
    const fixture = createInboxFixture();
    await fixture.addSource('m1', 'hello');
    await expect(fixture.inbox.send({ ...send, targetConversationId: 'other-user' })).rejects.toThrow('access_denied');
    await expect(fixture.inbox.send({ ...send, messageIds: ['missing'] })).rejects.toThrow('message_unavailable');
    await expect(fixture.inbox.readMessages({ conversationId: 'other-user' })).rejects.toThrow('access_denied');
    await fixture.inbox.send(send);
    fixture.allowed.delete('source');
    await expect(fixture.inbox.send(send)).rejects.toThrow('access_denied');
    fixture.database.close();
  });
  it('reads real source history windows and returns explicit navigation references in tool payloads', async () => {
    const fixture = createInboxFixture();
    await fixture.addSource('m1', 'first real message');
    await fixture.addSource('m2', 'second real message');
    const context = { conversationInbox: fixture.inbox, activeToolConversationId: 'source' } as BuiltinToolContext;
    const sent = canonicalizeToolResult(await conversationSendImpl({ conversationId: 'target', deliveryId: 'tool', messageIds: ['m1'] }, context));
    expect(sent.payload).toMatchObject({ conversationRef: { conversationId: 'target' }, delivery: { sourceConversationId: 'source' } });
    const exact = await fixture.inbox.readMessages({ conversationId: 'source', messageId: 'm1', limit: 1 });
    expect(exact).toMatchObject({ items: [{ messageId: 'm1', content: 'first real message' }] });
    const read = canonicalizeToolResult(await conversationReadImpl({ conversationId: 'source', afterMessageId: 'm1' }, { ...context, activeToolConversationId: 'target' }));
    expect(read.payload).toMatchObject({ conversationRef: { conversationId: 'source', messageId: 'm1' }, items: [{ messageId: 'm2', content: 'second real message' }] });
    fixture.database.close();
  });
  it('resolves host links before inbox authorization and returns canonical navigation IDs', async () => {
    const fixture = createInboxFixture();
    await fixture.addSource('m1', 'linked message');
    const context = {
      conversationInbox: {
        ...fixture.inbox,
        resolveLink: (link: string) => ({ conversationId: link.slice(7), messageId: 'm1' }),
      },
      activeToolConversationId: 'target',
    } as BuiltinToolContext;
    const read = canonicalizeToolResult(await conversationReadImpl({ conversationId: 'host://source', before: 0, after: 0 }, context));
    expect(read.payload).toMatchObject({ conversationRef: { conversationId: 'source', messageId: 'm1' }, items: [{ content: 'linked message' }] });
    await expect(conversationReadImpl({ conversationId: 'host://source', messageId: 'different' }, context)).rejects.toThrow('conflicting_anchor');
    await expect(conversationReadImpl({ conversationId: 'host://other-user' }, context)).rejects.toThrow('access_denied');
    const sent = canonicalizeToolResult(await conversationSendImpl({
      conversationId: 'host://target', deliveryId: 'link', messageIds: ['m1'],
    }, { ...context, activeToolConversationId: 'source' }));
    expect(sent.payload).toMatchObject({ conversationRef: { conversationId: 'target' } });
    fixture.database.close();
  });
  it('uses independent principal indexes and bounded pending batches', async () => {
    const fixture = createInboxFixture();
    await fixture.addSource('m1', 'hello');
    for (let index = 0; index < 17; index++) await fixture.inbox.send({ ...send, deliveryId: String(index) });
    expect((await fixture.inbox.freeze({ conversationId: 'target', batchId: 'first' })).deliveries).toHaveLength(16);
    expect((await fixture.inbox.freeze({ conversationId: 'target', batchId: 'second' })).deliveries).toHaveLength(1);
    const other = createSqliteConversationInboxStore({ database: fixture.database, transaction: fixture.transaction, principalId: 'other' });
    expect(await other.getDelivery('source', '1')).toBeUndefined();
    expect((await other.freezeBatch({ conversationId: 'target', batchId: 'first', limit: 16, maxBytes: 49152, createdAt: 1 })).deliveries).toEqual([]);
    fixture.database.close();
  });
  it('lets B write a new reply, persist its stable source reference, and replay without duplicate source messages', async () => {
    const fixture = createInboxFixture();
    const context = { conversationInbox: fixture.inbox, activeToolConversationId: 'target' } as BuiltinToolContext;
    const args = { conversationId: 'source', deliveryId: 'reply-1', message: 'A new reply from B' };
    const first = canonicalizeToolResult(await conversationSendImpl(args, context));
    expect(first.payload).toMatchObject({
      conversationRef: { conversationId: 'source' },
      delivery: { sourceConversationId: 'target', messages: [{ preview: 'A new reply from B' }] },
    });
    const repeated = canonicalizeToolResult(await conversationSendImpl(args, context));
    expect(repeated.payload).toEqual(first.payload);
    const replies = fixture.storage.state.messages.filter(message => message.metadata?.conversationInboxReply);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ role: 'assistant', content: 'A new reply from B', conversationId: 'target' });
    await expect(conversationSendImpl({ ...args, message: 'changed' }, context)).rejects.toThrow('delivery_conflict');
    await expect(conversationSendImpl({ ...args, deliveryId: 'blocked', conversationId: 'other-user' }, context)).rejects.toThrow('access_denied');
    expect(fixture.storage.state.messages.filter(message => message.metadata?.conversationInboxReply)).toHaveLength(1);
    fixture.database.close();
  });

  it('counts visible graphemes without splitting family emoji or combining marks', async () => {
    const fixture = createInboxFixture(2);
    const family = '👨‍👩‍👧‍👦';
    await fixture.addSource('m1', family + 'e\u0301' + 'next');
    const delivery = await fixture.inbox.send(send);
    expect(delivery.messages[0].preview).toBe(family + 'e\u0301');
    fixture.database.close();
  });

  it('uses the actual host-selected small model only when summarize is requested and retains its result on replay', async () => {
    const fixture = createInboxFixture();
    await fixture.addSource('m1', 'Long source '.repeat(40) + 'full source ending');
    const chat = vi.fn(async function*() {
      yield { type: 'text-delta', id: 'summary', text: 'Small-model summary of the complete source.' } as const;
      yield { type: 'finish', finishReason: 'stop' } as const;
    });
    const provider: ILLMProvider = { name: 'host-small-provider', chat };
    const registry = new ProviderRegistry();
    registry.register({ ownerId: 'host', kind: 'host' }, provider, { models: [{ modelId: 'small-model', wireModelId: 'actual-small-model', apiMode: 'chat-completions' }] });
    const summarizeMessages = createConversationInboxSummarizer(async () => resolveAgentModelRoute(registry, { providerId: provider.name, modelId: 'small-model' }));
    const inbox = createConversationInbox({ ...fixture.host, summarizeMessages });
    await inbox.send(send);
    expect(chat).not.toHaveBeenCalled();
    const request = { ...send, deliveryId: 'summarized', summarize: true };
    const delivery = await inbox.send(request);
    expect(delivery.summary).toBe('Small-model summary of the complete source.');
    expect(JSON.stringify(chat.mock.calls[0])).toContain('full source ending');
    expect(chat.mock.calls[0]).toMatchObject([{ wireModelId: 'actual-small-model', toolChoice: 'none' }]);
    expect(await createConversationInbox({ ...fixture.host, summarizeMessages }).send(request)).toEqual(delivery);
    expect(chat).toHaveBeenCalledTimes(1);
    await expect(fixture.inbox.send({ ...send, deliveryId: 'no-summarizer', summarize: true })).rejects.toThrow('summarizer_unavailable');
    fixture.database.close();
  });

  it('reads before and after counts around the same ID, or only the tail, with continuation cursors', async () => {
    const fixture = createInboxFixture();
    for (let index = 1; index <= 5; index++) await fixture.addSource(`m${index}`, `source ${index}`);
    const around = await fixture.inbox.readMessages({ conversationId: 'source', messageId: 'm3', before: 2, after: 1 });
    expect(around).toMatchObject({
      items: [{ messageId: 'm1' }, { messageId: 'm2' }, { messageId: 'm3' }, { messageId: 'm4' }],
      startCursor: { messageId: 'm1' },
      endCursor: { messageId: 'm4' },
      hasMoreAfter: true,
    });
    const tail = await fixture.inbox.readMessages({ conversationId: 'source', tail: 2 });
    expect(tail).toMatchObject({ items: [{ messageId: 'm4' }, { messageId: 'm5' }], startCursor: { messageId: 'm4' }, endCursor: { messageId: 'm5' } });
    await expect(fixture.inbox.readMessages({ conversationId: 'source', messageId: 'm3', before: 20, after: 20 })).rejects.toThrow('invalid_page');
    fixture.database.close();
  });

  it('reuses a source reply received through event sync when a different device replays the delivery', async () => {
    const source = createInboxFixture();
    const input = { sourceConversationId: 'source', targetConversationId: 'target', deliveryId: 'shared-request', message: 'Synced reply' };
    const original = await source.inbox.send(input);
    const remote = createInboxFixture();
    const event = source.storage.state.events.find(item => item.eventId === original.messages[0].messageId)!;
    await remote.storage.insertEventsIfAbsent([event]);
    await remote.storage.insertEventsIfAbsent([event]);
    const inbox = createConversationInbox({ ...remote.host, localNodeId: 'remote-node' });
    const replay = await inbox.send(input);
    await inbox.send(input);
    expect(replay.messages).toEqual(original.messages);
    expect(remote.storage.state.messages.filter(message => message.metadata?.conversationInboxReply)).toHaveLength(1);
    expect(remote.database.prepare('SELECT COUNT(*) AS n FROM memeloop_conversation_inbox').get()).toMatchObject({ n: 1 });
    source.database.close();
    remote.database.close();
  });
});
