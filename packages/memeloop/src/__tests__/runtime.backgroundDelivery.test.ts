import { describe, expect, it, vi } from 'vitest';
import { type BackgroundDelivery, BackgroundTaskService, MemoryBackgroundTaskStore } from '../agent-management/backgroundTasks.js';
import type { AgentLoopInput } from '../loopAPI/types.js';
import { MemoryAgentRunStateStore } from '../runState.js';
import { createMemeLoopRuntime, type MemeLoopRuntime } from '../runtime.js';
import type { WorkflowContext } from '../types.js';
import { createTestStorage } from './testStorage.js';

const nodeId = 'local';
const conversationId = 'parent';
const event: BackgroundDelivery = {
  conversationId,
  occurrenceId: 'background:one',
  prompt: 'check the results',
  results: [{ taskId: 'one', label: 'job', result: { ok: false, summary: 'failed', exitCode: null, detailRef: 'log:one' } }],
};

async function fixture(run?: WorkflowContext['runAgentToolLoop']) {
  const storage = createTestStorage();
  const store = new MemoryAgentRunStateStore();
  const ledger = new MemoryBackgroundTaskStore();
  const inputs: AgentLoopInput[] = [];
  const context: WorkflowContext = {
    localNodeId: nodeId,
    storage,
    tools: { registerTool: vi.fn(), getTool: vi.fn(), listTools: () => [] },
    backgroundTasks: new BackgroundTaskService({
      nodeId,
      store: ledger,
      deliver: input => runtime.deliverBackgroundEvent(input),
      async freeze(ids) {
        await Promise.all(ids.map(id => runtime.cancelAgent(id)));
      },
    }),
    async *runAgentToolLoop(input) {
      inputs.push(input);
      if (run) yield* run(input);
      else yield { type: 'message', data: 'done' };
    },
  };
  const start = () => createMemeLoopRuntime(context, { runStateStore: store });
  const runtime = start();
  await runtime.createAgent({ conversationId, definitionId: 'profile' });
  const meta = storage.state.conversations.get(conversationId)!;
  const check = (state: string, id = event.occurrenceId) =>
    vi.waitFor(async () => {
      expect((await store.getByRequest(nodeId, id))?.state).toBe(state);
    });
  return { storage, store, ledger, context, inputs, runtime, start, meta, check };
}

describe('runtime background delivery', () => {
  it('keeps ownership frozen if the main loop ignores cancellation past the stop deadline', async () => {
    let release!: () => void;
    const waiting = new Promise<void>(resolve => {
      release = resolve;
    });
    const { runtime, context, check } = await fixture(async function*() {
      await waiting;
      yield { type: 'thinking', data: 'late' };
    });
    await runtime.sendMessage({ conversationId, message: 'work', requestId: 'work' });
    await check('running', 'work');
    const service = context.backgroundTasks!;
    vi.useFakeTimers();
    try {
      const moving = service.prepare({ conversationId, fromNodeId: nodeId, toNodeId: 'other', transferId: 'move' });
      const failure = expect(moving).rejects.toMatchObject({ code: 'background_stop_unconfirmed' });
      await vi.advanceTimersByTimeAsync(10_001);
      await failure;
      expect((await service.transferState(conversationId))?.phase).toBe('freezing');
    } finally {
      release();
      vi.useRealTimers();
      await runtime.dispose();
    }
  });

  it('drains a pending ledger event after a pause without a new send', async () => {
    const { runtime, context, inputs, meta, store } = await fixture();
    const service = context.backgroundTasks!;
    vi.useFakeTimers();
    try {
      meta.instanceDelta = { status: { state: 'paused' } };
      const receipt = await service.start({
        conversationId,
        label: 'paused',
        kind: 'terminal',
        background: { resume: 'resume' },
      }, async () => ({ ok: true, summary: 'finished during pause' }));
      await vi.advanceTimersByTimeAsync(500);
      expect((await service.get(conversationId, receipt.taskId)).delivery).toBe('pending');
      expect(await store.listActive()).toEqual([]);
      meta.instanceDelta = {};
      await vi.advanceTimersByTimeAsync(2000);
      // Advancing the retry clock does not complete the native WebCrypto write preflight.
      await vi.waitFor(async () => {
        expect((await service.get(conversationId, receipt.taskId)).delivery).toBe('accepted');
        expect(inputs.map(input => input.backgroundDelivery?.occurrenceId)).toEqual([`background:${receipt.taskId}`]);
      });
    } finally {
      vi.useRealTimers();
      await runtime.dispose();
    }
  });

  it('retries the original outbox after startup is fenced and the restored conversation is still paused', async () => {
    const { runtime, storage, ledger, store, start, inputs, meta } = await fixture();
    vi.useFakeTimers();
    let restored: MemeLoopRuntime | undefined;
    try {
      vi.mocked(storage.appendLocalEvent).mockRejectedValueOnce(new Error('offline'));
      await runtime.deliverBackgroundEvent(event);
      await vi.advanceTimersByTimeAsync(0);
      const original = (await store.getByRequest(nodeId, event.occurrenceId))!;
      expect(original.state).toBe('queued');
      await runtime.dispose();
      const transfer = { conversationId, fromNodeId: 'old', toNodeId: nodeId, transferId: 'move' };
      await ledger.commit([{ conversationId, version: 1, tasks: [], transfer: { ...transfer, phase: 'accepted' } }]);
      restored = start();
      await vi.advanceTimersByTimeAsync(500);
      expect(inputs).toEqual([]);
      meta.instanceDelta = { status: { state: 'paused' } };
      await ledger.commit([{ conversationId, version: 2, tasks: [], transfer: { ...transfer, phase: 'committed' } }]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(inputs).toEqual([]);
      meta.instanceDelta = {};
      await vi.advanceTimersByTimeAsync(10_000);
      expect(inputs.map(input => input.runId)).toEqual([original.runId]);
      expect(await restored.getRunStatus(original.runId)).toMatchObject({ state: 'completed' });
      expect(storage.state.messages.map(message => message.role)).toEqual(['agent', 'assistant']);
    } finally {
      vi.useRealTimers();
      await restored?.dispose();
    }
  });

  it('does not prepare a handoff until the old main loop has left its finally block, even on a stop retry', async () => {
    let release!: () => void;
    const cleanup = new Promise<void>(resolve => {
      release = resolve;
    });
    const order: string[] = [];
    const { runtime, context, check } = await fixture(async function*(input) {
      try {
        yield { type: 'thinking', data: 'working' };
        await new Promise<void>(resolve => {
          input.signal!.addEventListener('abort', () => {
            resolve();
          }, { once: true });
        });
      } finally {
        order.push('closing');
        await cleanup;
        order.push('closed');
      }
    });
    const service = context.backgroundTasks!;
    await runtime.sendMessage({ conversationId, message: 'work', requestId: 'work' });
    await check('running', 'work');
    const moving = service.prepare({ conversationId, fromNodeId: nodeId, toNodeId: 'other', transferId: 'move' });
    try {
      await check('cancelled', 'work');
      expect(order).toEqual(['closing']);
      expect((await service.transferState(conversationId))?.phase).toBe('freezing');
      const retry = runtime.cancelAgent(conversationId).then(() => {
        order.push('confirmed');
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(order).toEqual(['closing']);
      release();
      await Promise.all([moving, retry]);
      expect(order).toEqual(['closing', 'closed', 'confirmed']);
      expect((await service.transferState(conversationId))?.phase).toBe('prepared');
    } finally {
      release();
      await runtime.dispose();
    }
  });

  it('keeps the durable outbox if the tail append fails and replays it after restart', async () => {
    const { runtime, storage, inputs, store, start, check } = await fixture();
    vi.mocked(storage.appendLocalEvent).mockRejectedValueOnce(new Error('offline'));
    expect(await runtime.deliverBackgroundEvent(event)).toBe(true);
    await vi.waitFor(() => {
      expect(storage.appendLocalEvent).toHaveBeenCalledTimes(2);
    });
    expect(inputs).toEqual([]);
    await runtime.dispose();
    expect(await store.getByRequest(nodeId, event.occurrenceId)).toMatchObject({
      state: 'queued',
      pendingSend: { backgroundDelivery: event },
    });
    const restored = start();
    await check('completed');
    expect(inputs).toHaveLength(1);
    expect(inputs[0].backgroundDelivery).toEqual(event);
    await restored.dispose();
  });

  it('does not consume a queued turn if the node loses ownership while busy', async () => {
    let release!: () => void;
    const pause = new Promise<void>(resolve => {
      release = resolve;
    });
    const { runtime, ledger, inputs, storage, check, store, context } = await fixture(async function*() {
      await pause;
      yield { type: 'thinking', data: 'done' };
    });
    await runtime.sendMessage({ conversationId, message: 'work', requestId: 'work' });
    await check('running', 'work');
    expect(await runtime.deliverBackgroundEvent(event)).toBe(true);
    await runtime.sendMessage({ conversationId, message: 'queued', requestId: 'queued' });
    await ledger.commit([{
      conversationId,
      tasks: [],
      version: 1,
      transfer: { conversationId, phase: 'released', transferId: 'moving', fromNodeId: nodeId, toNodeId: 'other' },
    }]);
    const fence = vi.spyOn(context.backgroundTasks!, 'assertOwner');
    release();
    await vi.waitFor(() => {
      expect(fence).toHaveBeenCalledTimes(2);
    });
    await runtime.dispose();
    expect(inputs).toHaveLength(1);
    expect(storage.state.messages.map(message => message.content)).toEqual(['work']);
    expect((await store.listActive()).map(run => run.requestId).sort()).toEqual([event.occurrenceId, 'queued']);
  });

  it('holds an already accepted result across a later input-required step until the human answers', async () => {
    let release!: () => void;
    const pause = new Promise<void>(resolve => {
      release = resolve;
    });
    const { runtime, storage, check, inputs } = await fixture(async function*(input) {
      if (input.message === 'ask') {
        await pause;
        yield { type: 'thinking', data: { status: 'input-required' } };
      }
      yield { type: 'thinking', data: 'done' };
    });
    await runtime.sendMessage({ conversationId, message: 'ask', requestId: 'ask' });
    await check('running', 'ask');
    expect(await runtime.deliverBackgroundEvent(event)).toBe(true);
    release();
    await check('completed', 'ask');
    expect(await runtime.deliverBackgroundEvent({ ...event, occurrenceId: 'background:two' })).toBe(false);
    expect(inputs).toHaveLength(1);
    await runtime.sendMessage({ conversationId, message: 'answer' });
    await check('completed');
    expect(storage.state.messages.map(message => message.role)).toEqual(['user', 'user', 'agent']);
    expect(inputs.at(-1)?.backgroundDelivery).toEqual(event);
    await runtime.dispose();
  });

  it('persists the entire event behind a busy run and restores it without taking it as a supplement', async () => {
    const { runtime, store, inputs, storage, start, check } = await fixture(async function*(input) {
      if (!input.backgroundDelivery) {
        await new Promise<void>(resolve => {
          input.signal!.addEventListener('abort', () => {
            resolve();
          }, { once: true });
        });
      }
      yield { type: 'thinking', data: 'done' };
    });
    await runtime.sendMessage({ conversationId, requestId: 'foreground', message: 'busy' });
    await check('running', 'foreground');
    const mutable = structuredClone(event);
    const sending = runtime.deliverBackgroundEvent(mutable);
    mutable.results[0].result.summary = 'mutated';
    expect(await sending).toBe(true);
    await inputs[0].takePendingInput!();
    const saved = (await store.getByRequest(nodeId, event.occurrenceId))!;
    expect(saved).toMatchObject({
      state: 'accepted',
      turnId: event.occurrenceId,
      pendingSend: { backgroundDelivery: event, delivery: 'queue' },
    });
    expect(await runtime.getRunStatus(saved.runId)).not.toHaveProperty('pendingSend');
    await expect(runtime.deliverBackgroundEvent(mutable)).rejects.toThrow('payload drift');
    expect(storage.state.messages.map(message => message.role)).toEqual(['user']);
    await runtime.dispose();
    const restored = start();
    await check('completed');
    expect(inputs).toHaveLength(2);
    expect(inputs[1].backgroundDelivery).toEqual(event);
    expect(storage.state.messages.map(message => message.role)).toEqual(['user', 'agent']);
    await restored.dispose();
  });

  it('defers inactive, closed, cancelled, foreign, and input-required conversations without creating runs', async () => {
    const { runtime, store, inputs, storage, meta } = await fixture();
    for (
      const patch of [
        { lifecycle: { state: 'trash' as const, at: 1 } },
        { lifecycle: { state: 'purged' as const, at: 1 } },
        { executionPeerId: 'other' },
        { instanceDelta: { closed: true } },
        { instanceDelta: { status: { state: 'canceled' } } },
        { instanceDelta: { status: { state: 'input-required' } } },
      ]
    ) {
      storage.state.conversations.set(conversationId, { ...meta, ...patch });
      expect(await runtime.deliverBackgroundEvent(event)).toBe(false);
    }
    storage.state.conversations.set(conversationId, meta);
    await runtime.cancelAgent(conversationId);
    expect(await runtime.deliverBackgroundEvent(event)).toBe(false);
    expect(await store.listActive()).toEqual([]);
    expect(storage.state.messages).toEqual([]);
    expect(inputs).toEqual([]);
    await runtime.dispose();
  });

  it.each(['freezing', 'prepared', 'released'] as const)('fences %s conversations on admission and recovery', async phase => {
    const { runtime, store, ledger, inputs, storage, start } = await fixture();
    await runtime.dispose();
    await ledger.commit([{
      conversationId,
      tasks: [],
      version: 1,
      transfer: { conversationId, phase, transferId: 'moving', fromNodeId: nodeId, toNodeId: 'other' },
    }]);
    const now = Date.now();
    await store.createOrGet({
      conversationId,
      definitionId: 'profile',
      state: 'accepted',
      acceptedAt: now,
      updatedAt: now,
      requestPeerId: nodeId,
      runId: 'old-run',
      requestId: 'old',
      turnId: 'old',
      payloadDigest: 'digest',
      pendingSend: { message: 'do not restore', order: 1 },
    });
    const restored = start();
    const blocked = 'background_handoff_in_progress';
    await expect(restored.sendMessage({ conversationId, message: 'new' })).rejects.toThrow(blocked);
    await expect(restored.deliverBackgroundEvent(event)).rejects.toThrow(blocked);
    await expect(restored.continueConversation({ conversationId })).rejects.toThrow(blocked);
    await expect(restored.retryTurn({ conversationId, turnId: 'old', newTurnId: 'new', requestId: 'retry' })).rejects.toThrow(blocked);
    expect(inputs).toEqual([]);
    expect(storage.state.messages).toEqual([]);
    expect(await store.listActive()).toMatchObject([{ runId: 'old-run', state: 'accepted' }]);
    await restored.dispose();
  });

  it('serializes duplicate admission, rejects drift and recognizes the durable receipt after run pruning', async () => {
    const { runtime, store, inputs, storage, start, check } = await fixture();
    expect(await Promise.all([runtime.deliverBackgroundEvent(event), runtime.deliverBackgroundEvent(event)])).toEqual([true, true]);
    await check('completed');
    await expect(runtime.deliverBackgroundEvent({ ...event, prompt: 'different' })).rejects.toThrow();
    expect(inputs[0].backgroundDelivery).toEqual(event);
    expect(inputs[0].persistedUserMessage).toBeUndefined();
    expect(inputs[0].userMessage).toBeUndefined();
    expect(storage.state.messages.map(message => [message.role, message.turnId])).toEqual([
      ['agent', event.occurrenceId],
      ['assistant', event.occurrenceId],
    ]);
    await runtime.dispose();
    await store.prune({ finishedBefore: Date.now() + 1, maxRecords: 0 });
    expect(await store.getByRequest(nodeId, event.occurrenceId)).toBeUndefined();
    const restored = start();
    expect(await restored.deliverBackgroundEvent(event)).toBe(true);
    expect(inputs).toHaveLength(1);
    expect(await store.listActive()).toEqual([]);
    await restored.dispose();
  });
});
