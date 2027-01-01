import type { ToolInvocationContext } from 'memeloop';
import { expect, it, onTestFinished } from 'vitest';
import { ToolRegistry } from '../../runtime/toolRegistry.js';
import { SQLiteAgentStorage } from '../../storage/sqliteStorage.js';
import { registerNodeEnvironmentTools } from '../registerNodeEnvironmentTools.js';

const id = 'conversation-update';
const conversationId = 'current';
const invocation = { conversationId };

async function setup() {
  const storage = new SQLiteAgentStorage({ filename: ':memory:' });
  const registry = new ToolRegistry();
  const dispose = registerNodeEnvironmentTools(registry, { nodeId: 'cli', storage });
  onTestFinished(() => {
    dispose();
    storage.close();
  });
  await storage.appendLocalEvent({
    kind: 'metadataPatch',
    conversationId,
    originNodeId: 'cli',
    eventId: `metadata:create:${conversationId}`,
    timestamp: 1,
    patch: { definitionId: 'definition', title: 'Initial' },
  });
  const call = registry.getTool(id) as (input: Record<string, unknown>, context?: ToolInvocationContext) => unknown;
  return { storage, registry, call, dispose };
}

it('updates only defaults and tool writes, preserving independent manual names in synced metadata', async () => {
  const { storage, registry, call, dispose } = await setup();
  expect(registry.hasTool('updateConversationIdentity')).toBe(false);
  expect(registry.canCallFromScript(id)).toBe(true);
  expect(registry.getToolEffect(id)).toBe('update');
  expect(await call({ title: 'x'.repeat(60), shortName: 'y'.repeat(15) }, invocation)).toEqual({
    updated: { title: `${'x'.repeat(47)}…`, shortName: `${'y'.repeat(11)}…` },
    protectedFields: [],
  });
  await storage.appendLocalEvent({
    kind: 'metadataPatch',
    conversationId,
    originNodeId: 'phone',
    eventId: 'metadata:manual:phone',
    timestamp: 2,
    patch: { shortName: 'User' },
  });
  expect(await call({ title: ' “New task”\nignored', shortName: 'Ignored' }, invocation)).toEqual({
    updated: { title: 'New task' },
    protectedFields: ['shortName'],
  });
  expect(await call({ title: 'New task' }, invocation)).toEqual({ updated: {}, protectedFields: [] });
  expect(await call({ shortName: 'Again' }, invocation)).toEqual({ updated: {}, protectedFields: ['shortName'] });
  const page = await storage.getConversationEventPage(conversationId, { limit: 20, direction: 'forward' });
  expect(page.items).toHaveLength(4);
  const renamed = page.items.find(event => event.kind === 'metadataPatch' && event.patch.title === 'New task');
  expect(renamed?.eventId).toMatch(/^metadata:identity-tool:/);
  expect(renamed).toMatchObject({ originNodeId: 'cli', patch: { title: 'New task' } });
  const replica = new SQLiteAgentStorage({ filename: ':memory:' });
  onTestFinished(() => {
    replica.close();
  });
  await replica.insertEventsIfAbsent(page.items);
  expect(await replica.getConversationMeta(conversationId)).toMatchObject({ title: 'New task', shortName: 'User' });
  dispose();
  expect(registry.hasTool(id)).toBe(false);
});

it('rejects missing, inactive or cancelled contexts without creating or renaming a conversation', async () => {
  const { call, storage } = await setup();
  await expect(call({ title: 'No context' })).rejects.toThrow();
  await expect(call({ title: 'Missing' }, { conversationId: 'missing' })).rejects.toThrow();
  const signal = AbortSignal.abort(new Error('cancelled'));
  await expect(call({ title: 'Too late' }, { conversationId, signal })).rejects.toThrow('cancelled');
  await storage.appendLocalEvent({
    kind: 'metadataPatch',
    conversationId,
    originNodeId: 'cli',
    eventId: 'metadata:close',
    timestamp: 2,
    patch: { lifecycle: { state: 'trash', at: 2 } },
  });
  await expect(call({ title: 'Closed' }, invocation)).rejects.toThrow();
  expect((await storage.getConversationEventPage(conversationId, { limit: 10, direction: 'forward' })).items).toHaveLength(2);
  expect(await storage.getConversationMeta('missing')).toBeNull();
});
