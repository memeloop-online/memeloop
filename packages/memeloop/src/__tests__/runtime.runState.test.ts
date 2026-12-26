import { describe, expect, it, vi } from 'vitest';

import type { ConversationEvent } from '../conversation/index.js';
import { runRegistryToolCalls } from '../loopAPI/agent-tool-loop/toolCallRunner.js';
import { normalizePendingToolCall } from '../loopAPI/agent-tool-loop/toolUseGate.js';
import { LoopRegistryImpl } from '../loopAPI/registry.js';
import type { AgentLoopInput } from '../loopAPI/types.js';
import { type AgentRunRecord, type AgentRunState, MemoryAgentRunStateStore } from '../runState.js';
import { createMemeLoopRuntime, type MemeLoopRunState, type MemeLoopRuntime } from '../runtime.js';
import type { FullAgentStorage, ToolInvocationContext, WorkflowContext } from '../types.js';
import { createTestStorage } from './testStorage.js';

function createContext(runAgentToolLoop?: WorkflowContext['runAgentToolLoop']): {
  context: WorkflowContext;
  events: ConversationEvent[];
} {
  const events: ConversationEvent[] = [];
  const storage: FullAgentStorage = createTestStorage({ events }, {
    upsertConversationMetadata: vi.fn().mockRejectedValue(new Error('snapshot writer must not be used')),
  });
  return {
    events,
    context: {
      storage,
      localNodeId: 'peer-local',
      llmProvider: { name: 'test', chat: vi.fn().mockResolvedValue('') },
      tools: { registerTool: vi.fn(), getTool: vi.fn(), listTools: vi.fn().mockReturnValue([]) },
      syncAdapters: [],
      network: { start: vi.fn(), stop: vi.fn() },
      runAgentToolLoop,
    },
  };
}

async function waitForState(
  runtime: MemeLoopRuntime,
  runId: string,
  state: MemeLoopRunState,
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await runtime.getRunStatus(runId))?.state === state) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error(`Run ${runId} did not reach ${state}`);
}

async function transitionAsExecutor(
  store: MemoryAgentRunStateStore,
  runId: string,
  expectedStates: readonly AgentRunState[],
  next: AgentRunRecord,
): Promise<boolean> {
  const lease = await store.claimExecution(runId, 'test-recovery-owner', Date.now(), 60_000);
  if (!lease) throw new Error(`unable to claim test execution lease for ${runId}`);
  try {
    return await store.transition(runId, expectedStates, next, { executionLease: lease });
  } finally {
    await store.releaseExecution(lease);
  }
}

describe('MemeLoopRuntime durable run state', () => {
  it('fails closed without an explicit durable or ephemeral run store', () => {
    const { context } = createContext();
    expect(() => createMemeLoopRuntime(context)).toThrow('requires a durable runStateStore');
  });

  it('returns a bounded handle and persists terminal status', async () => {
    const { context } = createContext(async function*() {
      yield { type: 'thinking', data: 'ok' };
    });
    const store = new MemoryAgentRunStateStore();
    const runtime = createMemeLoopRuntime(context, { runStateStore: store });
    const handle = await runtime.sendMessage({
      conversationId: 'conversation-1',
      message: 'hello',
      definitionId: 'definition-1',
      requestPeerId: 'peer-local',
      requestId: 'request-1',
      turnId: 'turn-1',
    });

    expect(handle).toMatchObject({
      conversationId: 'conversation-1',
      requestId: 'request-1',
      turnId: 'turn-1',
      state: 'accepted',
    });
    await waitForState(runtime, handle.runId, 'completed');
    expect((await store.get(handle.runId))?.conversationId).toBe('conversation-1');
  });

  it('deduplicates retries and rejects request payload drift', async () => {
    const executed = vi.fn();
    const { context } = createContext(async function*() {
      executed();
      yield { type: 'thinking', data: 'ok' };
    });
    const runtime = createMemeLoopRuntime(context, { runStateStore: new MemoryAgentRunStateStore() });
    const request = {
      conversationId: 'conversation-1',
      message: 'hello',
      definitionId: 'definition-1',
      requestPeerId: 'peer-local',
      requestId: 'request-stable',
      turnId: 'turn-stable',
    };
    const first = await runtime.sendMessage(request);
    const second = await runtime.sendMessage(request);
    expect(second.runId).toBe(first.runId);
    await waitForState(runtime, first.runId, 'completed');
    expect(executed).toHaveBeenCalledTimes(1);
    await expect(runtime.sendMessage({ ...request, message: 'changed' })).rejects.toThrow(
      'payload drift',
    );
  });

  it('canonicalizes metadata key order and bounds payload hashing before acceptance', async () => {
    const { context } = createContext(async function*() {
      yield { type: 'thinking', data: 'ok' };
    });
    const runtime = createMemeLoopRuntime(context, {
      runStateStore: new MemoryAgentRunStateStore(),
    });
    const base = {
      conversationId: 'conversation-canonical',
      message: 'hello',
      definitionId: 'definition-1',
      requestPeerId: 'peer-local',
      requestId: 'request-canonical',
      turnId: 'turn-canonical',
    };
    const first = await runtime.sendMessage({
      ...base,
      userMessage: {
        messageId: base.turnId,
        metadata: { z: 1, a: 2 },
      },
    });
    const replay = await runtime.sendMessage({
      ...base,
      userMessage: {
        messageId: base.turnId,
        metadata: { a: 2, z: 1 },
      },
    });
    expect(replay.runId).toBe(first.runId);

    await expect(runtime.sendMessage({
      ...base,
      requestId: 'request-oversized',
      turnId: 'turn-oversized',
      message: 'x'.repeat(1_048_577),
    })).rejects.toThrow('canonical_json_max_string_code_units');
  });

  it('does not overwrite cancellation with late completion', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const { context } = createContext(async function*() {
      await gate;
      yield { type: 'thinking', data: 'late' };
    });
    const runtime = createMemeLoopRuntime(context, { runStateStore: new MemoryAgentRunStateStore() });
    const handle = await runtime.sendMessage({
      conversationId: 'conversation-cancel',
      message: 'wait',
      definitionId: 'definition-1',
      requestPeerId: 'peer-local',
      requestId: 'request-cancel',
      turnId: 'turn-cancel',
    });
    await waitForState(runtime, handle.runId, 'running');
    expect(await runtime.cancelRun(handle.runId)).toBe(true);
    release();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect((await runtime.getRunStatus(handle.runId))?.state).toBe('cancelled');
  });

  it('keeps an accepted record without a persisted turn replayable after restart', async () => {
    const store = new MemoryAgentRunStateStore();
    const now = Date.now();
    const active = await store.createOrGet({
      runId: 'old-run',
      conversationId: 'old-conversation',
      definitionId: 'definition-1',
      turnId: 'old-turn',
      requestPeerId: 'peer-local',
      requestId: 'old-request',
      payloadDigest: 'digest',
      state: 'accepted',
      acceptedAt: now,
      updatedAt: now,
    });
    expect(active.state).toBe('accepted');
    const { context } = createContext();
    const runtime = createMemeLoopRuntime(context, { runStateStore: store });
    const recovered = await runtime.getRunStatus('old-run');
    expect(recovered).toMatchObject({ state: 'accepted' });
  });

  it('fences simultaneous runtime recovery so only one executor replays a durable run', async () => {
    const store = new MemoryAgentRunStateStore();
    const now = Date.now();
    let executions = 0;
    let release!: () => void;
    const started = new Promise<void>(resolve => {
      release = resolve;
    });
    const { context } = createContext(async function*() {
      executions += 1;
      await started;
      yield { type: 'thinking', data: 'recovered once' };
    });
    await context.storage.appendLocalEvent({
      kind: 'metadataPatch',
      eventId: 'metadata:lease-recovery',
      conversationId: 'lease-recovery-conversation',
      originNodeId: 'peer-local',
      timestamp: now,
      patch: {
        title: 'definition-1',
        definitionId: 'definition-1',
        isUserInitiated: true,
      },
    });
    await context.storage.appendLocalEvent({
      kind: 'message',
      eventId: 'lease-recovery-turn',
      conversationId: 'lease-recovery-conversation',
      originNodeId: 'peer-local',
      timestamp: now,
      message: {
        messageId: 'lease-recovery-turn',
        turnId: 'lease-recovery-turn',
        role: 'user',
        parts: [{ type: 'text', text: 'resume' }],
        content: 'resume',
      },
    });
    await store.createOrGet({
      runId: 'lease-recovery-run',
      conversationId: 'lease-recovery-conversation',
      definitionId: 'definition-1',
      turnId: 'lease-recovery-turn',
      requestPeerId: 'peer-local',
      requestId: 'lease-recovery-request',
      payloadDigest: 'lease-recovery-digest',
      state: 'accepted',
      acceptedAt: now,
      updatedAt: now,
    });

    const first = createMemeLoopRuntime(context, { runStateStore: store });
    const second = createMemeLoopRuntime(context, { runStateStore: store });
    await waitForState(first, 'lease-recovery-run', 'running');
    expect(executions).toBe(1);
    release();
    await waitForState(second, 'lease-recovery-run', 'completed');
    expect(executions).toBe(1);
    await first.dispose();
    await second.dispose();
  });

  it.each(['queued', 'running'] as const)('resumes a %s run with its persisted user root after restart', async (state) => {
    const store = new MemoryAgentRunStateStore();
    const now = Date.now();
    await store.createOrGet({
      runId: `restart-${state}-run`,
      conversationId: `restart-${state}-conversation`,
      definitionId: 'definition-1',
      turnId: `restart-${state}-turn`,
      requestPeerId: 'peer-local',
      requestId: `restart-${state}-request`,
      payloadDigest: 'restart-payload-digest',
      state: 'accepted',
      acceptedAt: now,
      updatedAt: now,
    });
    if (state === 'queued') {
      await transitionAsExecutor(store, `restart-${state}-run`, ['accepted'], {
        runId: `restart-${state}-run`,
        conversationId: `restart-${state}-conversation`,
        definitionId: 'definition-1',
        turnId: `restart-${state}-turn`,
        requestPeerId: 'peer-local',
        requestId: `restart-${state}-request`,
        payloadDigest: 'restart-payload-digest',
        state: 'queued',
        acceptedAt: now,
        updatedAt: now,
      });
    } else {
      await transitionAsExecutor(store, `restart-${state}-run`, ['accepted'], {
        runId: `restart-${state}-run`,
        conversationId: `restart-${state}-conversation`,
        definitionId: 'definition-1',
        turnId: `restart-${state}-turn`,
        requestPeerId: 'peer-local',
        requestId: `restart-${state}-request`,
        payloadDigest: 'restart-payload-digest',
        state: 'queued',
        acceptedAt: now,
        updatedAt: now,
      });
      await transitionAsExecutor(store, `restart-${state}-run`, ['queued'], {
        runId: `restart-${state}-run`,
        conversationId: `restart-${state}-conversation`,
        definitionId: 'definition-1',
        turnId: `restart-${state}-turn`,
        requestPeerId: 'peer-local',
        requestId: `restart-${state}-request`,
        payloadDigest: 'restart-payload-digest',
        state: 'running',
        acceptedAt: now,
        updatedAt: now,
        startedAt: now,
      });
    }
    const { context } = createContext(async function*(input) {
      yield { type: 'message', data: `resumed:${input.message}` };
    });
    context.storage = createTestStorage({
      messages: [{
        messageId: `restart-${state}-turn`,
        turnId: `restart-${state}-turn`,
        conversationId: `restart-${state}-conversation`,
        originNodeId: 'peer-local',
        originSequence: 1,
        timestamp: now,
        lamportClock: 1,
        role: 'user',
        content: 'resume this',
        parts: [{ type: 'text', text: 'resume this' }],
      }],
    });
    const runtime = createMemeLoopRuntime(context, { runStateStore: store });

    await waitForState(runtime, `restart-${state}-run`, 'completed');

    expect((await store.get(`restart-${state}-run`))?.error).toBeUndefined();
    await runtime.dispose();
  });

  it('owns isolated registries and disposes only its own pending state', async () => {
    const runner = async function*() {
      yield { type: 'thinking' as const, data: 'ok' };
    };
    const first = createContext(runner);
    const second = createContext(runner);
    const firstRuntime = createMemeLoopRuntime(first.context, {
      runStateStore: new MemoryAgentRunStateStore(),
    });
    const secondRuntime = createMemeLoopRuntime(second.context, {
      runStateStore: new MemoryAgentRunStateStore(),
    });

    for (const context of [first.context, second.context]) {
      expect(context.loopRegistry).toBeUndefined();
      expect(context.hooks).toBeUndefined();
      expect(context.toolSchemas).toBeUndefined();
      expect(context.promptPlugins).toBeUndefined();
      expect(context.toolApprovals).toBeUndefined();
      expect(context.questionWaits).toBeUndefined();
    }

    await firstRuntime.dispose();
    await expect(secondRuntime.createAgent({
      definitionId: 'definition-2',
      conversationId: 'second-still-live',
    })).resolves.toEqual({ conversationId: 'second-still-live' });
    await secondRuntime.dispose();
  });
});

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => {
    release = resolve;
  });
  return { promise, release };
}

function workflowContext(run: NonNullable<WorkflowContext['runAgentToolLoop']>) {
  const fixture = createContext(run);
  const registry = new LoopRegistryImpl();
  registry.registerProfile({ id: 'profile', name: 'Profile', description: '', workflow: { kind: 'builtin', id: 'builtin:custom/default' } });
  registry.registerLoop({
    id: 'custom',
    name: 'Custom',
    description: 'Use IDs different from the delivery names.',
    resolveCapabilities: async () => ({
      sendModes: [
        { id: 'add', label: 'Add', delivery: 'supplement' },
        { id: 'later', label: 'Later', delivery: 'queue' },
        { id: 'now', label: 'Now', delivery: 'interrupt' },
        { id: 'shorten', label: 'Shorten', beforeSend: 'compact' },
      ],
      settings: { threshold: { type: 'number', label: 'Threshold', default: 0.85 } },
    }),
    createRunner: () => run,
  });
  fixture.context.loopRegistry = registry;
  fixture.context.getWorkflowSettings = () => ({ threshold: 0.7, defaultSendMode: 'later' });
  return fixture;
}

describe('workflow send scheduling', () => {
  const base = { conversationId: 'conversation', definitionId: 'profile' };
  const attachment = { contentHash: `sha256:${'a'.repeat(64)}`, filename: 'image.png', mimeType: 'image/png', size: 24 };

  it('delivers the original user message only at the tool boundary, leaving explicit and default queues intact', async () => {
    const boundary = gate();
    const afterTools = gate();
    const calls: AgentLoopInput[] = [];
    const { context, events } = workflowContext(async function*(input) {
      calls.push(input);
      if (input.message === 'first') {
        await boundary.promise;
        await input.takePendingInput?.();
        await input.takePendingInput?.();
        await afterTools.promise;
      }
      yield { type: 'message', data: `reply:${input.message}` };
    });
    const store = new MemoryAgentRunStateStore();
    const runtime = createMemeLoopRuntime(context, { runStateStore: store });
    const first = await runtime.sendMessage({ ...base, message: 'first' });
    await waitForState(runtime, first.runId, 'running');
    const queued = await runtime.sendMessage({ ...base, message: 'second' });
    const request = {
      ...base,
      message: 'extra',
      sendMode: 'add',
      requestId: 'stable',
      userMessage: { metadata: { author: 'me' }, attachments: [attachment] },
    };
    const extra = await runtime.sendMessage(request);
    expect(await runtime.sendMessage(request)).toEqual(extra);
    await expect(runtime.sendMessage({ ...request, sendMode: 'now' })).rejects.toThrow('payload drift');
    const compact = await runtime.sendMessage({ ...base, message: 'third', sendMode: 'shorten' });
    expect((await store.get(extra.runId))?.pendingSend?.userMessage?.attachments).toEqual([attachment]);
    expect(await runtime.getRunStatus(extra.runId)).not.toHaveProperty('pendingSend');
    expect(events.filter(event => event.kind === 'message')).toHaveLength(1);
    boundary.release();
    await waitForState(runtime, extra.runId, 'completed');
    expect(await store.get(extra.runId)).not.toHaveProperty('pendingSend');
    expect((await runtime.getRunStatus(queued.runId))?.state).toBe('accepted');
    expect(calls).toHaveLength(1);
    expect(events.filter(event => event.kind === 'message' && event.message.content === 'extra')).toEqual([
      expect.objectContaining({
        message: expect.objectContaining({
          role: 'user',
          messageId: extra.turnId,
          attachments: [attachment],
          metadata: { author: 'me', supplementToRunId: first.runId },
        }),
      }),
    ]);
    afterTools.release();
    await waitForState(runtime, compact.runId, 'completed');
    expect(calls.map(call => call.message)).toEqual(['first', 'second', 'third']);
    expect(calls[1]).toMatchObject({ sendMode: 'later', workflowSettings: { threshold: 0.7 } });
    expect(calls[2]).toMatchObject({ sendMode: 'shorten', compactFirst: true });
    await runtime.dispose();
  });

  it('waits for interrupted cleanup, preserves FIFO, and allows withdrawing a waiting draft', async () => {
    const cleanup = gate();
    const calls: string[] = [];
    const { context, events } = workflowContext(async function*(input) {
      calls.push(input.message);
      if (input.message === 'first') {
        await new Promise<void>(resolve =>
          input.signal?.addEventListener('abort', () => {
            resolve();
          }, { once: true })
        );
        await cleanup.promise;
      }
      yield { type: 'thinking', data: input.message };
    });
    const runtime = createMemeLoopRuntime(context, { allowEphemeralRunState: true });
    const first = await runtime.sendMessage({ ...base, message: 'first', sendMode: 'now' });
    await vi.waitFor(() => {
      expect(calls).toEqual(['first']);
    });
    const [, withdrawn, last] = await Promise.all(['a', 'withdraw', 'b'].map(message => runtime.sendMessage({ ...base, message })));
    expect(await runtime.cancelRun(withdrawn.runId)).toBe(true);
    await expect(runtime.sendMessage({ ...base, message: 'x'.repeat(130 * 1024), sendMode: 'later' }))
      .rejects.toThrow('USER_MESSAGE_TOO_LARGE');
    await expect(runtime.sendMessage({ ...base, message: 'bad', sendMode: 'now', userMessage: { originNodeId: 'wrong-node' } }))
      .rejects.toThrow('originNodeId');
    expect((await runtime.getRunStatus(first.runId))?.state).toBe('running');
    const interrupt = await runtime.sendMessage({ ...base, message: 'priority', sendMode: 'now', requestId: 'interrupt' });
    await waitForState(runtime, first.runId, 'cancelled');
    expect(calls).toEqual(['first']);
    cleanup.release();
    await waitForState(runtime, last.runId, 'completed');
    expect(calls).toEqual(['first', 'priority', 'a', 'b']);
    expect(await runtime.sendMessage({ ...base, message: 'priority', sendMode: 'now', requestId: 'interrupt' })).toEqual(interrupt);
    expect(events.some(event => event.kind === 'message' && event.message.content === 'withdraw')).toBe(false);
    await runtime.dispose();
  });

  it('drains interrupted parallel writes and pairs all results before admitting the next turn to history', async () => {
    const started = gate();
    const finishWrite = gate();
    const order: string[] = [];
    const { context, events } = workflowContext(async function*(input) {
      order.push(input.message);
      if (input.message !== 'first') return;
      yield* runRegistryToolCalls({
        context,
        agentToolLoopOptions: {},
        conversationId: input.conversationId,
        turnId: input.persistedUserMessage!.turnId,
        messageIdentity: 'batch',
        parallel: true,
        calls: ['finished', 'aborted', 'writing'].map(toolId => normalizePendingToolCall({ found: true, toolId, toolCallId: `call-${toolId}`, parameters: {}, originalText: '' })),
        recentToolCalls: [],
        signal: input.signal,
      });
    });
    context.tools.getTool = toolId => async (_params: unknown, invocation: ToolInvocationContext) => {
      if (toolId === 'finished') return 'already done';
      if (toolId === 'aborted') {
        return new Promise<never>((_resolve, reject) => {
          invocation.signal?.addEventListener('abort', () => {
            reject(new Error('private error'));
          }, { once: true });
        });
      }
      started.release();
      await finishWrite.promise;
      order.push('write committed');
      return 'write succeeded';
    };
    const runtime = createMemeLoopRuntime(context, { allowEphemeralRunState: true });
    try {
      const first = await runtime.sendMessage({ ...base, message: 'first' });
      await started.promise;
      const next = await runtime.sendMessage({ ...base, message: 'next', sendMode: 'now' });
      await waitForState(runtime, first.runId, 'cancelled');
      expect((await runtime.getRunStatus(next.runId))?.state).toBe('accepted');
      finishWrite.release();
      await waitForState(runtime, next.runId, 'completed');
      expect(order).toEqual(['first', 'write committed', 'next']);
      expect(events.flatMap(event => event.kind === 'message' ? [event.message] : [])).toMatchObject([
        { role: 'user', content: 'first' },
        { role: 'tool', turnId: first.turnId, parts: [{ toolCallId: 'call-finished', result: 'already done', isError: false }] },
        { role: 'tool', turnId: first.turnId, parts: [{ toolCallId: 'call-aborted', result: expect.stringContaining('unknown'), isError: true }] },
        { role: 'tool', turnId: first.turnId, parts: [{ toolCallId: 'call-writing', result: 'write succeeded', isError: false }] },
        { role: 'user', content: 'next' },
      ]);
    } finally {
      finishWrite.release();
      await runtime.dispose();
    }
  });

  it('never writes results from a parallel executor that lost its fence', async () => {
    const { context, events } = createContext();
    const controller = new AbortController();
    const batch = runRegistryToolCalls({
      context,
      agentToolLoopOptions: {},
      conversationId: 'conversation',
      turnId: 'root',
      messageIdentity: 'batch',
      parallel: true,
      calls: ['one', 'two'].map(toolId => normalizePendingToolCall({ found: true, toolId, toolCallId: toolId, parameters: {}, originalText: '' })),
      recentToolCalls: [],
      signal: controller.signal,
      executeCall: async () => {
        controller.abort();
        return { text: 'stale', isError: false };
      },
    });
    await expect(batch.next()).rejects.toMatchObject({ name: 'AbortError' });
    expect(events).toHaveLength(0);
  });

  it('falls back once when the final answer wins the race with a supplement', async () => {
    const finish = gate();
    const calls: string[] = [];
    const { context } = workflowContext(async function*(input) {
      calls.push(input.message);
      if (input.message === 'first') await finish.promise;
      yield { type: 'message', data: 'final' };
    });
    const runtime = createMemeLoopRuntime(context, { allowEphemeralRunState: true });
    await runtime.sendMessage({ ...base, message: 'first' });
    const next = await runtime.sendMessage({ ...base, message: 'extra', sendMode: 'add' });
    finish.release();
    await waitForState(runtime, next.runId, 'completed');
    expect(calls).toEqual(['first', 'extra']);
    await runtime.dispose();
  });

  it('reuses the supplement event in a fresh turn if the parent stops during append', async () => {
    const boundary = gate();
    const appending = gate();
    const finish = gate();
    const calls: string[] = [];
    const { context, events } = workflowContext(async function*(input) {
      calls.push(input.message);
      if (input.message === 'busy') {
        await boundary.promise;
        await input.takePendingInput?.();
      }
      yield { type: 'thinking', data: input.message };
    });
    const append = context.storage.appendLocalEvent.bind(context.storage);
    context.storage.appendLocalEvent = async draft => {
      if (draft.kind === 'message' && draft.message.content === 'extra') {
        appending.release();
        await finish.promise;
      }
      return append(draft);
    };
    const runtime = createMemeLoopRuntime(context, { allowEphemeralRunState: true });
    const first = await runtime.sendMessage({ ...base, message: 'busy' });
    const extra = await runtime.sendMessage({ ...base, message: 'extra', sendMode: 'add' });
    boundary.release();
    await appending.promise;
    await runtime.cancelRun(first.runId);
    finish.release();
    await waitForState(runtime, extra.runId, 'completed');
    expect(calls).toEqual(['busy', 'extra']);
    expect(events.filter(event => event.kind === 'message' && event.message.content === 'extra')).toHaveLength(1);
    await runtime.dispose();
  });

  it('rejects turn identity collisions before and after the original user event is appended', async () => {
    const finish = gate();
    const calls: string[] = [];
    const { context } = workflowContext(async function*(input) {
      calls.push(input.message);
      if (input.message === 'busy') await finish.promise;
      yield { type: 'thinking', data: input.message };
    });
    const runtime = createMemeLoopRuntime(context, { allowEphemeralRunState: true });
    await runtime.sendMessage({ ...base, message: 'busy' });
    const first = await runtime.sendMessage({ ...base, message: 'A', requestId: 'first', turnId: 'T' });
    const collision = { ...base, message: 'B', requestId: 'fresh', turnId: 'T', sendMode: 'now' };
    await expect(runtime.sendMessage(collision)).rejects.toThrow('send_turn_already_pending');
    finish.release();
    await waitForState(runtime, first.runId, 'completed');
    await expect(runtime.sendMessage(collision)).rejects.toThrow('send_turn_payload_conflict');
    await expect(runtime.sendMessage({ ...collision, message: 'A', userMessage: { attachments: [attachment] } })).rejects.toThrow('send_turn_payload_conflict');
    expect(calls).toEqual(['busy', 'A']);
    await runtime.dispose();
  });

  it('waits out a stale head lease without letting a fresh send overtake recovery', async () => {
    const calls: string[] = [];
    const { context } = workflowContext(async function*(input) {
      calls.push(input.message);
      yield { type: 'thinking', data: 'ok' };
    });
    const store = new MemoryAgentRunStateStore();
    const now = Date.now();
    for (const [order, message] of ['fenced', 'waiting'].entries()) {
      await store.createOrGet({
        ...base,
        runId: message,
        requestId: `request-${message}`,
        turnId: `turn-${message}`,
        state: 'accepted',
        acceptedAt: now,
        updatedAt: now,
        requestPeerId: 'peer-local',
        payloadDigest: 'digest',
        pendingSend: { order, message },
      });
    }
    await store.claimExecution('fenced', 'previous-runtime', now, 125);
    const runtime = createMemeLoopRuntime(context, { runStateStore: store, executionLeaseMs: 150 });
    const last = await runtime.sendMessage({ ...base, message: 'fresh' });
    await waitForState(runtime, last.runId, 'completed');
    expect(calls).toEqual(['fenced', 'waiting', 'fresh']);
    await runtime.dispose();
  });

  it('preserves the accepted user root when an interrupt arrives before the first execution lease', async () => {
    const calls: string[] = [];
    const { context, events } = workflowContext(async function*(input) {
      calls.push(input.message);
      yield { type: 'thinking', data: 'ok' };
    });
    const store = new MemoryAgentRunStateStore();
    const gateLease = gate();
    const claim = store.claimExecution.bind(store);
    vi.spyOn(store, 'claimExecution').mockImplementationOnce(async (...args) => {
      await gateLease.promise;
      return claim(...args);
    });
    const runtime = createMemeLoopRuntime(context, { runStateStore: store });
    const old = await runtime.sendMessage({ ...base, message: 'old' });
    const priority = await runtime.sendMessage({ ...base, message: 'new', sendMode: 'now' });
    gateLease.release();
    await waitForState(runtime, priority.runId, 'completed');
    expect((await store.get(old.runId))?.state).toBe('cancelled');
    expect(events.flatMap(event => event.kind === 'message' ? [event.message.content] : [])).toEqual(['old', 'new']);
    expect(calls).toEqual(['new']);
    await runtime.dispose();
  });

  it('recovers accepted drafts without user events and retains the chosen mode and attachment', async () => {
    const calls: AgentLoopInput[] = [];
    const { context } = workflowContext(async function*(input) {
      calls.push(input);
      yield { type: 'thinking', data: 'ok' };
    });
    const store = new MemoryAgentRunStateStore();
    const now = Date.now();
    for (const order of [2, 1]) {
      await store.createOrGet({
        ...base,
        runId: `run-${order}`,
        requestId: `request-${order}`,
        turnId: `turn-${order}`,
        state: 'accepted',
        acceptedAt: now,
        updatedAt: now,
        requestPeerId: 'peer-local',
        payloadDigest: 'digest',
        pendingSend: { order, message: `draft-${order}`, sendMode: 'shorten', compactFirst: true, userMessage: { attachments: [attachment] } },
      });
    }
    const runtime = createMemeLoopRuntime(context, { runStateStore: store });
    await waitForState(runtime, 'run-2', 'completed');
    expect(calls.map(input => input.message)).toEqual(['draft-1', 'draft-2']);
    expect(calls[0]).toMatchObject({ sendMode: 'shorten', compactFirst: true, persistedUserMessage: { attachments: [attachment] } });
    await runtime.dispose();
  });

  it('retains waiting drafts across a clean shutdown but never restarts a withdrawn one', async () => {
    const calls: string[] = [];
    const { context } = workflowContext(async function*(input) {
      calls.push(input.message);
      if (input.message === 'busy') {
        await new Promise<void>(resolve =>
          input.signal?.addEventListener('abort', () => {
            resolve();
          }, { once: true })
        );
      }
      yield { type: 'thinking', data: 'ok' };
    });
    const store = new MemoryAgentRunStateStore();
    const first = createMemeLoopRuntime(context, { runStateStore: store });
    await first.sendMessage({ ...base, message: 'busy' });
    await vi.waitFor(() => {
      expect(calls).toEqual(['busy']);
    });
    const waiting = await first.sendMessage({ ...base, message: 'waiting' });
    const withdrawn = await first.sendMessage({ ...base, message: 'withdrawn' });
    await first.cancelRun(withdrawn.runId);
    await first.dispose();
    expect((await store.get(waiting.runId))?.state).toBe('accepted');
    const second = createMemeLoopRuntime(context, { runStateStore: store });
    await waitForState(second, waiting.runId, 'completed');
    expect(calls).toEqual(['busy', 'waiting']);
    await second.dispose();
  });

  it('recovers an accepted interrupt once and fences the whole waiting queue across runtimes', async () => {
    const calls: string[] = [];
    const cleanup = gate();
    const { context } = workflowContext(async function*(input) {
      calls.push(input.message);
      if (input.message === 'interrupt') await cleanup.promise;
      yield { type: 'thinking', data: 'ok' };
    });
    const store = new MemoryAgentRunStateStore();
    const now = Date.now();
    for (const [order, message] of ['old', 'later', 'interrupt'].entries()) {
      await store.createOrGet({
        ...base,
        runId: message,
        requestId: `request-${message}`,
        turnId: `turn-${message}`,
        state: 'accepted',
        acceptedAt: now,
        updatedAt: now,
        requestPeerId: 'peer-local',
        payloadDigest: 'digest',
        pendingSend: {
          order,
          message,
          ...(message === 'interrupt' ? { delivery: 'interrupt', targetRunId: 'old' } as const : {}),
        },
      });
    }
    const first = createMemeLoopRuntime(context, { runStateStore: store });
    const second = createMemeLoopRuntime(context, { runStateStore: store });
    await waitForState(first, 'old', 'cancelled');
    await waitForState(second, 'interrupt', 'running');
    expect(calls).toEqual(['interrupt']);
    cleanup.release();
    await waitForState(first, 'later', 'completed');
    expect(calls).toEqual(['interrupt', 'later']);
    await first.dispose();
    await second.dispose();
  });
});
