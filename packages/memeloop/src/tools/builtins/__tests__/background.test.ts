import { describe, expect, it, vi } from 'vitest';
import { createTestStorage } from '../../../__tests__/testStorage.js';
import { BackgroundTaskService, MemoryBackgroundTaskStore } from '../../../agent-management/backgroundTasks.js';
import { LoopRegistryImpl } from '../../../loopAPI/registry.js';
import type { ToolInvocationContext } from '../../../types.js';
import { toolSchemaToJsonSchema } from '../../schemaRegistry.js';
import { type BuiltinToolContext, registerBuiltinTools } from '../index.js';

const names = ['background-task-list', 'background-task-get', 'background-task-update', 'background-task-cancel', 'background-task-on-finish'];
const invocation = { conversationId: 'parent', runId: 'run', toolCallId: 'join', signal: new AbortController().signal };
const job = { conversationId: 'parent', kind: 'agent', label: 'Review' } as const;

function setup(enabled = true) {
  const deliver = vi.fn().mockResolvedValue(true);
  const service = new BackgroundTaskService({ store: new MemoryBackgroundTaskStore(), nodeId: 'local', deliver });
  const context: BuiltinToolContext = {
    storage: createTestStorage(),
    tools: { registerTool: vi.fn(), getTool: vi.fn(), listTools: () => [], setToolScriptAccess: vi.fn() },
    llmProvider: { name: 'mock', chat: vi.fn() },
    network: { start: vi.fn(), stop: vi.fn() },
    syncAdapters: [],
    loopRegistry: new LoopRegistryImpl(),
    backgroundTasks: enabled ? service : undefined,
  };
  registerBuiltinTools(context.tools, context);
  const registered = vi.mocked(context.tools.registerTool).mock.calls;
  function call(name: string, input: Record<string, unknown>, caller: ToolInvocationContext = invocation) {
    const invoke = registered.find(([id]) => id === name)![1] as (args: unknown, scope: ToolInvocationContext) => Promise<{ result: unknown }>;
    return invoke(input, caller).then(value => value.result);
  }
  return { service, deliver, call, registered, tools: context.tools };
}

describe('Core background tools', () => {
  it.each([true, false])('registers the five script calls only with a background service (%s)', enabled => {
    const { registered, tools } = setup(enabled);
    const ids = registered.map(([id]) => id);
    expect(ids.filter(id => id.startsWith('background-task-'))).toEqual(enabled ? names : []);
    for (const old of ['schedule-task', 'listBackgroundTasks', 'getBackgroundTask', 'updateBackgroundTask', 'cancelBackgroundTask']) {
      expect(ids).not.toContain(old);
    }
    if (!enabled) return;
    for (const name of names) {
      expect(tools.setToolScriptAccess).toHaveBeenCalledWith(name, true);
      const schema = registered.find(([id]) => id === name)![2];
      expect(toolSchemaToJsonSchema(schema)).toEqual(schema);
    }
    expect(registered.find(([id]) => id === 'background-task-on-finish')![2]).toMatchObject({
      type: 'object',
      required: ['afterTasks', 'resume'],
      additionalProperties: false,
      properties: { afterTasks: { minItems: 1, maxItems: 128 }, yield: { type: 'boolean' } },
    });
  });

  it('waits for the selected jobs only, includes failures and cancellations, and yields once for the bound run', async () => {
    const { service, deliver, call } = setup();
    const failed = await service.start(job, async () => ({ ok: false, summary: 'failed' }));
    let finishOther!: () => void;
    const other = await service.start(job, async () => {
      await new Promise<void>(resolve => {
        finishOther = resolve;
      });
      return { ok: true, summary: 'not selected' };
    });
    const pending = await service.start(job, async ({ signal }) => {
      await new Promise<void>(resolve => {
        signal.addEventListener('abort', () => {
          resolve();
        }, { once: true });
      });
      return { ok: true, summary: 'stopped' };
    });
    await vi.waitFor(async () => {
      expect((await service.get('parent', failed.taskId)).state).toBe('finished');
    });
    const input = { afterTasks: [pending.taskId, failed.taskId, pending.taskId], resume: 'Compare', yield: true };
    const schedule = vi.spyOn(service, 'schedule');
    const join = await call('background-task-on-finish', input);
    expect(schedule).toHaveBeenCalledWith(expect.objectContaining(invocation));
    expect(join).toMatchObject({ kind: 'join', state: 'active', revision: 1 });
    expect(await call('background-task-on-finish', input)).toEqual(join);
    expect(service.consumeYield('parent', 'other-run')).toBe(false);
    expect(service.consumeYield('parent', 'run')).toBe(true);
    expect(service.consumeYield('parent', 'run')).toBe(false);
    expect(deliver).not.toHaveBeenCalled();
    await call('background-task-cancel', { taskId: pending.taskId, revision: pending.revision });
    await vi.waitFor(() => {
      expect(deliver).toHaveBeenCalledOnce();
    });
    expect(deliver.mock.calls[0][0]).toMatchObject({
      conversationId: 'parent',
      prompt: 'Compare',
      results: [
        { taskId: pending.taskId, result: { ok: false, summary: 'Cancelled' } },
        { taskId: failed.taskId, result: { ok: false, summary: 'failed' } },
      ],
    });
    await service.drain('parent');
    expect(deliver).toHaveBeenCalledOnce();
    expect(await call('background-task-get', { taskId: other.taskId })).toMatchObject({ kind: 'agent', state: 'active' });
    finishOther();
    await service.shutdown();
  });

  it('edits and cancels only the join, checking revision and leaving its member running', async () => {
    const { service, deliver, call } = setup();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => {
      finish = resolve;
    });
    const member = await service.start(job, async () => {
      await pending;
      return { ok: true, summary: 'done' };
    });
    await call('background-task-on-finish', { afterTasks: [member.taskId], resume: 'Check' });
    expect(service.consumeYield('parent', 'run')).toBe(false);
    const { taskId, revision } = (await service.list('parent')).items[0];
    expect(await call('background-task-list', { limit: 1 })).toMatchObject({ items: [{ taskId, kind: 'join' }], nextCursor: taskId });
    expect(await call('background-task-list', { cursor: taskId })).toMatchObject({ items: [{ taskId: member.taskId }] });
    const update = { taskId, revision, label: 'New label', resume: 'Updated' };
    expect(await call('background-task-update', update)).toMatchObject({ label: 'New label', revision: revision + 1 });
    await expect(call('background-task-cancel', { taskId, revision })).rejects.toThrow('revision_conflict');
    expect(await call('background-task-cancel', { taskId, revision: revision + 1 })).toMatchObject({ state: 'cancelled' });
    expect((await service.get('parent', member.taskId)).state).toBe('active');
    finish();
    await vi.waitFor(async () => {
      expect((await service.get('parent', member.taskId)).state).toBe('finished');
    });
    await service.drain('parent');
    expect(deliver).not.toHaveBeenCalled();
  });

  it('does not register or yield on invalid inputs, foreign members or aborted calls', async () => {
    const { service, call } = setup();
    const foreign = await service.start({ ...job, conversationId: 'other' }, async () => ({ ok: true, summary: 'other' }));
    const input = { afterTasks: [foreign.taskId], resume: 'Check', yield: true };
    const schedule = vi.spyOn(service, 'schedule');
    for (
      const invalid of [
        { afterTasks: [] },
        { afterTasks: [' '] },
        { afterTasks: Array(129).fill('id') },
        { resume: ' ' },
        { resume: undefined },
        { conversationId: 'other' },
        { kind: 'at', wakeAtISO: '2030-01-01T00:00:00Z' },
        { timezone: 'UTC' },
        { yield: 1 },
      ]
    ) {
      await expect(call('background-task-on-finish', { ...input, ...invalid })).rejects.toThrow();
    }
    await expect(call('background-task-on-finish', input, { ...invocation, signal: AbortSignal.abort() })).rejects.toThrow();
    expect(schedule).not.toHaveBeenCalled();
    await expect(call('background-task-on-finish', input)).rejects.toThrow('not_found');
    await expect(call('background-task-cancel', { taskId: foreign.taskId })).rejects.toThrow();
    expect(service.consumeYield('parent', 'run')).toBe(false);
    expect(await service.list('parent')).toEqual({ items: [] });
  });
});
