import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createTestStorage } from '../../../__tests__/testStorage.js';
import type { ToolPolicy } from '../../../promptUtilities/types.js';
import type { WorkflowContext } from '../../../types.js';
import { ToolApprovalBroker } from '../../approval.js';
import { resolveRegistryScriptTools } from '../deviceAccess.js';

async function setup(options?: ToolPolicy['options']) {
  const storage = createTestStorage();
  await storage.appendLocalEvent({
    kind: 'metadataPatch',
    conversationId: 'chat',
    eventId: 'created',
    originNodeId: 'receiver',
    timestamp: 1,
    patch: { definitionId: 'assistant' },
  });
  const execute = vi.fn(async () => 'saved');
  const broker = new ToolApprovalBroker({ runtimeId: 'receiver' });
  const controller = new AbortController();
  const policy: ToolPolicy = { options };
  const context: WorkflowContext = {
    storage,
    runtimeId: broker.runtimeId,
    toolApprovals: broker,
    llmProvider: { name: 'unused', chat: vi.fn() },
    resolveAgentDefinition: async () => ({ id: 'assistant', name: 'Agent', description: '', version: '1', toolPolicy: policy }),
    tools: {
      listTools: () => ['tiddler-put'],
      getTool: () => execute,
      getToolParameterSchema: () => ({ type: 'object' }),
      getToolCallNames: id => id === 'wiki' ? ['tiddler-read', 'tiddler-put'] : [],
      canCallFromScript: () => true,
      registerTool: vi.fn(),
    },
  };
  const { signal } = controller;
  const tools = await resolveRegistryScriptTools({
    context,
    conversationId: 'chat',
    invocation: { conversationId: 'chat', toolCallId: 'rpc-call', signal },
    permits: () => true,
    check: () => {
      signal.throwIfAborted();
    },
  });
  if (!tools) throw new Error('Missing registry');
  const call = (title = 'note') => tools.call('tiddler-put', { title }, signal);
  return { broker, call, context, controller, execute, policy, tools };
}

const confirm = { approval: { mode: 'confirm' } };

describe('paired registry approval', () => {
  it('reuses the registered validator but checks new arguments and replacement schemas before execution', async () => {
    const { call, context, execute } = await setup();
    const toJSONSchema = vi.fn(() => ({ $id: 'urn:test:note', type: 'object', properties: { title: { const: 'first' } } }));
    let schema: object = { toJSONSchema };
    context.tools.getToolParameterSchema = () => schema;
    await expect(call('first')).resolves.toBe('saved');
    await expect(call('second')).rejects.toThrow('invalid_tool_arguments');
    expect(toJSONSchema).toHaveBeenCalledOnce();

    schema = { $id: 'urn:test:note', type: 'object', properties: { title: { const: 'second' } } };
    await expect(call('first')).rejects.toThrow('invalid_tool_arguments');
    await expect(call('second')).resolves.toBe('saved');

    schema = z.object({ title: z.literal('third') });
    await expect(call('second')).rejects.toThrow('invalid_tool_arguments');
    await expect(call('third')).resolves.toBe('saved');
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it('allows unset, auto and unrelated group policies without requiring a broker', async () => {
    const { call, context, policy, execute } = await setup();
    context.toolApprovals = undefined;
    await expect(call()).resolves.toBe('saved');
    policy.options = { unrelated: confirm, wiki: { approval: { mode: 'auto' } } };
    await expect(call()).resolves.toBe('saved');
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it.each(['wiki', 'tiddler-put'])('checks %s only at invocation and binds confirmation to the actual call', async id => {
    const { broker, call, execute, tools } = await setup({ [id]: confirm });
    const listener = vi.fn<Parameters<typeof broker.onApprovalRequest>[0]>(request => {
      broker.resolveApproval({ ...request, decision: 'allow' });
    });
    broker.onApprovalRequest(listener);
    expect(tools.list()).toHaveLength(1);
    await tools.describe?.('tiddler-put', new AbortController().signal);
    expect(listener).not.toHaveBeenCalled();
    await expect(call()).resolves.toBe('saved');
    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({
      runtimeId: 'receiver',
      runId: 'rpc-call',
      conversationId: 'chat',
      toolName: 'tiddler-put',
      parameters: { title: 'note' },
    }));
    expect(listener.mock.invocationCallOrder[0]).toBeLessThan(execute.mock.invocationCallOrder[0]);
    expect(execute).toHaveBeenCalledOnce();
  });

  it('honors pattern exceptions but never lets a member allow override group denial', async () => {
    const { call, context, execute } = await setup({
      wiki: { approval: { mode: 'confirm', denyPatterns: ['protected'], allowPatterns: ['draft'] } },
      'tiddler-put': { approval: { mode: 'confirm', allowPatterns: ['.*'] } },
    });
    context.toolApprovals = undefined;
    await expect(call('draft')).resolves.toBe('saved');
    await expect(call('protected draft')).rejects.toThrow('rpc_permission_denied');
    await expect(call('other')).rejects.toThrow('rpc_permission_denied');
    expect(execute).toHaveBeenCalledOnce();
  });

  it.each(['deny', 'abort', 'disable', 'timeout'])('does not execute on %s, even with two matching policies', async action => {
    const { broker, call, controller, execute, policy } = await setup({
      wiki: { approval: { mode: 'confirm', timeoutMs: 10 } },
      'tiddler-put': confirm,
    });
    const listener = vi.fn<Parameters<typeof broker.onApprovalRequest>[0]>(request => {
      if (action === 'timeout') return;
      if (action === 'abort') {
        controller.abort(new Error('cancelled'));
        return;
      }
      if (action === 'disable') policy.disabledTools = ['wiki'];
      broker.resolveApproval({ ...request, decision: action === 'deny' ? 'deny' : 'allow' });
    });
    broker.onApprovalRequest(listener);
    await expect(call()).rejects.toThrow(action === 'abort' ? 'cancelled' : 'rpc_permission_denied');
    expect(listener).toHaveBeenCalledOnce();
    expect(broker.getPendingApprovals()).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });
});
