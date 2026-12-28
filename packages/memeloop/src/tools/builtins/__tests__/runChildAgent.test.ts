import { describe, expect, it, vi } from 'vitest';

import { createTestStorage } from '../../../__tests__/testStorage.js';
import { BackgroundTaskService, MemoryBackgroundTaskStore } from '../../../agent-management/backgroundTasks.js';
import { AgentProfileRegistry } from '../../../agent/agentProfileRegistry.js';
import { createAgentWorkflowTools } from '../../../loopAPI/agent-agent-loop/workflowTools.js';
import { createToolPermissionCheck } from '../../../loopAPI/agent-tool-loop/toolUseGate.js';
import { LoopRegistryImpl } from '../../../loopAPI/registry.js';
import type { AgentOrchestrationClient } from '../../../orchestration/index.js';
import type { ToolInvocationContext } from '../../../types.js';
import { ToolSchemaRegistry, toolSchemaToJsonSchema } from '../../schemaRegistry.js';
import { canonicalizeToolResult } from '../../structuredToolResult.js';
import { agentDelegateToolSchema } from '../agentToolContracts.js';
import { registerBuiltinTools, RUN_CHILD_AGENT_ID, runChildAgentImpl } from '../index.js';
import { QuestionWaitBroker } from '../questionWaitRegistry.js';
import { runChildAgentConfigSchema, workflowChildSchema } from '../task.js';
import type { BuiltinToolContext } from '../types.js';

function fixture(overrides: Partial<BuiltinToolContext> = {}): BuiltinToolContext {
  return {
    storage: createTestStorage(),
    llmProvider: { name: 'mock', chat: vi.fn() },
    tools: { registerTool: vi.fn(), getTool: vi.fn(), listTools: () => [] },
    syncAdapters: [],
    network: { start: vi.fn(), stop: vi.fn() },
    localNodeId: 'test',
    activeToolConversationId: 'parent',
    loopRegistry: new LoopRegistryImpl(),
    agentProfiles: new AgentProfileRegistry(),
    ...overrides,
  };
}

const request = { profileId: 'memeloop:plan', prompt: 'plan something' };
const foreground = { ...request, background: false };
const handoff = { conversationId: 'parent', transferId: 'transfer', fromNodeId: 'test', toNodeId: 'other' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => {
    resolve = accept;
  });
  return { promise, resolve };
}

function remoteFixture(timeout?: number) {
  const store = new MemoryBackgroundTaskStore();
  const onError = vi.fn();
  const backgroundTasks = new BackgroundTaskService({ nodeId: 'test', store, onError });
  const reading = deferred<undefined>();
  const cancelling = deferred<AbortSignal>();
  const receipt = deferred<'confirmed' | 'running' | 'rejected' | 'mismatch' | 'offline'>();
  const context = fixture({
    backgroundTasks,
    remoteAgentStreamTimeoutMs: timeout,
    async sendRpcToNode(_peer, method, args, options) {
      const { conversationId, requestId, turnId } = args as Record<string, string>;
      if (method === 'memeloop.agent.create') return { conversationId };
      if (method === 'memeloop.agent.send') {
        remoteId = conversationId;
        return { ok: true, conversationId, requestId, turnId, runId: 'remote-run', state: 'accepted' };
      }
      if (method === 'memeloop.chat.pullAgentRunLog') {
        reading.resolve(undefined);
        return new Promise<never>(() => {});
      }
      if (method !== 'memeloop.agent.cancel') throw new Error(`unexpected method ${method}`);
      cancelling.resolve(options!.signal!);
      const result = await receipt.promise;
      if (result === 'offline') throw new Error('peer unavailable');
      return {
        ok: result !== 'rejected',
        status: {
          conversationId: result === 'mismatch' ? 'other' : remoteId,
          runId: 'remote-run',
          definitionId: request.profileId,
          turnId: 'turn',
          requestPeerId: 'peer',
          requestId: 'request',
          payloadDigest: 'digest',
          state: result === 'running' ? 'running' : 'cancelled',
          acceptedAt: 1,
          updatedAt: 2,
        },
      };
    },
  });
  let remoteId: string;
  return { context, backgroundTasks, store, reading, cancelling, receipt, onError };
}

describe('background stop receipts', () => {
  it.each(['rpc', 'workload'] as const)('keeps a dispatched %s with a lost start receipt out of a handoff', async transport => {
    const store = new MemoryBackgroundTaskStore();
    const backgroundTasks = new BackgroundTaskService({ nodeId: 'test', store });
    const started = deferred<undefined>();
    const dispatch = () => {
      started.resolve(undefined);
      return new Promise<never>(() => {});
    };
    const context = fixture({
      backgroundTasks,
      orchestration: transport === 'workload'
        ? {
          getCapabilities: async () => ({ operations: ['apply', 'get', 'delete'], resourceKinds: ['AgentWorkload', 'AgentRun'] }),
          apply: dispatch,
          get: vi.fn(),
          delete: vi.fn(),
        } as unknown as AgentOrchestrationClient
        : undefined,
      async sendRpcToNode(_peer, method, args) {
        if (method === 'memeloop.agent.create') return { conversationId: (args as { conversationId: string }).conversationId };
        return dispatch();
      },
    });
    await runChildAgentImpl({ ...request, nodeId: 'peer' }, context);
    await started.promise;
    await expect(backgroundTasks.prepare(handoff)).rejects.toMatchObject({ code: 'background_stop_unconfirmed' });
    expect((await store.load('parent'))?.tasks[0].state).toBe('stopping');
    expect((await backgroundTasks.transferState('parent'))?.phase).toBe('freezing');
  });

  it('requires the local child iterator to actually release the run on explicit cancellation', async () => {
    const backgroundTasks = new BackgroundTaskService({ nodeId: 'test', store: new MemoryBackgroundTaskStore() });
    const started = deferred<undefined>();
    const closing = deferred<undefined>();
    const release = deferred<undefined>();
    const context = fixture({
      backgroundTasks,
      runChildAgent: () => ({
        [Symbol.asyncIterator]: () => ({
          next: () => {
            started.resolve(undefined);
            return new Promise<never>(() => {});
          },
          async return() {
            closing.resolve(undefined);
            await release.promise;
            return { done: true, value: undefined };
          },
        }),
      }),
    });
    await runChildAgentImpl(request, context);
    await started.promise;
    const { taskId } = (await backgroundTasks.list('parent')).items[0];
    const cancel = backgroundTasks.cancel('parent', taskId);
    await closing.promise;
    expect((await backgroundTasks.get('parent', taskId)).state).toBe('stopping');
    release.resolve(undefined);
    await expect(cancel).resolves.toMatchObject({ state: 'cancelled' });
  });

  it('does not treat a hung remote log or a timed-out cancellation request as a confirmed stop', async () => {
    vi.useFakeTimers();
    try {
      const { context, backgroundTasks, reading, cancelling, onError } = remoteFixture(100);
      await runChildAgentImpl({ ...request, nodeId: 'peer' }, context);
      await reading.promise;
      await vi.advanceTimersByTimeAsync(100);
      const confirmation = await cancelling.promise;
      expect(confirmation.aborted).toBe(false);
      expect((await backgroundTasks.list('parent')).items[0].state).toBe('active');
      await vi.advanceTimersByTimeAsync(10_001);
      expect(confirmation.aborted).toBe(true);
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'background_stop_unconfirmed' }));
      expect((await backgroundTasks.list('parent')).items[0]).toMatchObject({ state: 'stopping', issue: 'background_stop_unconfirmed' });
      await expect(backgroundTasks.prepare(handoff)).rejects.toThrow('background_stop_unconfirmed');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['Cancelled', 'Running', 'Failed', 'wrong-binding', 'delete-denied', 'UNKNOWN_EFFECT'] as const)(
    'checks the actual orchestrated run after workload cancellation: %s',
    async outcome => {
      vi.useFakeTimers();
      try {
        const store = new MemoryBackgroundTaskStore();
        const backgroundTasks = new BackgroundTaskService({ nodeId: 'test', store });
        const reading = deferred<undefined>();
        const deleting = deferred<undefined>();
        const deletion = deferred<boolean>();
        let name = '';
        const remove = vi.fn(async () => {
          deleting.resolve(undefined);
          return { accepted: await deletion.promise };
        });
        const orchestration = {
          getCapabilities: async () => ({ operations: ['apply', 'get', 'delete'], resourceKinds: ['AgentWorkload', 'AgentRun'] }),
          apply: async (manifest: { metadata: { name: string } }) => {
            name = manifest.metadata.name;
            return { ...manifest, metadata: { name, uid: 'workload' } };
          },
          delete: remove,
          get: vi.fn(async () => {
            reading.resolve(undefined);
            if (!remove.mock.calls.length) return new Promise<never>(() => {});
            return {
              apiVersion: 'run.memeloop.io/v1alpha1',
              kind: 'AgentRun',
              metadata: { name: `${name}-run`, uid: 'run', resourceVersion: '3' },
              spec: { workloadRef: { name, uid: outcome === 'wrong-binding' ? 'stale' : 'workload' } },
              status: outcome === 'UNKNOWN_EFFECT'
                ? { phase: 'Failed', summary: 'UNKNOWN_EFFECT: outcome lost' }
                : { phase: outcome === 'Running' || outcome === 'Failed' ? outcome : 'Cancelled' },
            };
          }),
        } as unknown as AgentOrchestrationClient;
        await runChildAgentImpl(request, fixture({ backgroundTasks, orchestration }));
        await reading.promise;
        const transfer = backgroundTasks.prepare(handoff);
        await deleting.promise;
        expect(remove).toHaveBeenCalledWith(
          expect.objectContaining({ name, kind: 'AgentWorkload' }),
          expect.objectContaining({ preconditions: { uid: 'workload' }, signal: expect.any(AbortSignal) }),
        );
        expect((await backgroundTasks.transferState('parent'))?.phase).toBe('freezing');
        deletion.resolve(outcome !== 'delete-denied');
        if (outcome === 'Cancelled') {
          await transfer;
          expect((await backgroundTasks.transferState('parent'))?.phase).toBe('prepared');
        } else {
          const failure = expect(transfer).rejects.toMatchObject({ code: 'background_stop_unconfirmed' });
          await vi.advanceTimersByTimeAsync(10_001);
          await failure;
          expect((await backgroundTasks.transferState('parent'))?.phase).toBe('freezing');
          expect((await store.load('parent'))?.tasks[0]).toMatchObject({ state: 'stopping', issue: 'background_stop_unconfirmed' });
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(['confirmed', 'running', 'rejected', 'mismatch', 'offline'] as const)('gates handoff on the remote receipt: %s', async outcome => {
    const { context, backgroundTasks, store, reading, cancelling, receipt } = remoteFixture();
    const result = await runChildAgentImpl({ ...request, nodeId: 'peer' }, context);
    expect(result).toMatchObject({ result: { taskId: expect.any(String) } });
    await reading.promise;
    const transfer = backgroundTasks.prepare(handoff);
    const confirmation = await cancelling.promise;
    expect(confirmation.aborted).toBe(false);
    expect((await backgroundTasks.transferState('parent'))?.phase).toBe('freezing');
    receipt.resolve(outcome);
    if (outcome === 'confirmed') {
      await transfer;
      expect((await backgroundTasks.transferState('parent'))?.phase).toBe('prepared');
    } else {
      await expect(transfer).rejects.toMatchObject({ code: 'background_stop_unconfirmed' });
      expect((await backgroundTasks.transferState('parent'))?.phase).toBe('freezing');
      expect((await store.load('parent'))?.tasks[0]).toMatchObject({ state: 'stopping', issue: 'background_stop_unconfirmed' });
    }
  });
});

describe('runChildAgent', () => {
  it('does not shadow durable prompt-hook ownership with direct script execution', () => {
    const context = fixture({ runChildAgent: vi.fn(), notifyAskQuestion: vi.fn(), questionWaits: new QuestionWaitBroker() });
    context.tools.hasTool = name => name === 'agent-delegate' || name === 'ask-question';
    registerBuiltinTools(context.tools, context);
    const names = vi.mocked(context.tools.registerTool).mock.calls.map(([name]) => name);
    expect(names).not.toContain('agent-delegate');
    expect(names).not.toContain('ask-question');
  });

  it.each([false, true])('registers one portable agent-delegate schema for this host (RPC=%s)', remote => {
    const toolSchemas = new ToolSchemaRegistry();
    const context = fixture({ toolSchemas, runChildAgent: vi.fn(), ...(remote && { sendRpcToNode: vi.fn() }) });
    registerBuiltinTools(context.tools, context);
    const calls = vi.mocked(context.tools.registerTool).mock.calls;
    expect(RUN_CHILD_AGENT_ID).toBe('agent-delegate');
    expect(calls.some(([name]) => name === 'runChildAgent')).toBe(false);
    const matching = calls.filter(([name]) => name === 'agent-delegate');
    expect(matching).toHaveLength(1);
    const schema = toolSchemas.getToolParameterSchema(RUN_CHILD_AGENT_ID);
    expect(schema).toBe(matching[0][2]);
    // Model projection normalizes detached JSON a second time; ~standard must not leak.
    const parameters = toolSchemaToJsonSchema(schema);
    expect(parameters).toMatchObject({ additionalProperties: false, required: ['prompt'] });
    const properties = toolSchemaToJsonSchema(agentDelegateToolSchema).properties as Record<string, unknown>;
    expect(parameters.properties).toEqual({ ...properties, ...(remote && { nodeId: expect.any(Object) }) });
    expect(toolSchemaToJsonSchema(runChildAgentConfigSchema).properties).toEqual(properties);
  });

  it.each([false, true])('describes remote workflow placement only after workload capability discovery (%s)', async supported => {
    const orchestration = {
      getCapabilities: vi.fn(async () => ({ operations: ['apply', 'get'], resourceKinds: supported ? ['AgentRun', 'AgentWorkload'] : ['AgentRun'] })),
      apply: vi.fn(),
      get: vi.fn(),
    } as unknown as AgentOrchestrationClient;
    const tools = createAgentWorkflowTools({
      input: { conversationId: 'parent', message: 'work' },
      context: { runtime: { orchestration }, runChildAgent: vi.fn() },
      emit: vi.fn(),
    });
    const description = await tools.describe('agent-delegate', new AbortController().signal);
    expect(Object.hasOwn(description!.parameters.properties as object, 'nodeId')).toBe(supported);
    expect(orchestration.apply).not.toHaveBeenCalled();
  });

  it('binds the requested remote profile and passes the same context to the RPC child', async () => {
    const rpc = vi.fn(async (peer: string, method: string, args: unknown) => {
      expect(peer).toBe('peer');
      const { conversationId, requestId, turnId } = args as Record<string, string>;
      if (method === 'memeloop.agent.create') return { conversationId: 'remote' };
      if (method === 'memeloop.agent.send') return { ok: true, conversationId, requestId, turnId, runId: 'remote-run', state: 'accepted' };
      if (method !== 'memeloop.chat.pullAgentRunLog') throw new Error(`Unexpected method ${method}`);
      return {
        messages: [{ messageId: 'answer', role: 'assistant', content: 'done' }],
        hasMoreAfter: false,
        runStatus: {
          conversationId, runId: 'remote-run', state: 'completed', definitionId: request.profileId, turnId: 'turn',
          requestPeerId: peer, requestId: 'request', payloadDigest: 'digest', acceptedAt: 1, updatedAt: 2,
        },
      };
    });
    const result = await runChildAgentImpl({ ...foreground, context: 'Notes', nodeId: 'peer' }, fixture({ sendRpcToNode: rpc }));
    expect(result).toMatchObject({ summary: 'done', conversationRef: { nodeId: 'peer', messageId: 'answer' } });
    expect(rpc.mock.calls[0][2]).toMatchObject({ definitionId: request.profileId });
    expect(rpc.mock.calls[1][2]).toMatchObject({ conversationId: 'remote', message: 'plan something\n\n<context>\nNotes\n</context>' });
  });

  it('inherits only the bound conversation profile and forwards context once without including it in the title', async () => {
    const context = fixture({
      async *runChildAgent({ profileId, prompt }) {
        yield { type: 'message', data: `${profileId}: ${prompt}` };
      },
    });
    const getMeta = vi.spyOn(context.storage, 'getConversationMeta');
    const args = { prompt: '  Review  ', context: 'Notes', background: false };
    expect(await runChildAgentImpl(args, context)).toMatchObject({ error: expect.stringContaining('profileId') });
    getMeta.mockResolvedValueOnce({ definitionId: 'reviewer' } as Awaited<ReturnType<typeof context.storage.getConversationMeta>>);
    expect(await runChildAgentImpl(args, context)).toMatchObject({
      summary: 'reviewer: Review\n\n<context>\nNotes\n</context>',
      conversationRef: { title: 'Review' },
    });
    expect(getMeta).toHaveBeenNthCalledWith(2, 'parent');
    expect(await runChildAgentImpl({ ...args, profileId: 'explicit' }, context)).toMatchObject({ summary: expect.stringMatching(/^explicit:/) });
  });

  it('keeps input fallback, checkpoint IDs and context scoped to the workflow', async () => {
    const runChildAgent = vi.fn(async function*() {
      yield { type: 'message' as const, data: 'done' };
    });
    const tools = createAgentWorkflowTools({
      input: { conversationId: 'parent', message: 'From input' },
      context: { runChildAgent },
      emit: vi.fn(),
    });
    const signal = new AbortController().signal;
    const description = await tools.describe('agent-delegate', signal);
    expect(description?.parameters).toMatchObject({
      required: ['profileId'],
      properties: { context: { type: 'string' }, conversationId: { type: 'string' }, runId: { type: 'string' } },
    });
    expect(description?.parameters).not.toHaveProperty('properties.nodeId');
    const args = { profileId: 'worker', conversationId: 'checkpoint', runId: 'stable', context: 'Extra' };
    expect(workflowChildSchema.safeParse(args).success).toBe(true);
    expect(agentDelegateToolSchema.safeParse({ ...args, prompt: 'Review' }).success).toBe(false);
    await tools.call('agent-delegate', args, signal);
    expect(runChildAgent).toHaveBeenCalledWith(expect.objectContaining({
      profileId: 'worker', conversationId: 'checkpoint', runId: 'stable', prompt: 'From input\n\n<context>\nExtra\n</context>',
    }));
  });

  it.each([{}, { ...foreground, prompt: ' ' }, { ...foreground, profileId: '' }, { ...foreground, conversationId: 'other' }, { ...foreground, runId: 'spoofed' }, {
    ...request,
    background: { yield: true },
  }, { ...request, background: null }])('rejects invalid model arguments: %j', async args => {
    const runChildAgent = vi.fn();
    expect(await runChildAgentImpl(args, fixture({ runChildAgent }))).toHaveProperty('error');
    expect(runChildAgent).not.toHaveBeenCalled();
  });

  it('requires a service and a bound parent before accepting any background request', async () => {
    const runChildAgent = vi.fn();
    const backgroundTasks = new BackgroundTaskService({ nodeId: 'test', store: new MemoryBackgroundTaskStore() });
    for (const context of [fixture({ runChildAgent }), fixture({ runChildAgent, backgroundTasks, activeToolConversationId: undefined })]) {
      for (const args of [request, { ...request, background: true }, { ...request, background: { resume: 'report' } }]) {
        expect(await runChildAgentImpl(args, context)).toMatchObject({ error: expect.stringContaining('backgroundTasks') });
      }
    }
    expect(runChildAgent).not.toHaveBeenCalled();
    expect((await backgroundTasks.list('parent')).items).toEqual([]);
  });

  it('binds the nested call identity, deduplicates retries and detaches three accepted children from the parent signal', async () => {
    const controller = new AbortController();
    const deliver = vi.fn();
    const backgroundTasks = new BackgroundTaskService({ nodeId: 'test', store: new MemoryBackgroundTaskStore(), deliver });
    let release!: () => void;
    const pending = new Promise<void>(resolve => {
      release = resolve;
    });
    const children: { signal?: AbortSignal; conversationId: string; runId?: string }[] = [];
    const context = fixture({
      backgroundTasks,
      async *runChildAgent(input) {
        children.push(input);
        yield { type: 'message', data: 'working' };
        yield { type: 'tool', data: {} };
        await pending;
        yield { type: 'message', data: `done: ${input.prompt}` };
      },
    });
    registerBuiltinTools(context.tools, context);
    const registered = vi.mocked(context.tools.registerTool).mock.calls.find(([id]) => id === RUN_CHILD_AGENT_ID);
    const invoke = registered![1] as (args: Record<string, unknown>, invocation: ToolInvocationContext) => Promise<unknown>;
    async function start(index: number) {
      const value = await invoke({ ...request, prompt: `job ${index}`, ...(index === 1 && { background: true }) }, {
        conversationId: 'bound',
        runId: 'run',
        toolCallId: `script:child:${index}`,
        signal: controller.signal,
      });
      return canonicalizeToolResult(value).payload as { taskId: string; resourceRef: string };
    }
    const receipts = await Promise.all([0, 1, 2].map(start));
    expect(new Set(receipts.map(receipt => receipt.taskId)).size).toBe(3);
    expect(new Set(receipts.map(receipt => receipt.resourceRef)).size).toBe(3);
    expect(await start(1)).toMatchObject({ taskId: receipts[1].taskId, resourceRef: receipts[1].resourceRef });
    expect((await backgroundTasks.list('parent')).items).toEqual([]);
    await vi.waitFor(() => {
      expect(children).toHaveLength(3);
    });
    controller.abort();
    for (const child of children) {
      expect(child.signal).not.toBe(controller.signal);
      expect(child.signal?.aborted).toBe(false);
    }
    release();
    await vi.waitFor(async () => {
      const { items } = await backgroundTasks.list('bound');
      expect(items).toHaveLength(3);
      expect(items.every(task => task.state === 'finished')).toBe(true);
    });
    for (const [index, receipt] of receipts.entries()) {
      const task = await backgroundTasks.get('bound', receipt.taskId);
      expect(task.childConversationId).toBe(receipt.resourceRef);
      expect(task.taskId).not.toBe(task.childConversationId);
      expect(task.resourceId).toBe(children.find(item => item.conversationId === task.childConversationId)?.runId);
      expect(task.result).toMatchObject({ ok: true, summary: `done: job ${index}`, detailRef: task.resourceId });
    }
    expect(deliver).not.toHaveBeenCalled();
  });

  it('keeps role restrictions separate from host permissions during local execution', async () => {
    const context = fixture({
      agentToolLoop: { toolPermissions: { perAgent: { [request.profileId]: { rules: [{ pattern: 'file-read', action: 'ask' }] } } } },
      async *runChildAgent({ profileId }) {
        const check = createToolPermissionCheck(context, profileId);
        yield { type: 'message', data: [check('file-read'), check('file-write'), check('file-search')].join(',') };
      },
    });
    const original = structuredClone(context.agentToolLoop);
    expect(await runChildAgentImpl(foreground, context)).toMatchObject({ summary: 'ask,deny,allow' });
    expect(context.agentToolLoop).toStrictEqual(original);
  });

  it('applies the role policy and required remote node together on one workload', async () => {
    const apply = vi.fn(async (manifest: Parameters<AgentOrchestrationClient['apply']>[0]) => manifest);
    const get = vi.fn(async () => ({
      apiVersion: 'run.memeloop.io/v1alpha1',
      kind: 'AgentRun',
      metadata: { uid: 'run-a', resourceVersion: '3' },
      status: { phase: 'Completed', summary: 'done' },
    }));
    const orchestration = {
      getCapabilities: async () => ({ operations: ['apply', 'get'], resourceKinds: ['AgentWorkload', 'AgentRun'] }),
      apply,
      get,
    } as unknown as AgentOrchestrationClient;
    expect(await runChildAgentImpl({ ...foreground, context: 'Notes', nodeId: 'peer' }, fixture({ orchestration }))).toMatchObject({ summary: 'done' });
    expect(apply).toHaveBeenCalledOnce();
    expect(apply.mock.calls[0][0]).toMatchObject({
      kind: 'AgentWorkload',
      spec: {
        placement: { requiredNode: 'peer' },
        promptReference: 'plan something\n\n<context>\nNotes\n</context>',
        profileId: request.profileId,
        completionPolicy: 'complete',
        toolPolicy: { defaultAction: 'deny', rules: expect.arrayContaining([{ pattern: 'file-read', action: 'allow' }]) },
      },
    });
  });

  it('keeps long final answers out of the serialized tool payload', async () => {
    const context = fixture({
      async *runChildAgent() {
        yield { type: 'message', data: 'x'.repeat(100_000) };
      },
    });
    const result = canonicalizeToolResult(await runChildAgentImpl(foreground, context));
    expect(result.summary).toHaveLength(2000);
    expect(result.summary.endsWith('...')).toBe(true);
    expect(result.detailRef).toMatchObject({ type: 'agent-run', runId: expect.any(String), conversationId: expect.any(String) });
  });
});
