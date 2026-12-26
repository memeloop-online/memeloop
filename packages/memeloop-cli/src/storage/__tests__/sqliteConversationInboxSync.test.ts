import Database from 'better-sqlite3';
import {
  type WorkflowContext,
  ChatSyncEngine,
  type ChatSyncPeer,
  type ConversationInboxDelivery,
  createConversationInboxCoordinator,
  createMemeLoopRuntime,
  createSqliteConversationInboxStore,
  type ILLMProvider,
  type PortableLlmRequest,
  ProviderRegistry,
} from 'memeloop';
import { createAgentToolLoopRunner } from 'memeloop/loop-api';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SQLiteAgentStorage } from '../sqliteStorage.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

function replica(directory: string, nodeId: string, previewChars: number, toolBoundary = false) {
  const storage = new SQLiteAgentStorage({ filename: join(directory, nodeId + '.sqlite') });
  const queue = new Database(join(directory, nodeId + '-inbox.sqlite'));
  const store = createSqliteConversationInboxStore({
    database: { exec: sql => queue.exec(sql), prepare: sql => queue.prepare<Array<string | number | null>>(sql) },
    transaction: work => queue.transaction(work)(),
    principalId: 'user',
  });
  vi.spyOn(storage, 'getAgentDefinition').mockResolvedValue({
    id: 'test-agent',
    name: 'Test',
    description: '',
    workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
    contributions: { prompts: [{ id: 'system', role: 'system', text: 'Stable policy' }] },
  });
  const requests: PortableLlmRequest[] = [];
  const errors: unknown[] = [];
  const gate = deferred();
  const provider: ILLMProvider = {
    name: 'test',
    async *chat(request) {
      requests.push(structuredClone({ ...request, signal: undefined }));
      if (requests.length === 1) await gate.promise;
      if (requests.length === 1 && toolBoundary) {
        yield { type: 'tool-call', toolCallId: 'inspect-1', toolName: 'inspect', input: {} } as const;
        yield { type: 'finish', finishReason: 'tool-calls' } as const;
      } else {
        yield { type: 'text-delta', id: 'answer', text: 'Target finished reading the letter' } as const;
        yield { type: 'finish', finishReason: 'stop' } as const;
      }
    },
  };
  const registry = new ProviderRegistry();
  registry.register({ ownerId: 'host', kind: 'host' }, provider, { models: [{ modelId: 'model', wireModelId: 'model', apiMode: 'chat-completions' }] });
  const context: WorkflowContext = {
    storage,
    localNodeId: nodeId,
    llmProvider: provider,
    modelProviderRegistry: registry,
    defaultModelConfig: { providerId: 'test', modelId: 'model' },
    promptPlugins: new Map(),
    tools: { registerTool() {}, getTool: () => undefined, listTools: () => [] },
    syncAdapters: [],
    network: { async start() {}, async stop() {} },
    agentToolLoop: {},
  };
  context.runAgentToolLoop = async function*(input) {
    yield* createAgentToolLoopRunner(context)(input);
  };
  const runtime = createMemeLoopRuntime(context, { runStateStore: storage });
  let terminals = 0;
  const unsubscribe = runtime.subscribeToUpdates('target', update => {
    if (update.type === 'agent-done' || update.type === 'agent-error' || update.type === 'cancelled') terminals++;
    if (update.type === 'agent-error') errors.push(update);
  });
  const wake = vi.fn(async (delivery: ConversationInboxDelivery, requestId: string) => {
    const root = await storage.getMessageById(delivery.targetConversationId, requestId);
    if (!root) throw new Error('missing frozen root');
    await runtime.sendMessage({ conversationId: 'target', definitionId: 'test-agent', message: root.content, requestId, turnId: requestId });
  });
  const inbox = createConversationInboxCoordinator({
    storage,
    store,
    previewChars,
    localNodeId: nodeId,
    canAccessConversation: async id => (await storage.getConversationMeta(id)) !== null,
    lifecycle: {
      isBusy: id => storage.hasActiveConversationRun(id),
      subscribe: async (id, terminal) =>
        runtime.subscribeToUpdates(id, update => {
          if (update.type === 'agent-done' || update.type === 'agent-error' || update.type === 'cancelled') terminal();
        }),
      onError: error => {
        errors.push(error);
      },
    },
    wake,
  });
  context.conversationInbox = inbox;
  return {
    storage,
    store,
    inbox,
    runtime,
    requests,
    errors,
    gate,
    wake,
    async settled() {
      await vi.waitFor(() => {
        expect(errors).toEqual([]);
        expect(terminals).toBe(1);
      });
    },
    close() {
      inbox.dispose();
      unsubscribe();
      storage.close();
      queue.close();
    },
  };
}

function peer(storage: SQLiteAgentStorage): ChatSyncPeer {
  return {
    nodeId: 'A',
    exchangeVersionFrontierPage: async (offered, after, includeRemote, conversationIds) => {
      const remotePage = includeRemote ? await storage.getEventVersionFrontierPage({ limit: 128, after, conversationIds }) : { items: [] };
      const known = await storage.getEventVersionFrontiersForKeys(offered);
      return {
        remotePage,
        missingForRemote: offered.flatMap(frontier => {
          const current = known.find(item => item.conversationId === frontier.conversationId && item.originNodeId === frontier.originNodeId)?.maxContiguousOriginSequence ?? 0;
          return current < frontier.maxContiguousOriginSequence
            ? [{ conversationId: frontier.conversationId, originNodeId: frontier.originNodeId, fromExclusive: current, toInclusive: frontier.maxContiguousOriginSequence }]
            : [];
        }),
      };
    },
    pullMissingEvents: async (conversationId, ranges, after) => {
      const page = await storage.getConversationEventPage(conversationId, { limit: 128, direction: 'forward', ranges, after });
      return { items: page.items, ...(page.hasMoreAfter ? { nextCursor: page.endCursor } : {}) };
    },
    pushEvents: events => storage.insertEventsIfAbsent(events),
  };
}

it.each([false, true])('replays an already answered inbox delivery after full SQLite history sync without provider work (busy: %s)', async busy => {
  const directory = mkdtempSync(join(tmpdir(), 'memeloop-inbox-sync-'));
  const a = replica(directory, 'A', 12, busy);
  let b = replica(directory, 'B', 3);
  const input = { sourceConversationId: 'source', targetConversationId: 'target', deliveryId: 'original-delivery', message: 'Original letter has a longer preview than B allows' };
  try {
    for (const conversationId of ['source', 'target']) {
      await a.storage.appendLocalEvent({
        kind: 'metadataPatch',
        eventId: conversationId + '-meta',
        conversationId,
        originNodeId: 'A',
        timestamp: 1,
        patch: { definitionId: 'test-agent', title: conversationId },
      });
    }
    if (busy) {
      await a.runtime.sendMessage({ conversationId: 'target', definitionId: 'test-agent', message: 'Already working' });
      await vi.waitFor(() => {
        expect(a.errors).toEqual([]);
        expect(a.requests).toHaveLength(1);
      });
    }
    const original = await a.inbox.send(input);
    const secondInput = { ...input, deliveryId: 'second-delivery', message: 'Second letter in the same busy batch' };
    const second = busy ? await a.inbox.send(secondInput) : undefined;
    a.gate.resolve();
    await a.settled();
    expect(a.requests).toHaveLength(busy ? 2 : 1);
    expect(JSON.stringify(a.requests.at(-1))).toContain('Original let');
    expect(JSON.stringify(a.requests)).not.toContain('conversationInboxReceipt');
    const targetEvents = (await a.storage.getConversationEventPage('target', { limit: 128 })).items;
    expect(targetEvents.some(event => event.kind === 'message' && event.message.metadata?.conversationInbox)).toBe(true);
    expect(targetEvents.some(event => event.kind === 'message' && event.message.role === 'assistant' && event.message.content.includes('finished reading'))).toBe(true);
    const sync = new ChatSyncEngine({ nodeId: 'B', storage: b.storage, peers: () => [peer(a.storage)], failOnMessageSyncError: true });
    expect((await sync.syncOnce()).complete).toBe(true);
    expect((await sync.syncOnce()).complete).toBe(true);
    expect((await b.storage.getConversationEventPage('target', { limit: 128 })).items).toEqual(targetEvents);
    // Reopen B: deduplication must come from durable synchronized history, not process memory or A's queue.
    b.close();
    b = replica(directory, 'B', 3);
    b.gate.resolve();
    expect(await b.store.listPending({})).toEqual([]);
    const replay = await b.inbox.send(input);
    expect(replay).toEqual(original);
    if (second) expect(await b.inbox.send(secondInput)).toEqual(second);
    expect(replay.messages[0].preview).toBe('Original let');
    await b.inbox.send(input);
    await b.inbox.restore();
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(b.errors).toEqual([]);
    expect(b.requests).toHaveLength(0);
    expect(b.wake).not.toHaveBeenCalled();
    expect(await b.store.listPending({})).toEqual([]);
    const visible = await b.storage.getFullContentMessagePage('target', { limit: 32, maxBytes: 65536 });
    if (visible.reset) throw new Error('unexpected history reset');
    expect(visible.items.filter(message => message.metadata?.conversationInbox)).toHaveLength(1);
    expect(visible.items.some(message => message.metadata?.conversationInboxReceipt)).toBe(false);
    expect((await b.storage.getConversationEventPage('target', { limit: 128 })).items).toEqual(targetEvents);
    await expect(b.inbox.send({ ...input, message: 'Changed intent' })).rejects.toThrow('conversation_inbox_delivery_conflict');
  } finally {
    a.close();
    b.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
