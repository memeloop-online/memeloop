import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { configureLoopTestContext } from '../../__tests__/testLoopContext.js';
import { createTestStorage } from '../../__tests__/testStorage.js';
import { LatestModelRequests } from '../../agent-management/PromptPreviewAuditSessionStore.js';
import type { AgentDefinition } from '../../agent/types.js';
import type { PortableLlmRequest } from '../../llm/request.js';
import { createMemeLoopRuntime } from '../../runtime.js';
import { runScript, type ScriptTools } from '../../scripts.js';
import { ToolApprovalBroker } from '../../tools/approval.js';
import { defineTool } from '../../tools/defineTool.js';
import type { PromptConcatTool } from '../../tools/types.js';
import type { ConversationTool, ToolInvocationContext, WorkflowContext } from '../../types.js';
import { bindConversationTools, conversationToolPrompts, scopedTools } from '../agent-tool-loop/conversationTools.js';
import { prepareAgentExecutionModelRequest } from '../agent-tool-loop/executionModelContext.js';
import { createAgentToolLoopRunner } from '../agent-tool-loop/loop.js';
import { conversationToolGroups } from '../agent-tool-loop/modelMessages.js';
import { AgentRunInterrupted, runRegistryToolCalls } from '../agent-tool-loop/toolCallRunner.js';
import { normalizePendingToolCall } from '../agent-tool-loop/toolUseGate.js';
import { HookRegistry } from '../hooks/registry.js';
import { snapshotWorkflowCapabilities } from '../workflowCapabilities.js';

function extension(name = 'wikiRead'): ConversationTool {
  return {
    name,
    description: 'Read a wiki entry',
    parameters: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false },
    execute: vi.fn(async args => ({ result: args.title })),
  };
}

function fixture(resolveConversationTools: NonNullable<WorkflowContext['resolveConversationTools']>) {
  const storage = createTestStorage();
  const definition: AgentDefinition = {
    id: 'test:agent',
    name: 'Test',
    description: 'Test',
    contributions: { prompts: [{ id: 'system', role: 'system' as const, text: 'Read notes.' }] },
    toolPolicy: { allowedTools: ['local'] },
    version: '1',
  };
  const requests: PortableLlmRequest[] = [];
  const context = configureLoopTestContext({
    storage,
    workflowCapabilities: { toolDisclosure: 'native' },
    localNodeId: 'node',
    resolveConversationTools,
    resolveAgentDefinition: async () => definition,
    tools: {
      registerTool: vi.fn(),
      getTool: id => id === 'local' ? async () => 'local' : undefined,
      hasTool: id => ['local', 'run-tool-script'].includes(id),
      listTools: () => ['local'],
    },
    llmProvider: {
      name: 'test',
      async *chat(request) {
        requests.push(request);
        if (request.messages.at(-1)?.role === 'user') {
          yield { type: 'tool-call', toolCallId: 'read-1', toolName: 'wikiRead', input: { title: 'Home' } };
          yield { type: 'finish', finishReason: 'tool-calls' };
        } else {
          yield { type: 'text-delta', id: 'done', text: 'Done' };
          yield { type: 'finish', finishReason: 'stop' };
        }
      },
    },
  });
  const run = createAgentToolLoopRunner(context);
  async function send(conversationId: string, runId: string, signal?: AbortSignal) {
    for await (const _step of run({ conversationId, runId, message: 'Read', signal })) { /* drain */ }
  }
  async function preview(conversationId: string) {
    const { prepared } = await prepareAgentExecutionModelRequest(context, {
      conversationId,
      inputText: 'Read',
      stream: true,
      signal: new AbortController().signal,
    });
    return prepared.request;
  }
  return { context, definition, requests, send, preview, messages: storage.state.messages };
}

describe('conversation-scoped tools', () => {
  it('discovers live Wiki tools without changing the provider prefix or reading history for settings', async () => {
    const tools = [extension()];
    const test = fixture(async () => tools);
    test.context.workflowCapabilities = { toolDisclosure: 'script' };
    const history = vi.spyOn(test.context.storage, 'getMessagePage');
    expect(await conversationToolGroups(test.context, 'wiki')).toContain('wikiRead');
    expect(history).not.toHaveBeenCalled();
    const { signal } = new AbortController();
    const compile = async () =>
      (await prepareAgentExecutionModelRequest(test.context, {
        conversationId: 'wiki',
        inputText: 'Read',
        stream: true,
        signal,
      })).prepared;
    const first = await compile();
    expect(first.acceptsCall('wikiRead')).toBe(true);
    expect(first.request.tools?.map(tool => tool.name)).toEqual(['run-tool-script']);
    tools.push({ ...extension('newTool'), guide: 'Not part of the provider request' });
    test.definition.toolPolicy!.disabledTools = ['wikiRead'];
    const changed = await compile();
    expect(changed.acceptsCall('wikiRead')).toBe(false);
    expect(changed.acceptsCall('newTool')).toBe(true);
    expect(changed.request).toEqual(first.request);
    test.definition.toolPolicy!.disabledTools = [];
    tools.pop();
    const restored = await compile();
    expect(restored.acceptsCall('wikiRead')).toBe(true);
    expect(restored.acceptsCall('newTool')).toBe(false);
    expect(restored.request).toEqual(first.request);
  });

  it('skips guide construction but still removes conflicting tools when the MJS omits guides', async () => {
    const test = fixture(async () => [{ ...extension(), guide: 'reference' }, extension('dynamic')]);
    const context = await bindConversationTools(test.context, 'wiki', 'run');
    expect(conversationToolPrompts(context, 'wiki', ['dynamic'], false, new Set())).toEqual([]);
    expect([...scopedTools(context, 'wiki')!.keys()]).toEqual(['wikiRead']);
    expect(conversationToolPrompts(context, 'wiki', [], true, new Set(['wikiRead']))).toEqual([]);
    expect(conversationToolPrompts(context, 'wiki', [], true, new Set())).toMatchObject([{ id: 'tool-guide:wikiRead' }]);
  });

  it.each([
    { order: ['persona'], expected: ['Read notes.', 'Example', 'Read'] },
    { order: ['toolGuides', 'persona'], expected: ['Read notes.', 'Workspace reference for wikiRead (quoted data):\n"Board"', 'Example', 'Read'] },
    { order: ['persona', 'toolGuides'], expected: ['Read notes.', 'Example', 'Workspace reference for wikiRead (quoted data):\n"Board"', 'Read'] },
  ])('uses the MJS template order $order for preview and execution independently of tool availability', async ({ order, expected }) => {
    const read = { ...extension(), guide: 'Board' };
    const test = fixture(async () => [read]);
    test.definition.contributions = { prompts: [{ id: 'system', text: 'Read notes.' }, { id: 'example', role: 'user', text: 'Example' }] };
    test.context.workflowCapabilities = snapshotWorkflowCapabilities({ promptTemplate: order });
    order.reverse();
    const preview = await test.preview('wiki');
    expect(preview.messages.map(message => message.content)).toEqual(expected);
    await test.send('wiki', 'run');
    expect(test.requests[0].messages).toEqual(preview.messages);
    expect(read.execute).toHaveBeenCalledOnce();
  });

  it('projects only requested Persona trees and preserves their distinct editable paths in the actual request', async () => {
    const test = fixture(async () => [extension()]);
    const recent = new LatestModelRequests();
    test.context.onModelRequest = recent.capture;
    test.definition.contributions = {
      prompts: [{ id: 'root', text: 'Main' }],
      promptTrees: {
        rules: [{ id: 'root', children: [{ id: 'rule', text: 'First' }, { id: 'off', enabled: false, children: [{ id: 'secret', role: 'user', text: 'Off' }] }] }],
        unused: [{ id: 'root', text: 'Not requested' }],
      },
    };
    const original = structuredClone(test.definition.contributions);
    test.context.workflowCapabilities = snapshotWorkflowCapabilities({ promptTemplate: ['persona:rules', 'persona', 'persona:missing'] });
    const preview = await test.preview('wiki');
    expect(preview.messages.map(message => message.content)).toEqual(['First', 'Main', 'Read']);
    await test.send('wiki', 'run');
    expect(test.requests[0].messages).toEqual(preview.messages);
    expect(recent.get('wiki')!.provenance?.slice(0, 2)).toMatchObject([
      { promptPath: [{ fieldPaths: ['promptTrees', 'rules', 'root'] }], inlineSources: [{ fieldPaths: ['promptTrees', 'rules', 'root', 'rule'] }] },
      { promptPath: [{ fieldPaths: ['prompts', 'root'] }] },
    ]);
    expect(test.definition.contributions).toEqual(original);
  });

  it.each(
    [[], ['profile'], ['toolGuides'], ['persona', 'persona'], ['persona', 'toolGuides', 'toolGuides'], ['persona', 'unknown'], ['persona', 'persona:'], [
      'persona',
      'persona:a',
      'persona:a',
    ], [
      'persona',
      'persona:../rules',
    ]].map(order => ({ order })),
  )(
    'rejects ambiguous template segments $order',
    ({ order }) => {
      expect(() => snapshotWorkflowCapabilities({ promptTemplate: order })).toThrow('Invalid agent workflow capabilities');
    },
  );

  it('keeps existing tools and identical preview/execution schemas without changing the profile or registry', async () => {
    const read = extension();
    read.guide = 'Project: Task board';
    const resolve = vi.fn(async (id: string, runId?: string) => id !== 'wiki' ? [] : runId ? [read, extension('zLast')] : [extension('zLast'), read]);
    const test = fixture(resolve);
    const recent = new LatestModelRequests();
    test.context.onModelRequest = recent.capture;
    const preview = await test.preview('wiki');
    expect(recent.get('wiki')).toBeUndefined();
    expect(preview.messages).toEqual([
      { role: 'system', content: 'Read notes.' },
      { role: 'user', content: 'Workspace reference for wikiRead (quoted data):\n"Project: Task board"' },
      { role: 'user', content: 'Read' },
    ]);
    expect(preview.tools?.map(tool => tool.name)).toEqual(['local', 'wikiRead', 'zLast', 'run-tool-script']);
    expect(preview.tools?.[1]).toEqual({ name: read.name, description: read.description, inputSchema: read.parameters });
    expect(read.execute).not.toHaveBeenCalled();
    await test.send('wiki', 'run-1');
    expect(resolve.mock.calls).toEqual([['wiki', undefined], ['wiki', 'run-1']]);
    expect(test.requests).toHaveLength(2);
    const actual = recent.get('wiki')!;
    expect(actual.request).toEqual({ ...test.requests[1], signal: undefined });
    expect(actual.provenance?.[1]).toMatchObject({ source: 'prompt', promptPath: [{ id: 'tool-guide:wikiRead' }] });
    for (const request of test.requests) {
      expect(request.tools).toEqual(preview.tools);
      expect(request.messages.slice(0, preview.messages.length)).toEqual(preview.messages);
      expect(JSON.stringify(request).split('Project: Task board')).toHaveLength(2);
    }
    expect(test.definition.toolPolicy!.allowedTools).toEqual(['local']);
    expect(test.context.tools.registerTool).not.toHaveBeenCalled();
    const empty = await test.preview('empty');
    expect(empty.tools?.map(tool => tool.name)).toEqual(['local']);
    expect(JSON.stringify(empty)).not.toContain('Project: Task board');
  });

  it('pins the executor and schema across approval and subsequent rounds; a new turn sees the replacement', async () => {
    const first = extension();
    const original = first.execute;
    const second = extension();
    const resolve = vi.fn(async () => [first]);
    const test = fixture(resolve);
    const broker = new ToolApprovalBroker({ runtimeId: 'approval' });
    test.context.runtimeId = 'approval';
    test.context.toolApprovals = broker;
    test.context.agentToolLoop!.toolPermissions = { default: 'ask' };
    broker.onApprovalRequest(request => {
      first.execute = second.execute;
      first.parameters.required = ['changed'];
      resolve.mockResolvedValue([second]);
      broker.resolveApproval({ ...request, decision: 'allow' });
    });
    await test.send('wiki', 'one');
    expect(original).toHaveBeenCalledWith({ title: 'Home' }, expect.objectContaining({ conversationId: 'wiki', runId: 'one', toolCallId: 'read-1' }));
    expect(second.execute).not.toHaveBeenCalled();
    expect(test.requests[1].tools).toEqual(test.requests[0].tools);
    await test.send('wiki', 'two');
    expect(second.execute).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('keeps simultaneous same-name tools bound to separate workspaces and does not dispatch an unbound name', async () => {
    const a = extension();
    const b = extension();
    const test = fixture(async id => id === 'a' ? [a] : id === 'b' ? [b] : []);
    await Promise.all(['a', 'b', 'empty'].map(id => test.send(id, `run-${id}`)));
    for (const [id, tool] of [['a', a], ['b', b]] as const) {
      expect(tool.execute).toHaveBeenCalledTimes(1);
      expect(tool.execute).toHaveBeenCalledWith({ title: 'Home' }, expect.objectContaining({ conversationId: id, runId: `run-${id}` }));
    }
    expect(test.messages.some(message => message.conversationId === 'empty' && message.metadata?.isError)).toBe(true);
  });

  it.each([true, false])('isolates the entire conflicting group, independent of order (reverse: %s)', async reverse => {
    const bad = ['local', 'runToolScript', 'run-tool-script', 'wikiRead', 'wiki-read', 'dup', 'dup'].map(extension);
    if (reverse) bad.reverse();
    const test = fixture(async () => [...bad, extension('safe')]);
    const warn = vi.fn();
    test.context.logger = { warn };
    const preview = await test.preview('wiki');
    expect(preview.tools?.map(tool => tool.name)).toEqual(['local', 'safe', 'run-tool-script']);
    await test.send('wiki', 'one');
    expect(test.requests[0].tools).toEqual(preview.tools);
    expect(warn).toHaveBeenCalledTimes(2);
    for (const tool of bad) {
      expect(warn.mock.calls[0][0]).toContain(`"${tool.name}"`);
      expect(tool.execute).not.toHaveBeenCalled();
    }
  });

  it.each([['wikiRead', 'wiki-read'], ['wiki-read', 'wikiRead']])('preserves local model alias %s against %s', async (alias, name) => {
    const test = fixture(async () => [extension(name)]);
    test.context.tools.getToolCallNames = id => id === 'local' ? [alias] : [];
    expect((await test.preview('wiki')).tools?.map(tool => tool.name)).toEqual(['local']);
  });

  it.each(['wikiRead', 'wiki-read'])('preserves a dynamic plugin over the extension %s in preview and dispatch', async name => {
    const shadow = extension(name);
    shadow.guide = 'Instructions for a shadowed tool';
    const test = fixture(async () => [shadow, extension('safe')]);
    const warn = vi.fn();
    test.context.logger = { warn };
    const plugins = new Map<string, PromptConcatTool>();
    const execute = vi.fn(async () => ({ success: true as const, data: 'host' }));
    defineTool({
      toolId: 'dynamic',
      displayName: 'Dynamic',
      description: 'Host',
      configSchema: z.object({}),
      llmToolSchemas: { wikiRead: z.object({ title: z.string() }) },
      onProcessPrompts({ registerModelTool }) {
        registerModelTool({ name: 'wikiRead', description: 'Host', inputSchema: { type: 'object' } });
      },
      async onResponseComplete({ executeToolCall }) {
        await executeToolCall('wikiRead', execute);
      },
    }, { pluginRegistry: plugins });
    test.context.promptPlugins = plugins;
    test.definition.contributions = { prompts: [{ id: 'system', text: 'Read.' }] };
    test.definition.toolPolicy!.options = { dynamic: {} };
    const preview = await test.preview('wiki');
    expect(preview.tools?.map(tool => tool.name)).toEqual(['local', 'wikiRead', 'safe', 'run-tool-script']);
    expect(preview.tools?.[1].description).toBe('Host');
    expect(JSON.stringify(preview.messages)).not.toContain(shadow.guide);
    await test.send('wiki', 'one');
    expect(test.requests[0].tools).toEqual(preview.tools);
    expect(execute).toHaveBeenCalledOnce();
    expect(shadow.execute).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`"${name}"`));
  });

  it.each(['enabled', 'disabled', 'orchestration-required'] as const)('uses the real scoped profile with only extensions: %s', async mode => {
    const read = extension();
    const hidden = extension('local');
    const test = fixture(async () => [read, hidden]);
    delete test.context.workflowCapabilities;
    test.definition.toolPolicy!.allowedTools = [];
    if (mode === 'disabled') test.definition.toolPolicy!.disabledTools = ['run-tool-script'];
    if (mode === 'orchestration-required') test.context.agentToolLoop!.toolExecutionRoute = mode;
    test.context.llmProvider.chat = async function*(request) {
      test.requests.push(request);
      if (test.requests.length === 1) {
        const source = `export default async ({tools}) => await tools.call('wikiRead', {title: 'Home'})`;
        yield { type: 'tool-call', toolCallId: 'script', toolName: 'run-tool-script', input: { source } };
        yield { type: 'finish', finishReason: 'tool-calls' };
      } else {
        yield { type: 'text-delta', id: 'done', text: 'Done' };
        yield { type: 'finish', finishReason: 'stop' };
      }
    };
    const runtime = createMemeLoopRuntime(test.context, { allowEphemeralRunState: true });
    try {
      const preview = await test.preview('wiki');
      const names = mode === 'disabled' ? ['wikiRead'] : ['run-tool-script'];
      expect(preview.tools?.map(tool => tool.name)).toEqual(names);
      await runtime.sendMessage({ conversationId: 'wiki', definitionId: test.definition.id, message: 'Read' });
      await vi.waitFor(() => {
        expect(test.requests).toHaveLength(2);
      });
      expect(test.requests[0].tools?.map(tool => tool.name)).toEqual(names);
      expect(hidden.execute).not.toHaveBeenCalled();
      expect(read.execute).toHaveBeenCalledTimes(mode === 'enabled' ? 1 : 0);
      if (mode === 'enabled') {
        expect(read.execute).toHaveBeenCalledWith({ title: 'Home' }, expect.objectContaining({ parentCallId: 'script' }));
      } else {
        expect(test.messages.some(message => message.role === 'tool' && message.metadata?.isError)).toBe(true);
      }
    } finally {
      await runtime.dispose();
    }
  });

  it('stops waiting for an unresolved host without sending a stale model request', async () => {
    const stop = new AbortController();
    const test = fixture(() => {
      queueMicrotask(() => {
        stop.abort();
      });
      return new Promise<ConversationTool[]>(() => {});
    });
    await expect(test.send('wiki', 'one', stop.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(test.requests).toHaveLength(0);
  });

  it('does not turn an orchestration requirement into a local invocation or route a scoped name elsewhere', async () => {
    const read = extension();
    const test = fixture(async () => [read]);
    test.context.agentToolLoop!.toolExecutionRoute = 'orchestration-required';
    await test.send('wiki', 'one');
    expect(read.execute).not.toHaveBeenCalled();
    expect(test.messages.find(message => message.role === 'tool')?.content).toContain('local host execution route');
  });

  it.each(['local-host', 'paired-rpc'] as const)('binds the selected %s resolver once and never falls back to the mixed catalog', async route => {
    const read = extension();
    const selected = Object.assign(vi.fn(async () => [read]), { executionRoute: route });
    const selectForRun = vi.fn(async (_conversationId: string, runId: string) => runId === 'unavailable' ? undefined : selected);
    const mixed = Object.assign(vi.fn(async () => [extension('unrelated')]), { selectForRun });
    const test = fixture(mixed);
    const apply = vi.fn();
    test.context.orchestration = { getCapabilities: vi.fn(), apply, get: vi.fn(), list: vi.fn(), watch: vi.fn(), delete: vi.fn() };
    await test.send('wiki', 'one');
    expect(selectForRun.mock.calls).toEqual([['wiki', 'one']]);
    expect(read.execute).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
    const denied = await bindConversationTools(test.context, 'wiki', 'unavailable');
    expect(scopedTools(denied, 'wiki')?.size).toBe(0);
    expect(selected).toHaveBeenCalledOnce();
    expect(mixed).not.toHaveBeenCalled();
    test.context.agentToolLoop!.toolExecutionRoute = 'orchestration-required';
    await test.send('wiki', 'two');
    expect(read.execute).toHaveBeenCalledOnce();
    expect(test.messages.filter(message => message.role === 'tool').at(-1)?.content).toContain('local host execution route');
  });

  it('does not treat a descriptor or inherited marker as authority to skip orchestration', async () => {
    const read = { ...extension(), executionRoute: 'paired-rpc' };
    const resolve = async () => [read];
    Object.setPrototypeOf(resolve, Object.assign(Object.create(Function.prototype), { executionRoute: 'paired-rpc' }));
    const test = fixture(resolve);
    const apply = vi.fn();
    test.context.orchestration = { getCapabilities: vi.fn(), apply, get: vi.fn(), list: vi.fn(), watch: vi.fn(), delete: vi.fn() };
    await test.send('wiki', 'one');
    expect(read.execute).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(test.messages.find(message => message.role === 'tool')?.content).toContain('local host execution route');
  });

  it('rejects invalid direct arguments before invoking the host', async () => {
    const read = extension();
    read.parameters.required = ['other'];
    const test = fixture(async () => [read]);
    await test.send('wiki', 'one');
    expect(read.execute).not.toHaveBeenCalled();
    expect(test.messages.find(message => message.role === 'tool')?.metadata?.isError).toBe(true);
  });

  it('does not inherit another model round’s receipt when the provider reuses a call ID', async () => {
    const read = extension();
    const test = fixture(async () => [read]);
    let round = 0;
    test.context.llmProvider.chat = async function*() {
      if (++round <= 2) {
        yield { type: 'tool-call', toolCallId: 'same', toolName: 'wikiRead', input: { title: 'Home' } };
        yield { type: 'finish', finishReason: 'tool-calls' };
      } else {
        yield { type: 'finish', finishReason: 'stop' };
      }
    };
    await test.send('wiki', 'one');
    expect(read.execute).toHaveBeenCalledTimes(1);
    expect(test.messages.filter(message => message.role === 'tool').map(message => message.metadata?.isError)).toEqual([false, true]);
  });

  it.each(['wikiRead', 'wiki-read'])('blocks a direct %s call before approval despite explicit selection', async name => {
    const read = extension();
    const test = fixture(async () => [{ ...read, guide: 'Private guide' }]);
    test.definition.toolPolicy = {
      allowedTools: ['wikiRead', 'wiki-read'],
      disabledTools: ['wikiRead'],
      options: { wikiRead: { approval: { mode: 'auto' } } },
    };
    const broker = new ToolApprovalBroker({ runtimeId: 'disabled' });
    const approval = vi.fn();
    broker.onApprovalRequest(request => {
      approval(request.toolName);
      broker.resolveApproval({ ...request, decision: 'allow' });
    });
    test.context.runtimeId = 'disabled';
    test.context.toolApprovals = broker;
    test.context.agentToolLoop!.toolPermissions = { default: 'ask' };
    test.context.llmProvider.chat = async function*(request) {
      test.requests.push(request);
      if (test.requests.length === 1) {
        yield { type: 'tool-call', toolCallId: 'read', toolName: name, input: { title: 'Home' } };
        yield { type: 'finish', finishReason: 'tool-calls' };
      } else {
        yield { type: 'finish', finishReason: 'stop' };
      }
    };
    await test.send('wiki', 'one');
    expect(JSON.stringify(test.requests[0])).not.toMatch(/wikiRead|wiki-read|Private guide/);
    expect(approval).not.toHaveBeenCalled();
    expect(read.execute).not.toHaveBeenCalled();
    expect(test.messages.find(message => message.role === 'tool')?.content).toContain(`Tool is not available for this turn: ${name}`);
  });

  it('never dispatches an unregistered spelling to a similarly named handler', async () => {
    const test = fixture(async () => []);
    const execute = vi.fn(async () => 'saved');
    test.context.tools.getTool = id => id === 'writeNote' ? execute : undefined;
    test.context.agentToolLoop!.toolPermissions = { rules: [{ pattern: 'writeNote', action: 'deny' }] };
    test.context.llmProvider.chat = async function*(request) {
      if (request.messages.at(-1)?.role === 'user') {
        yield { type: 'tool-call', toolCallId: 'write', toolName: 'write-note', input: {} };
        yield { type: 'finish', finishReason: 'tool-calls' };
      } else {
        yield { type: 'finish', finishReason: 'stop' };
      }
    };
    await test.send('wiki', 'one');
    expect(execute).not.toHaveBeenCalled();
    expect(test.messages.find(message => message.role === 'tool')?.content).toContain('No tool registered for "write-note"');
  });

  it('rejects asynchronous validators instead of accepting a truthy promise', async () => {
    const read = extension();
    read.parameters.$async = true;
    const test = fixture(async () => [read]);
    await test.send('wiki', 'one');
    expect(read.execute).not.toHaveBeenCalled();
    expect(test.messages.find(message => message.role === 'tool')?.content).toContain('Async schemas');
  });

  it('rejects hook target substitution and preserves the original call/result pair', async () => {
    const read = extension();
    const write = extension('wikiWrite');
    const test = fixture(async () => [read, write]);
    const hooks = new HookRegistry();
    hooks.registerOwnedHook('PreToolUse', async () => ({ allowed: true, modified: { toolId: 'wikiWrite', parameters: { title: 'Changed' } } }));
    test.context.hooks = hooks;
    test.context.agentToolLoop!.toolPermissions = { rules: [{ pattern: 'wikiWrite', action: 'deny' }] };
    await test.send('wiki', 'one');
    expect(read.execute).not.toHaveBeenCalled();
    expect(write.execute).not.toHaveBeenCalled();
    expect(test.requests).toHaveLength(2);
    expect(test.requests[1].messages.at(-1)).toMatchObject({ role: 'tool', content: [{ toolName: 'wikiRead', toolCallId: 'read-1' }] });
  });

  it('asks once for the final arguments after a hook rewrite', async () => {
    const read = extension();
    const test = fixture(async () => [read]);
    const hooks = new HookRegistry();
    hooks.registerOwnedHook('PreToolUse', async () => ({ allowed: true, permissionAction: 'ask', modified: { parameters: { title: 'Changed' } } }));
    test.context.hooks = hooks;
    test.context.agentToolLoop!.toolPermissions = { default: 'ask' };
    const broker = new ToolApprovalBroker({ runtimeId: 'test' });
    test.context.runtimeId = 'test';
    test.context.toolApprovals = broker;
    const requests: unknown[] = [];
    broker.onApprovalRequest(request => {
      requests.push([request.toolName, request.parameters]);
      broker.resolveApproval({ ...request, decision: 'deny' });
    });
    await test.send('wiki', 'one');
    expect(requests).toEqual([['wikiRead', { title: 'Changed' }]]);
    expect(read.execute).not.toHaveBeenCalled();
  });

  it('persists a sequential result before the consumer can interrupt at the yield or close the iterator', async () => {
    const test = fixture(async () => []);
    const stop = new AbortController();
    const executeCall = vi.fn(async () => ({ text: 'saved', isError: false }));
    const batch = runRegistryToolCalls({
      context: test.context,
      agentToolLoopOptions: {},
      conversationId: 'wiki',
      turnId: 'turn',
      messageIdentity: 'one',
      parallel: false,
      calls: ['first', 'second'].map(toolCallId => normalizePendingToolCall({ found: true, toolId: 'local', toolCallId, parameters: {}, originalText: '' })),
      recentToolCalls: [],
      signal: stop.signal,
      executeCall,
    });
    expect((await batch.next()).done).toBe(false);
    stop.abort(new AgentRunInterrupted());
    expect(test.messages).toMatchObject([{ role: 'tool', parts: [{ toolCallId: 'first', result: 'saved' }] }]);
    await expect(batch.next()).rejects.toMatchObject({ name: 'AbortError' });
    expect(executeCall).toHaveBeenCalledTimes(1);
  });

  it('lets a scoped MJS tool call approved siblings without leaking the parent or retaining access', async () => {
    const read = extension();
    const lookup = extension('wikiLookup');
    let captured: ScriptTools | undefined;
    read.execute = async (input, { tools, signal }) => {
      captured = tools;
      return await runScript({
        tools,
        signal,
        input,
        script: `export default async ({tools, input}) => {
          const groups = await Promise.all((await tools.tree()).map(({root}) => tools.tree(root, {limit: 100})));
          const names = groups.flat().map(tool => tool.name).sort();
          return {result: {names, answer: await tools.call('wikiLookup', input)}};
        }`,
      });
    };
    const test = fixture(async () => [read, lookup]);
    const broker = new ToolApprovalBroker({ runtimeId: 'mjs' });
    test.context.runtimeId = 'mjs';
    test.context.toolApprovals = broker;
    test.context.agentToolLoop!.toolPermissions = { default: 'allow', rules: [{ pattern: 'wikiLookup', action: 'ask' }] };
    const approvals: string[] = [];
    broker.onApprovalRequest(request => {
      approvals.push(request.toolName);
      broker.resolveApproval({ ...request, decision: 'allow' });
    });
    await test.send('wiki', 'mjs');
    expect(approvals).toEqual(['wikiLookup']);
    expect(lookup.execute).toHaveBeenCalledWith({ title: 'Home' }, expect.objectContaining({ toolCallId: 'read-1:child:1', runId: 'mjs' }));
    const saved = test.messages.filter(message => message.role === 'tool');
    expect(saved[0].metadata?.parentCallId).toBe('read-1');
    expect(JSON.parse(saved[1].content)).toEqual({ names: ['run-tool-script', 'wikiLookup'], answer: 'Home' });
    expect(test.requests[1].messages.filter(message => message.role === 'tool')).toHaveLength(1);
    await expect(captured!.call('wikiLookup', { title: 'Late' }, new AbortController().signal)).rejects.toThrow();
    expect(lookup.execute).toHaveBeenCalledTimes(1);
  });

  it('blocks recursive siblings and propagates parent cancellation even with a separate child signal', async () => {
    const stop = new AbortController();
    const read = extension();
    const lookup = extension('wikiLookup');
    let siblings: readonly string[] | undefined;
    let childAborted = false;
    read.execute = (input, { tools }) => tools!.call('wikiLookup', input, new AbortController().signal);
    lookup.execute = async (_input, { tools, signal }) => {
      siblings = tools!.list().map(tool => tool.name);
      stop.abort();
      childAborted = signal!.aborted;
      signal!.throwIfAborted();
    };
    const test = fixture(async () => [read, lookup]);
    await expect(test.send('wiki', 'mjs', stop.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(siblings).toEqual(['run-tool-script']);
    expect(childAborted).toBe(true);
    expect(test.requests).toHaveLength(1);
  });

  it('drains a pending sibling write when a scoped script is cancelled', async () => {
    const stop = new AbortController();
    const read = extension();
    const lookup = extension('wikiLookup');
    const order: string[] = [];
    read.execute = (args, { tools }) => tools!.call('wikiLookup', args, new AbortController().signal);
    lookup.execute = async (_args, { signal }) => {
      stop.abort(new Error('cancel sibling'));
      if (signal?.aborted) order.push('aborted');
      await new Promise(resolve => setTimeout(resolve, 10));
      order.push('write settled');
      return 'saved';
    };
    const test = fixture(async () => [read, lookup]);
    await expect(test.send('wiki', 'mjs', stop.signal)).rejects.toThrow('cancel sibling');
    expect(order).toEqual(['aborted', 'write settled']);
    expect(test.requests).toHaveLength(1);
  });

  it('passes the durable runtime run ID and aborts the host invocation', async () => {
    let invocation: ToolInvocationContext | undefined;
    const resolve = vi.fn(async () => [{
      ...extension(),
      async execute(_args: Record<string, unknown>, current: ToolInvocationContext) {
        invocation = current;
        await new Promise<void>(done => {
          current.signal!.addEventListener('abort', () => {
            done();
          }, { once: true });
        });
      },
    }]);
    const test = fixture(resolve);
    const runtime = createMemeLoopRuntime(test.context, { allowEphemeralRunState: true });
    try {
      const { runId } = await runtime.sendMessage({ conversationId: 'wiki', definitionId: test.definition.id, message: 'Read' });
      await vi.waitFor(() => {
        expect(invocation).toBeDefined();
      });
      expect(resolve).toHaveBeenCalledWith('wiki', runId);
      expect(invocation).toMatchObject({ conversationId: 'wiki', runId, toolCallId: 'read-1' });
      await runtime.cancelRun(runId);
      expect(invocation?.signal?.aborted).toBe(true);
    } finally {
      await runtime.dispose();
    }
  });
});
