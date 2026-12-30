import { describe, expect, it, vi } from 'vitest';

import { createTestStorage } from '../../../__tests__/testStorage.js';
import { BackgroundTaskService, MemoryBackgroundTaskStore } from '../../../agent-management/backgroundTasks.js';
import { AgentProfileRegistry } from '../../../agent/agentProfileRegistry.js';
import { ToolApprovalBroker } from '../../../tools/approval.js';
import { runWorkflow } from '../../agent-tool-loop/directRunner.js';
import { HookRegistry } from '../../hooks/registry.js';
import type { AgentLoopRuntime, AgentLoopStep } from '../../types.js';
import { type AgentAgentScriptContext, createAgentAgentLoopDefinition, createAgentWorkflowTools } from '../index.js';

const input = { conversationId: 'parent', runId: 'run', message: 'original task' };
const profile = { id: 'orchestrator', name: 'Parent', description: 'Parent' };

function fixture() {
  const runChildAgent = vi.fn(async function*(child: Parameters<AgentLoopRuntime['runChildAgent']>[0]) {
    yield { type: 'message' as const, data: { type: 'text-delta', text: child.prompt } };
    yield { type: 'message' as const, data: { content: ' complete' } };
  });
  const runtime = { runChildAgent, allocateChildRunId: () => 'child-run', signal: { cancelled: false } };
  const storage = createTestStorage();
  const hooks = new HookRegistry();
  const tools = { registerTool: vi.fn(), getTool: () => undefined, listTools: () => [] };
  const context = { runtime, profile, storage, hooks, tools };
  const emit = vi.fn<(step: AgentLoopStep) => void>();
  return { context, runChildAgent, emit };
}

describe('agent workflow tools', () => {
  it('keeps embedded workflows synchronous only when background is omitted or false', async () => {
    const { context, runChildAgent, emit } = fixture();
    const host = createAgentWorkflowTools({ input, context, emit });
    for (const background of [true, { resume: 'review' }]) {
      await expect(host.call('agent-delegate', { profileId: 'worker', background })).rejects.toThrow('backgroundTasks');
    }
    expect(runChildAgent).not.toHaveBeenCalled();
    await expect(host.call('agent-delegate', { profileId: 'worker' })).resolves.toMatchObject({ text: 'original task complete' });
    await expect(host.call('agent-delegate', { profileId: 'worker', background: false })).resolves.toMatchObject({ summary: 'original task complete' });
  });

  it.each([
    { invocationId: 'launch', activeToolCallId: 'outer', prefix: 'launch' },
    { invocationId: undefined, activeToolCallId: 'outer', prefix: 'outer' },
    { invocationId: undefined, activeToolCallId: undefined, prefix: 'workflow' },
  ])('keeps sibling IDs distinct and stable across reordered approvals and replay ($prefix)', async ({ invocationId, activeToolCallId, prefix }) => {
    const { context, runChildAgent, emit } = fixture();
    const backgroundTasks = new BackgroundTaskService({ nodeId: 'test', store: new MemoryBackgroundTaskStore() });
    const start = vi.spyOn(backgroundTasks, 'start');
    let release!: () => void;
    const pending = new Promise<void>(resolve => {
      release = resolve;
    });
    let holdFirst = true;
    context.hooks.registerOwnedHook('PreToolUse', async () => {
      if (holdFirst) {
        holdFirst = false;
        await pending;
      }
      return { allowed: true };
    }, 'hold-first');
    const createHost = () => createAgentWorkflowTools({ input, emit, context: { ...context, backgroundTasks, invocationId, activeToolCallId } });
    const host = createHost();
    const first = host.call('agent-delegate', { profileId: 'first' });
    const second = await host.call('agent-delegate', { profileId: 'second' }) as { taskId: string };
    release();
    const original = await first as { taskId: string };
    expect(original.taskId).not.toBe(second.taskId);
    expect(start.mock.calls.map(([request]) => request.toolCallId)).toEqual([`${prefix}:child:1`, `${prefix}:child:0`]);

    const replay = createHost();
    await expect(replay.call('agent-delegate', { profileId: 'first' })).resolves.toMatchObject({ taskId: original.taskId });
    await expect(replay.call('agent-delegate', { profileId: 'second' })).resolves.toMatchObject({ taskId: second.taskId });
    expect(runChildAgent).toHaveBeenCalledTimes(2);
    await backgroundTasks.shutdown();
  });

  it('runs accepted work outside the parent cancellation scope and only delivers an explicit resume once', async () => {
    const { context, emit, runChildAgent } = fixture();
    const deliver = vi.fn(async () => true);
    const backgroundTasks = new BackgroundTaskService({ nodeId: 'test', store: new MemoryBackgroundTaskStore(), deliver });
    let release!: () => void;
    const pending = new Promise<void>(resolve => {
      release = resolve;
    });
    const host = createAgentWorkflowTools({
      input,
      emit,
      context: {
        ...context,
        backgroundTasks,
        runId: 'host-run',
        invocationId: 'workflow:launch',
        async *runChildAgent({ signal }) {
          yield { type: 'message', data: 'thinking' };
          yield { type: 'tool', data: {} };
          await pending;
          signal!.throwIfAborted();
          yield { type: 'message', data: 'final' };
        },
      },
    });
    const options = { profileId: 'worker', background: { resume: 'report', yield: true } };
    const receipt = await host.call('agent-delegate', options) as { taskId: string };
    expect(receipt).toMatchObject({ revision: 1, state: 'active', resourceRef: 'parent:child:worker:child-run' });
    expect(backgroundTasks.consumeYield('parent', 'host-run')).toBe(true);
    expect(deliver).not.toHaveBeenCalled();
    context.runtime.signal.cancelled = true;
    release();
    await vi.waitFor(() => {
      expect(deliver).toHaveBeenCalledOnce();
    });
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: 'parent',
      prompt: 'report',
      results: [expect.objectContaining({ taskId: receipt.taskId, result: expect.objectContaining({ ok: true, summary: 'final' }) })],
    }));
    expect(runChildAgent).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it.each([undefined, { kind: 'builtin' as const, id: 'builtin:agent-tool-loop/default' }])(
    'projects a detached Persona for both script hosts with workflow %j',
    async workflow => {
      const { context } = fixture();
      const saved = {
        ...profile,
        ...(workflow && { workflow }),
        contributions: { prompts: [{ id: 'first', text: 'Original' }] },
        toolPolicy: { disabledTools: ['shell'] },
        workflowInputs: { privateInput: 'host-only' },
      };
      const inspect = vi.fn(({ persona }: Pick<AgentAgentScriptContext, 'persona'>) => {
        expect(persona).toEqual({ ...profile, workflow: saved.workflow, contributions: { prompts: [{ id: 'first', text: 'Original' }] } });
        persona!.contributions!.prompts![0].text = 'Changed';
        return 'done';
      });
      const host = { ...context, profile: saved };
      for await (const _ of runWorkflow(inspect, input, host)) { /* drain */ }
      const runner = createAgentAgentLoopDefinition().createRunner({ ...host, script: inspect });
      for await (const _ of runner(input)) { /* drain */ }
      expect(inspect).toHaveBeenCalledTimes(2);
      expect(saved.contributions.prompts[0].text).toBe('Original');
    },
  );

  it('binds the same async operations to a direct single-agent workflow without registering model tools', async () => {
    const { context, runChildAgent } = fixture();
    const steps: AgentLoopStep[] = [];
    const workflow = runWorkflow(
      async function*({ tools }) {
        expect(await tools.tree()).toEqual([{ root: 'agent', count: 1 }]);
        const summaries = await tools.tree('agent');
        expect(summaries).toEqual([{ name: 'agent-delegate', description: expect.any(String) }]);
        expect((await tools.search('child')).items).toEqual(summaries);
        expect(await tools.describe('agent-delegate')).toMatchObject({ parameters: { required: ['profileId'] } });
        const result = await tools.call('agent-delegate', { profileId: 'reviewer', prompt: 'review', conversationId: 'review:1' });
        expect(result).toMatchObject({ conversationId: 'review:1', text: 'review complete' });
        yield { type: 'message', data: 'reviewed' };
      },
      input,
      context,
    );
    for await (const step of workflow) steps.push(step);
    expect(steps.at(-1)).toEqual({ type: 'message', data: 'reviewed' });
    expect(steps).toContainEqual({ type: 'thinking', data: { status: 'child-agent-completed', profileId: 'reviewer', conversationId: 'review:1' } });
    expect(runChildAgent).toHaveBeenCalledTimes(1);
    expect(context.tools.registerTool).not.toHaveBeenCalled();
  });

  it('offers no child operation in a direct workflow without a child runner', async () => {
    const { context } = fixture();
    const workflow = runWorkflow(
      async ({ tools }) => {
        expect(await tools.tree()).toEqual([]);
        expect(await tools.tree('agent')).toEqual([]);
        await expect(tools.describe('agent-delegate')).rejects.toThrow('Unknown script tool');
        await expect(tools.call('agent-delegate', { profileId: 'worker' })).rejects.toThrow('Unknown script tool');
        return 'done';
      },
      input,
      { ...context, runtime: undefined },
    );
    expect(await workflow[Symbol.asyncIterator]().next()).toEqual({ done: false, value: { type: 'message', data: 'done' } });
  });

  it('honors direct-runner cancellation markers and PreToolUse', async () => {
    const { context, runChildAgent } = fixture();
    const runCancellation = new Set<string>();
    context.hooks.registerOwnedHook('PreToolUse', async () => ({ allowed: false }), 'deny');
    const workflow = runWorkflow(
      async ({ tools, isCancelled }) => {
        await expect(tools.call('agent-delegate', { profileId: 'worker' })).rejects.toThrow('denied');
        runCancellation.add(input.runId);
        expect(isCancelled()).toBe(true);
        await expect(tools.call('agent-delegate', { profileId: 'worker' })).rejects.toThrow('cancelled');
        return 'done';
      },
      input,
      { ...context, runCancellation },
    );
    expect(await workflow[Symbol.asyncIterator]().next()).toEqual({ done: false, value: { type: 'message', data: 'done' } });
    expect(runChildAgent).not.toHaveBeenCalled();
  });

  it('streams an approval request from a direct generator before its tool call resolves', async () => {
    const { context, runChildAgent } = fixture();
    const toolApprovals = new ToolApprovalBroker({ runtimeId: 'host' });
    const decision = new Promise<() => void>(resolve => {
      toolApprovals.onApprovalRequest(request => {
        resolve(() => {
          toolApprovals.resolveApproval({ ...request, decision: 'allow' });
        });
      });
    });
    const workflow = runWorkflow(
      async function*({ tools }) {
        await tools.call('agent-delegate', { profileId: 'worker' });
        yield { type: 'message', data: 'finished' };
      },
      input,
      { ...context, runtimeId: 'host', toolApprovals, agentToolLoop: { toolPermissions: { default: 'ask' } } },
    );
    const iterator = workflow[Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({
      done: false,
      value: { type: 'permission_request', data: { tool: 'agent-delegate', args: { profileId: 'worker' } } },
    });
    expect(runChildAgent).not.toHaveBeenCalled();
    const approve = await decision;
    approve();
    const subsequent: AgentLoopStep[] = [];
    for await (const step of { [Symbol.asyncIterator]: () => iterator }) subsequent.push(step);
    expect(subsequent.at(-1)).toEqual({ type: 'message', data: 'finished' });
    expect(runChildAgent).toHaveBeenCalledTimes(1);
  });

  it('discovers only available operations and streams full child results through the MJS API', async () => {
    const { context, runChildAgent } = fixture();
    const runner = createAgentAgentLoopDefinition().createRunner({
      ...context,
      script: async ({ tools }: AgentAgentScriptContext) => {
        expect(await tools.tree()).toEqual([{ root: 'agent', count: 1 }]);
        const summaries = await tools.tree('agent');
        expect(summaries).toEqual([{ name: 'agent-delegate', description: expect.any(String) }]);
        expect((await tools.search('CHILD PROFILE')).items).toEqual(summaries);
        expect((await tools.search('parallel')).items).toEqual([]);
        expect(await tools.describe('agent-delegate')).toMatchObject({
          name: 'agent-delegate',
          parameters: { type: 'object', required: ['profileId'], additionalProperties: false },
        });
        await expect(tools.call('agent-delegate', { profileId: 'worker', signal: {} })).rejects.toThrow();
        await expect(tools.call('unknownOperation')).rejects.toThrow('Unknown script tool');
        const result = await tools.call('agent-delegate', { profileId: 'worker' });
        expect(result).toEqual({
          profileId: 'worker',
          conversationId: 'parent:child:worker:child-run',
          summary: 'original task complete',
          conversationRef: { type: 'agent-run', conversationId: 'parent:child:worker:child-run', runId: 'child-run', title: 'original task' },
          text: 'original task complete',
          steps: [
            { type: 'message', data: { type: 'text-delta', text: 'original task' } },
            { type: 'message', data: { content: ' complete' } },
          ],
        });
      },
    });
    const steps: AgentLoopStep[] = [];
    for await (const step of runner(input)) steps.push(step);
    expect(steps.map(step => (step.data as { status: string }).status)).toEqual([
      'agent-agent-loop-loop-started',
      'child-agent-started',
      'child-agent-step',
      'child-agent-step',
      'child-agent-completed',
      'completed',
    ]);
    expect(runChildAgent).toHaveBeenCalledTimes(1);
    expect(runChildAgent).toHaveBeenCalledWith({
      profileId: 'worker',
      conversationId: 'parent:child:worker:child-run',
      runId: 'child-run',
      prompt: input.message,
      signal: expect.any(AbortSignal),
    });
  });

  it('links parent cancellation to an in-flight child and stops before the next operation', async () => {
    const { context, emit } = fixture();
    const controller = new AbortController();
    const runChildAgent = vi.fn(async function*(child: Parameters<AgentLoopRuntime['runChildAgent']>[0]) {
      expect(child.signal?.aborted).toBe(false);
      controller.abort(new Error('parent cancelled'));
      expect(child.signal?.aborted).toBe(true);
      yield { type: 'message' as const, data: 'discard' };
    });
    const host = createAgentWorkflowTools({
      input: { ...input, signal: controller.signal },
      context: { ...context, runtime: { runChildAgent } },
      emit,
    });
    const caller = new AbortController();
    await expect(host.call('agent-delegate', { profileId: 'worker' }, caller.signal)).rejects.toThrow('parent cancelled');
    await expect(host.call('agent-delegate', { profileId: 'next' }, caller.signal)).rejects.toThrow('parent cancelled');
    expect(runChildAgent).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls.map(([step]) => (step.data as { status: string }).status)).toEqual(['child-agent-started', 'child-agent-failed']);
  });

  it('does not let a host grant override a delegated role denying further delegation', async () => {
    const { context, runChildAgent, emit } = fixture();
    const host = createAgentWorkflowTools({
      input,
      emit,
      context: {
        ...context,
        profile: { ...profile, id: 'memeloop:plan' },
        agentProfiles: new AgentProfileRegistry(),
        agentToolLoop: { toolPermissions: { rules: [{ pattern: 'agent-delegate', action: 'allow' }] } },
      },
    });
    expect(host.list()).toEqual([]);
    expect(host.get('agent-delegate')).toBeUndefined();
    await expect(host.call('agent-delegate', { profileId: 'memeloop:build' })).rejects.toThrow('Unknown script tool');
    expect(runChildAgent).not.toHaveBeenCalled();
  });

  it('rechecks disabled IDs and scoped permissions before starting a child', async () => {
    const { context, runChildAgent, emit } = fixture();
    const disabledTools: string[] = [];
    const scoped = { ...context, profile: { ...profile, toolPolicy: { disabledTools } } };
    const host = createAgentWorkflowTools({ input, context: scoped, emit });
    expect(host.list()).toHaveLength(1);
    disabledTools.push('agent-delegate');
    expect(host.list()).toEqual([]);
    expect(host.get('agent-delegate')).toBeUndefined();
    await expect(host.call('agent-delegate', { profileId: 'worker' }, new AbortController().signal)).rejects.toThrow('Unknown script tool');
    const runner = createAgentAgentLoopDefinition().createRunner({
      ...context,
      agentToolLoop: { toolPermissions: { perAgent: { orchestrator: { default: 'deny' } } } },
      script: async (ctx: AgentAgentScriptContext) => {
        expect(await ctx.tools.tree()).toEqual([]);
        expect(await ctx.tools.tree('agent')).toEqual([]);
        await expect(ctx.tools.describe('agent-delegate')).rejects.toThrow('Unknown script tool');
        await expect(ctx.tools.call('agent-delegate', { profileId: 'worker' })).rejects.toThrow('Unknown script tool');
      },
    });
    for await (const _step of runner(input)) { /* drain */ }
    expect(runChildAgent).not.toHaveBeenCalled();
  });

  it('gates the actual rewritten arguments and does not persist an orphan tool result on denial', async () => {
    const { context, runChildAgent, emit } = fixture();
    const append = vi.spyOn(context.storage, 'appendLocalEvent');
    const toolApprovals = new ToolApprovalBroker({ runtimeId: 'host' });
    const approval = vi.fn();
    toolApprovals.onApprovalRequest(request => {
      approval(request);
      toolApprovals.resolveApproval({ ...request, decision: 'deny' });
    });
    context.hooks.registerOwnedHook('PreToolUse', async () => ({ allowed: true, modified: { parameters: { profileId: 'edited' } } }), 'edit');
    const host = createAgentWorkflowTools({
      input,
      emit,
      context: { ...context, runtimeId: 'host', toolApprovals, agentToolLoop: { toolPermissions: { default: 'ask' } } },
    });
    await expect(host.call('agent-delegate', { profileId: 'original' })).rejects.toThrow('denied');
    expect(emit).toHaveBeenCalledWith({ type: 'permission_request', data: { tool: 'agent-delegate', args: { profileId: 'edited' } } });
    expect(approval).toHaveBeenCalledWith(expect.objectContaining({
      runId: 'run',
      conversationId: 'parent',
      toolName: 'agent-delegate',
      parameters: { profileId: 'edited' },
    }));
    expect(runChildAgent).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });
});
