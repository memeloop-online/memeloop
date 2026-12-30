import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { configureLoopTestContext } from '../../__tests__/testLoopContext.js';
import { createTestStorage } from '../../__tests__/testStorage.js';
import { BackgroundTaskService, MemoryBackgroundTaskStore } from '../../agent-management/backgroundTasks.js';
import type { AgentDefinition } from '../../agent/types.js';
import type { ChatMessage, ChatToolCallPart } from '../../conversation/index.js';
import { type ConversationToolsRpcHost, createConversationToolsRpcHandler } from '../../device-network/conversationToolsRpc.js';
import { createPairedConversationToolsResolver } from '../../device-network/pairedConversationTools.js';
import type { PortableLlmRequest } from '../../llm/request.js';
import { createMemeLoopRuntime } from '../../runtime.js';
import { RuntimeToolRegistry } from '../../tools/runtimeToolRegistry.js';
import { ToolSchemaRegistry } from '../../tools/schemaRegistry.js';
import { ToolApprovalBroker } from '../../tools/approval.js';
import { defineTool } from '../../tools/defineTool.js';
import type { PromptConcatTool } from '../../tools/types.js';
import type { ToolInvocationContext, WorkflowContext } from '../../types.js';
import { createAgentToolLoopRunner } from '../agent-tool-loop/loop.js';
import { projectSemanticModelContext } from '../agent-tool-loop/semanticModelContextProjection.js';

function setup(source: string, denied = false) {
  const messages: ChatMessage[] = [];
  const storage = createTestStorage({ messages });
  const read = vi.fn<(args: Record<string, unknown>, invocation?: ToolInvocationContext) => Promise<unknown>>(async args => ({ result: { value: args.value } }));
  const pluginCalls = vi.fn();
  const plugins = new Map<string, PromptConcatTool>();
  defineTool({
    toolId: 'writeNote',
    displayName: 'Write note',
    description: 'Write note',
    configSchema: z.object({}),
    llmToolSchemas: { writeNote: z.object({ value: z.number() }) },
    onResponseComplete: async ctx => {
      if (!ctx.toolCall?.found || ctx.toolCall.toolId !== 'writeNote') return;
      await ctx.executeToolCall('writeNote', async args => {
        pluginCalls(args);
        return { success: true, data: JSON.stringify({ saved: args.value }) };
      });
    },
  }, { pluginRegistry: plugins });
  const definition: AgentDefinition = {
    id: 'test:agent',
    name: 'Test',
    description: 'Run tool scripts',
    contributions: { prompts: [] },
    version: '1',
    toolPolicy: { allowedTools: ['run-tool-script', 'readNote', 'writeNote'], options: { writeNote: {} } },
  };
  const tails: unknown[] = [];
  const sent: PortableLlmRequest[] = [];
  let requests = 0;
  const context: WorkflowContext = {
    storage,
    localNodeId: 'node',
    promptPlugins: plugins,
    tools: {
      canCallFromScript: name => ['readNote', 'writeNote'].includes(name),
      registerTool: vi.fn(),
      getTool: name => name === 'readNote' ? read : undefined,
      listTools: () => ['readNote'],
      getToolParameterSchema: name => name === 'readNote' || name === 'writeNote' ? z.object({ value: z.number() }) : undefined,
    },
    llmProvider: {
      name: 'test',
      chat: async function*(request) {
        sent.push(request);
        tails.push(request.messages.at(-1));
        requests++;
        if (requests === 1) {
          yield { type: 'tool-call', toolCallId: 'script-parent', toolName: 'run-tool-script', input: { source: `export default async function({tools}) { ${source} }` } };
          yield { type: 'finish', finishReason: 'tool-calls' };
          return;
        }
        const calls = request.messages.flatMap(message =>
          typeof message.content === 'string' ? [] : message.content.flatMap(part => part.type === 'tool-call' ? [part.toolCallId] : [])
        );
        const results = request.messages.flatMap(message =>
          typeof message.content === 'string' ? [] : message.content.flatMap(part => part.type === 'tool-result' ? [part.toolCallId] : [])
        );
        expect(calls).toEqual(['script-parent']);
        expect(results).toEqual(['script-parent']);
        yield { type: 'text-delta', id: 'done', text: 'Done' };
        yield { type: 'finish', finishReason: 'stop' };
      },
    },
    agentToolLoop: {
      fallbackRegistryTools: false,
      ...(denied ? { toolPermissions: { default: 'allow', rules: [{ pattern: 'readNote', action: 'deny' as const }] } } : {}),
    },
  };
  context.resolveAgentDefinition = async () => definition;
  return { context: configureLoopTestContext(context), definition, messages, read, pluginCalls, requests: () => requests, tails, sent };
}

async function run(context: WorkflowContext, signal?: AbortSignal) {
  for await (const _step of createAgentToolLoopRunner(context)({ conversationId: 'script-conversation', runId: 'script-run', message: 'Run the script', signal })) { /* drain */ }
}

describe('tool script dispatch', () => {
  it('applies a parent operation permission denial to its direct Wiki entries', async () => {
    const test = setup(`return tools.call("wiki:action:add-event").catch(e => e.message);`);
    const execute = vi.fn();
    test.context.resolveConversationTools = async () => [{
      name: 'wiki:action:add-event',
      source: { type: 'Actions', origin: 'local', tiddlerTitle: 'add-event' },
      parameters: { type: 'object' },
      description: 'Add',
      execute,
    }];
    test.context.agentToolLoop!.toolPermissions = { default: 'allow', rules: [{ pattern: 'wiki-run-action', action: 'deny' }] };
    await run(test.context);
    expect(execute).not.toHaveBeenCalled();
    expect(test.messages.find(message => message.role === 'tool')?.content).toContain('Denied by tool permission');
  });

  it.each(['wiki-run-action', 'wiki:action:add-event', 'none'])('keeps qualified Wiki IDs exact with exclusion %s, including the legacy call', async disabled => {
    const test = setup(`
      const names = (await tools.tree("wiki:local")).map(t => t.name);
      for (const name of ["wiki:action:add-event", "wiki:action:addEvent", "wiki-run-action"]) {
        try { await tools.call(name, name === "wiki-run-action" ? {title: "add-event"} : {}); } catch {}
      }
      return names;
    `);
    const executed: string[] = [];
    test.definition.toolPolicy!.disabledTools = [disabled];
    test.context.resolveConversationTools = async () => ['add-event', 'addEvent', ''].map(title => ({
      name: title ? `wiki:action:${title}` : 'wiki-run-action',
      ...(title && { source: { type: 'Actions' as const, origin: 'local' as const, tiddlerTitle: title } }),
      parameters: { type: 'object' },
      description: 'Add',
      async execute() {
        executed.push(title);
        return { invoked: true };
      },
    }));
    await run(test.context);
    const expected = disabled === 'wiki-run-action' ? [] : disabled === 'none' ? ['add-event', 'addEvent', ''] : ['addEvent'];
    expect(executed).toEqual(expected);
    const result = test.messages.find(message => message.role === 'tool' && !message.metadata?.parentCallId);
    expect(JSON.parse(result!.content)).toEqual(expected.filter(Boolean).map(title => `wiki:action:${title}`));
  });

  it('waits for human input after a nested question and rejects subsequent script actions', async () => {
    const test = setup(`
      await tools.call('ask', {});
      return tools.call('readNote', {value:1}).catch(error=>error.message);
    `);
    defineTool({
      toolId: 'askGroup',
      displayName: 'Ask',
      description: 'Ask',
      configSchema: z.object({}),
      llmToolSchemas: { ask: z.object({}) },
      onProcessPrompts({ registerModelTool }) {
        registerModelTool({ name: 'ask', inputSchema: { type: 'object' } }, { scriptCallable: true });
      },
      async onResponseComplete({ toolCall, addToolResult, yieldToHuman }) {
        if (!toolCall?.found || toolCall.toolId !== 'ask') return;
        addToolResult({ toolName: 'ask', parameters: {}, result: 'Which one?' });
        yieldToHuman();
      },
    }, { pluginRegistry: test.context.promptPlugins });
    test.definition.toolPolicy!.options!.askGroup = {};
    await run(test.context);
    expect(test.requests()).toBe(1);
    expect(test.read).not.toHaveBeenCalled();
    expect(test.messages.filter(message => message.role === 'tool').map(message => message.content))
      .toEqual(['Which one?', 'Waiting for the user to answer']);
  });

  it('sends a stable single definition while a workspace guide and schemas stay local until explicitly returned', async () => {
    const test = setup(`
      const [brief] = (await tools.search('workspaceRead')).items;
      const details = await tools.describe(brief.name);
      return {brief, guide: details.description, required: details.parameters.required};
    `);
    test.context.resolveConversationTools = async () => [{
      name: 'workspaceRead',
      description: 'Read workspace',
      guide: 'Private guide',
      parameters: { type: 'object', required: ['secretField'] },
      execute: vi.fn(),
    }];
    await run(test.context);
    const [first, next] = test.sent;
    expect(first.tools?.map(tool => tool.name)).toEqual(['run-tool-script']);
    for (const api of ['tools.tree()', 'tools.tree(root)', 'tools.search(query)', 'tools.describe(name)', 'tools.call(name, args)']) {
      expect(first.tools?.[0]?.description).toContain(api);
    }
    expect(JSON.stringify([first.tools, first.messages])).not.toMatch(/Private guide|secretField|workspaceRead/);
    expect(next.tools).toEqual(first.tools);
    expect(next.messages.slice(0, first.messages.length)).toEqual(first.messages);
    expect(JSON.parse(test.messages.find(message => message.role === 'tool')!.content)).toEqual({
      brief: { name: 'workspaceRead', description: 'Read workspace' },
      guide: expect.stringContaining('Private guide'),
      required: ['secretField'],
    });
  });

  it.each(['writeNote', 'write-note'])('rejects disabled script tool %s even if the model remembers its name', async name => {
    const test = setup(`
      const groups = await Promise.all((await tools.tree()).map(({root}) => tools.tree(root, {limit: 100})));
      return Promise.all([groups.flat(), tools.search('write').then(page => page.items), tools.call('${name}',{value:1}).catch(()=>'blocked')]);
    `);
    test.definition.toolPolicy!.disabledTools = ['writeNote'];
    test.definition.toolPolicy!.options!.writeNote = { approval: { mode: 'auto' } };
    await run(test.context);
    expect(test.pluginCalls).not.toHaveBeenCalled();
    const result = test.messages.find(message => message.role === 'tool')!.content;
    expect(result).toContain('blocked');
    expect(result).not.toMatch(/writeNote|write-note/);
    expect(result).toContain('readNote');
  });

  it('reviews nested outcomes once and persists a single continuation under the original turn', async () => {
    const test = setup("return tools.call('readNote', { value: 42 });");
    const invoke = vi.fn((_input: unknown) => ({ action: 'continue', prompt: 'Check whether anything needs recording.' }));
    test.context.resolveWorkflowHookHandlers = async () => [{ point: 'agent.beforeTurnEnd@1', id: 'review', invoke }];
    await run(test.context);
    expect(invoke).toHaveBeenCalledOnce();
    expect(invoke.mock.calls[0]?.[0]).toMatchObject({
      tools: expect.arrayContaining([
        { name: 'readNote', succeeded: 1, failed: 0 },
        { name: 'run-tool-script', succeeded: 1, failed: 0 },
      ]),
    });
    expect(test.requests()).toBe(3);
    expect(test.tails[2]).toEqual({ role: 'user', content: 'Check whether anything needs recording.' });
    expect(test.messages.filter(message => message.role === 'user')).toHaveLength(1);
    expect(test.messages.filter(message => message.metadata?.workflowInput)).toMatchObject([
      { turnId: test.messages[0].turnId, role: 'agent', content: 'Check whether anything needs recording.' },
    ]);
    const resumed = createAgentToolLoopRunner(test.context)({
      conversationId: 'script-conversation',
      runId: 'new-run',
      message: 'Run the script',
      persistedUserMessage: test.messages[0],
    });
    for await (const _step of resumed) { /* drain */ }
    expect(invoke).toHaveBeenCalledOnce();
    expect(test.requests()).toBe(4);
    expect(test.messages.filter(message => message.metadata?.workflowInput)).toHaveLength(1);
  });

  it('lists scoped and local tools together and gives each approved child its persisted call ID', async () => {
    const test = setup(`
      const groups = await Promise.all((await tools.tree()).map(({root}) => tools.tree(root, {limit: 100})));
      const names = groups.flat().map(tool => tool.name).sort();
      const first = await tools.call('wikiRead', {value: 1});
      const second = await tools.call('wikiRead', {value: 2});
      return {names, first, second};
    `);
    const execute = vi.fn(async (args: Record<string, unknown>, _invocation: ToolInvocationContext) => ({ result: args.value }));
    const resolve = vi.fn(async () => [{
      name: 'wikiRead',
      description: 'Read the selected wiki',
      parameters: { type: 'object', properties: { value: { type: 'integer' } }, required: ['value'] },
      execute,
    }]);
    test.context.resolveConversationTools = resolve;
    const broker = new ToolApprovalBroker({ runtimeId: 'wiki-test' });
    const approvals: string[] = [];
    broker.onApprovalRequest(request => {
      approvals.push(request.toolName);
      broker.resolveApproval({ ...request, decision: 'allow' });
    });
    test.context.runtimeId = 'wiki-test';
    test.context.toolApprovals = broker;
    test.context.agentToolLoop!.toolPermissions = { default: 'allow', rules: [{ pattern: 'wikiRead', action: 'ask' }] };
    await run(test.context);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(approvals).toEqual(['wikiRead', 'wikiRead']);
    expect(execute.mock.calls.map(([, invocation]) => invocation.toolCallId)).toEqual(['script-parent:child:1', 'script-parent:child:2']);
    for (const [, invocation] of execute.mock.calls) {
      expect(invocation).toMatchObject({ conversationId: 'script-conversation', runId: 'script-run', parentCallId: 'script-parent', signal: expect.any(AbortSignal) });
      expect(
        test.messages.some(message =>
          message.parts.some(part => part.type === 'tool-result' && part.toolCallId === invocation.toolCallId && part.parentCallId === 'script-parent')
        ),
      ).toBe(true);
    }
    const parent = test.messages.find(message => message.role === 'tool' && !message.metadata?.parentCallId);
    expect(JSON.parse(parent!.content)).toEqual({ names: ['readNote', 'run-tool-script', 'wikiRead', 'writeNote'], first: 1, second: 2 });
  });

  it('carries immediate parent IDs from script through a scoped sibling to parallel paired RPC calls', async () => {
    const test = setup("return tools.call('localWiki', {});");
    const execute = vi.fn<ConversationToolsRpcHost['execute']>(async ({ args }) => ({ result: args.value }));
    const invokeHook = vi.fn(async () => ({ kind: 'value', value: { action: 'continue', prompt: 'Review the two results.' } }));
    const handler = createConversationToolsRpcHandler({
      authorize: ({ remotePeerId }) => remotePeerId === 'cli',
      list: async () => [{ name: 'remoteWiki', description: 'Read', guide: 'Workspace notes', parameters: { type: 'object' }, revision: 'v1' }],
      listHooks: async () => [{ point: 'agent.beforeTurnEnd@1', title: 'Remote review', revision: 'v2' }],
      invokeHook,
      execute,
    });
    const resolve = createPairedConversationToolsResolver(
      {
        get: async runId => ({
          runId,
          conversationId: 'script-conversation',
          state: 'running',
          requestPeerId: 'desktop',
          definitionId: test.definition.id,
          turnId: 'turn',
          requestId: 'request',
          payloadDigest: 'digest',
          acceptedAt: 1,
          updatedAt: 2,
        }),
      },
      'cli',
      {
        getTrustedDevice: peerId => ({ peerId, trustMode: 'local-pairing', platform: 'desktop', deviceName: 'Owner', createdAt: 1, publicKeyMultibase: 'test' }),
        sendRpc: async (peerId, method, parameters, options) => {
          expect(peerId).toBe('desktop');
          return handler({ remotePeerId: 'cli', method, parameters, signal: options?.signal });
        },
      },
    );
    const remote = await resolve('script-conversation', 'script-run');
    test.context.resolveWorkflowHookHandlers = resolve.resolveHooks;
    expect(remote[0]?.guide).toBe('Workspace notes');
    test.context.resolveConversationTools = async () => [...remote, {
      name: 'localWiki',
      description: 'Read both',
      parameters: { type: 'object' },
      execute: async (_args, { tools, signal }) => ({ result: await Promise.all([1, 2].map(value => tools!.call('remoteWiki', { value }, signal!))) }),
    }];
    await run(test.context, new AbortController().signal);
    expect(invokeHook).toHaveBeenCalledOnce();
    expect(invokeHook).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Remote review',
      expectedRevision: 'v2',
      remotePeerId: 'cli',
      runId: 'script-run',
      args: { point: 'agent.beforeTurnEnd@1', input: { tools: expect.arrayContaining([{ name: 'remoteWiki', succeeded: 2, failed: 0 }]) } },
    }));
    expect(test.tails[2]).toEqual({ role: 'user', content: 'Review the two results.' });
    const parentCallId = 'script-parent:child:1';
    expect(execute).toHaveBeenCalledTimes(2);
    for (const value of [1, 2]) {
      const callId = `${parentCallId}:child:${value}`;
      expect(execute).toHaveBeenCalledWith(expect.objectContaining({ callId, parentCallId, args: { value }, runId: 'script-run', expectedRevision: 'v1' }));
      const traces = test.messages.filter(message => message.metadata?.parentCallId === parentCallId);
      const parts = traces.flatMap(message => message.parts).filter(part =>
        (part.type === 'tool-call' || part.type === 'tool-result') && part.toolCallId === callId && part.parentCallId === parentCallId
      );
      expect(parts.map(part => part.type)).toEqual(['tool-call', 'tool-result']);
    }
    expect(test.messages.find(message => message.role === 'tool' && !message.metadata?.parentCallId)?.content).toBe('[1,2]');
  });

  it('gates direct plugin calls before response hooks execute them', async () => {
    const test = setup('');
    test.context.agentToolLoop!.toolPermissions = { rules: [{ pattern: 'writeNote', action: 'deny' }] };
    test.context.llmProvider.chat = async function*(request) {
      if (request.messages.at(-1)?.role === 'user') {
        yield { type: 'tool-call', toolCallId: 'write', toolName: 'writeNote', input: { value: 1 } };
        yield { type: 'finish', finishReason: 'tool-calls' };
      } else {
        yield { type: 'finish', finishReason: 'stop' };
      }
    };
    await run(test.context);
    expect(test.pluginCalls).not.toHaveBeenCalled();
    expect(test.messages.find(message => message.role === 'tool')?.content).toContain('Denied by tool permission');
  });

  it('keeps script approval denials and schema errors from reaching a scoped host tool', async () => {
    const test = setup(`
      await Promise.allSettled([tools.call('wikiRead', {}), tools.call('wikiRead', {value: 1})]);
      return 'done';
    `);
    const execute = vi.fn();
    test.context.resolveConversationTools = async () => [{
      name: 'wikiRead',
      description: 'Read',
      parameters: { type: 'object', required: ['value'] },
      execute,
    }];
    test.context.agentToolLoop!.toolPermissions = { default: 'allow', rules: [{ pattern: 'wikiRead', action: 'deny' }] };
    await run(test.context);
    expect(execute).not.toHaveBeenCalled();
    expect(test.messages.filter(message => message.metadata?.parentCallId && message.metadata.isError)).toHaveLength(2);
  });

  it('executes registry and plugin children with two model requests and durable nested traces', async () => {
    const test = setup(`const value = await tools.call('readNote', {value: 7}); return await tools.call('writeNote', value);`);
    await run(test.context);
    expect(test.requests()).toBe(2);
    expect(test.messages.filter(message => message.role === 'tool').map(message => message.content)).toEqual(['{"value":7}', '{"saved":7}', '{"saved":7}']);
    expect(test.read).toHaveBeenCalledTimes(1);
    expect(test.pluginCalls).toHaveBeenCalledWith({ value: 7 });
    const nested = test.messages.flatMap(message => message.parts).filter(part =>
      (part.type === 'tool-call' || part.type === 'tool-result') && part.parentCallId === 'script-parent'
    );
    expect(nested.map(part => part.type)).toEqual(['tool-call', 'tool-result', 'tool-call', 'tool-result']);
    expect(projectSemanticModelContext(test.messages).messages.flatMap(message => message.toolCalls ?? []).map(call => call.toolCallId)).toEqual(['script-parent']);
    expect(test.messages.filter(message => message.role === 'tool' && !message.metadata?.parentCallId)).toHaveLength(1);
  });

  it('advertises the registered script tool when the turn has an approved application tool', async () => {
    const test = setup("return await tools.call('readNote', {value: 7});");
    test.definition.toolPolicy!.allowedTools = ['readNote', 'writeNote'];
    test.context.tools.hasTool = name => name === 'run-tool-script';
    await run(test.context);
    expect(test.requests()).toBe(2);
    expect(test.read).toHaveBeenCalledTimes(1);
  });

  it('keeps immediate parent IDs and unique child IDs across nested parallel scripts', async () => {
    const inner = "export default async function({tools}) { return await Promise.all([tools.call('readNote', {value: 1}), tools.call('readNote', {value: 2})]); }";
    const test = setup(`return await tools.call('run-tool-script', {source: ${JSON.stringify(inner)}});`);
    await run(test.context);
    expect(test.requests()).toBe(2);
    expect(test.read).toHaveBeenCalledTimes(2);
    expect(test.read.mock.calls.map(([, invocation]) => invocation?.parentCallId)).toEqual(['script-parent:child:1', 'script-parent:child:1']);
    const children = test.messages.flatMap(message => message.parts).filter((part): part is ChatToolCallPart => part.type === 'tool-call' && part.parentCallId !== undefined);
    expect(children.map(part => part.parentCallId)).toEqual(['script-parent', 'script-parent:child:1', 'script-parent:child:1']);
    expect(new Set(children.map(part => part.toolCallId)).size).toBe(3);
    const results = test.messages.flatMap(message => message.parts).filter(part => part.type === 'tool-result');
    expect(results.filter(part => part.parentCallId === 'script-parent:child:1')).toHaveLength(2);
    expect(results.filter(part => part.parentCallId === 'script-parent')).toHaveLength(1);
    expect(new Set(test.messages.map(message => message.messageId)).size).toBe(test.messages.length);
  });

  it('keeps both child histories when one model message starts two scripts', async () => {
    const test = setup('');
    let requests = 0;
    test.context.llmProvider.chat = async function*() {
      if (++requests === 1) {
        for (const value of [1, 2]) {
          yield {
            type: 'tool-call',
            toolCallId: `root-${value}`,
            toolName: 'run-tool-script',
            input: { source: `export default ({tools}) => tools.call('readNote', {value: ${value}})` },
          };
        }
        yield { type: 'finish', finishReason: 'tool-calls' };
      } else yield { type: 'finish', finishReason: 'stop' };
    };
    await run(test.context);
    const results = test.messages.filter(message => message.role === 'tool' && message.metadata?.parentCallId);
    expect(results.map(message => [message.metadata?.parentCallId, message.content])).toEqual(expect.arrayContaining([
      ['root-1', '{"value":1}'],
      ['root-2', '{"value":2}'],
    ]));
    expect(new Set(test.messages.map(message => message.messageId)).size).toBe(test.messages.length);
    expect(requests).toBe(2);
  });

  it('keeps only the outer call and result in the next model request after a long nested batch', async () => {
    let source = `export default async ({tools}) => {
      for (let value = 0; value < 130; value++) await tools.call('readNote', {value});
      return 'batch complete';
    }`;
    for (let level = 0; level < 4; level++) {
      source = `export default ({tools}) => tools.call('run-tool-script', {source: ${JSON.stringify(source)}})`;
    }
    const test = setup(`/*${'a'.repeat(66_000)}*/ return tools.call('run-tool-script', {source: ${JSON.stringify(source)}});`);
    await run(test.context);
    expect(test.messages.filter(row => row.role === 'tool' && row.metadata?.isError).map(row => row.content.slice(0, 200))).toEqual([]);
    expect(test.read).toHaveBeenCalledTimes(130);
    expect(test.requests()).toBe(2);
    expect(test.messages.some(row => row.role === 'tool' && row.content.includes('batch complete'))).toBe(true);
  });

  it('uses the normal user approval broker for child calls', async () => {
    const test = setup("return await tools.call('readNote', {value: 7});");
    const broker = new ToolApprovalBroker({ runtimeId: 'script-test' });
    const approvals = vi.fn();
    broker.onApprovalRequest(request => {
      approvals(request.toolName);
      broker.resolveApproval({ ...request, decision: 'deny' });
    });
    test.context.runtimeId = 'script-test';
    test.context.toolApprovals = broker;
    test.context.agentToolLoop!.toolPermissions = { default: 'allow', rules: [{ pattern: 'readNote', action: 'ask' }] };
    await run(test.context);
    expect(approvals).toHaveBeenCalledWith('readNote');
    expect(test.read).not.toHaveBeenCalled();
    expect(test.messages.some(message => message.parts.some(part => part.type === 'tool-result' && part.parentCallId && part.isError))).toBe(true);
  });

  it('discovers one delegate, hides unavailable questions and returns independent task receipts to a real script', async () => {
    const test = setup(`
      const groups = await Promise.all((await tools.tree()).map(({root}) => tools.tree(root, {limit: 100})));
      const names = groups.flat().map(tool => tool.name);
      const child = await tools.describe('agent-delegate');
      const absent = await Promise.allSettled([tools.describe('ask-question'), tools.call('ask-question', {question:'Q'})]);
      const receipts = await Promise.all(['first','second'].map(prompt => tools.call('agent-delegate', {profileId:'test:agent',prompt})));
      return {names, required: child.parameters.required, absent: absent.map(r=>r.status), ids: receipts.map(r=>r.taskId)};
    `);
    // Explicit profile entries are required capabilities. Exercise optional question discovery without requiring a question host.
    test.definition.toolPolicy!.allowedTools = ['agent-delegate'];
    const deliver = vi.fn();
    const backgroundTasks = new BackgroundTaskService({ nodeId: 'node', store: new MemoryBackgroundTaskStore(), deliver });
    test.context.backgroundTasks = backgroundTasks;
    let release!: () => void;
    const suspended = new Promise<void>(resolve => {
      release = resolve;
    });
    test.context.runChildAgent = async function*({ prompt, signal }) {
      await suspended;
      signal!.throwIfAborted();
      yield { type: 'message', data: `done: ${prompt}` };
    };
    const runtime = createMemeLoopRuntime(test.context, { allowEphemeralRunState: true });
    try {
      const conversationId = 'script-conversation';
      const handle = await runtime.sendMessage({ conversationId, definitionId: test.definition.id, message: 'Delegate' });
      await vi.waitFor(async () => {
        expect((await runtime.getRunStatus(handle.runId))?.state).toBe('completed');
      });
      const report = test.messages.find(message => message.role === 'tool' && !message.metadata?.parentCallId);
      const tasks = (await backgroundTasks.list(conversationId)).items;
      expect(tasks).toHaveLength(2);
      const result = JSON.parse(report!.content);
      expect(result.required).toEqual(['prompt']);
      expect(result.names.filter((name: string) => ['task', 'spawnAgent', 'remoteAgent', 'agent-delegate', 'ask-question', 'askUserQuestion'].includes(name))).toEqual([
        'agent-delegate',
      ]);
      expect(result.absent).toEqual(['rejected', 'rejected']);
      expect(result.ids).toEqual(tasks.reverse().map(task => task.taskId));
      expect(tasks.every(task => task.state === 'active')).toBe(true);
      release();
      await vi.waitFor(async () => {
        expect((await backgroundTasks.list(conversationId)).items.every(task => task.ok)).toBe(true);
      });
      expect(test.requests()).toBe(2);
      expect(deliver).not.toHaveBeenCalled();
      expect(test.messages.filter(message => message.role === 'tool')).toHaveLength(3);
    } finally {
      release();
      await runtime.dispose();
    }
  });

  it('joins parallel child agents in dispatch order with only their final replies', async () => {
    const test = setup(`
      const reports = await Promise.all(['first', 'second'].map(message =>
        tools.call('agent-delegate', { profileId: 'test:agent', prompt: message, background: false })));
      return reports.map(report => report.summary).join(' / ');
    `);
    test.definition.toolPolicy!.allowedTools = ['agent-delegate'];
    const children = new Set<string>();
    let release!: () => void;
    const bothStarted = new Promise<void>(resolve => {
      release = resolve;
    });
    test.context.runChildAgent = async function*({ conversationId, prompt }) {
      children.add(conversationId);
      yield { type: 'message', data: 'progress' };
      yield { type: 'tool', data: {} };
      if (prompt === 'first') await bothStarted;
      else release();
      yield { type: 'message', data: `answer: ${prompt}` };
    };
    const runtime = createMemeLoopRuntime(test.context, { allowEphemeralRunState: true });
    try {
      const handle = await runtime.sendMessage({ conversationId: 'script-conversation', definitionId: test.definition.id, message: 'Delegate' });
      await vi.waitFor(async () => {
        expect((await runtime.getRunStatus(handle.runId))?.state).toBe('completed');
      });
      expect(children.size).toBe(2);
      const report = test.messages.find(message => message.role === 'tool' && !message.metadata?.parentCallId);
      expect(report?.content).toBe('answer: first / answer: second');
      expect(test.requests()).toBe(2);
    } finally {
      await runtime.dispose();
    }
  });

  it('cancels every pending child when the user stops a script waiting for its reports', async () => {
    const test = setup(`
      return Promise.all(['a', 'b'].map(message =>
        tools.call('agent-delegate', { profileId: 'test:agent', prompt: message, background: false })));
    `);
    test.definition.toolPolicy!.allowedTools = ['agent-delegate'];
    const stopped: string[] = [];
    const started: string[] = [];
    test.context.runChildAgent = async function*({ prompt, signal }) {
      started.push(prompt);
      yield { type: 'thinking', data: 'working' };
      await new Promise<void>(resolve => {
        signal!.addEventListener('abort', () => {
          stopped.push(prompt);
          resolve();
        }, { once: true });
      });
    };
    const runtime = createMemeLoopRuntime(test.context, { allowEphemeralRunState: true });
    try {
      const handle = await runtime.sendMessage({ conversationId: 'script-conversation', definitionId: test.definition.id, message: 'Delegate' });
      await vi.waitFor(() => {
        expect(started).toHaveLength(2);
      });
      await runtime.cancelRun(handle.runId);
      expect(stopped.sort()).toEqual(['a', 'b']);
      expect(test.requests()).toBe(1);
    } finally {
      await runtime.dispose();
    }
  });

  it('stops a CPU-bound tool script through the conversation Stop action', async () => {
    const test = setup("void tools.call('readNote', {value: 7}); while (true) {}");
    let started!: () => void;
    const running = new Promise<void>(resolve => {
      started = resolve;
    });
    test.read.mockImplementation(async () => {
      started();
      return { result: 7 };
    });
    test.context.runAgentToolLoop = createAgentToolLoopRunner(test.context);
    const runtime = createMemeLoopRuntime(test.context, { allowEphemeralRunState: true });
    try {
      const conversationId = 'script-conversation';
      const handle = await runtime.sendMessage({ conversationId, definitionId: test.definition.id, message: 'Run' });
      await running;
      await runtime.cancelAgent(conversationId);
      expect((await runtime.getRunStatus(handle.runId))?.state).toBe('cancelled');
      expect(test.requests()).toBe(1);
    } finally {
      await runtime.dispose();
    }
  });

  it('propagates turn cancellation into the running child invocation', async () => {
    const test = setup("return await tools.call('readNote', {value: 7});");
    const controller = new AbortController();
    let childSignal: AbortSignal | undefined;
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    test.read.mockImplementation(async (_args, invocation) => {
      childSignal = invocation?.signal;
      markStarted();
      return new Promise((_resolve, reject) => {
        childSignal!.addEventListener('abort', () => {
          reject(new Error('Child cancelled'));
        }, { once: true });
      });
    });
    const execution = run(test.context, controller.signal);
    await started;
    controller.abort(new Error('Cancelled by user'));
    await execution.catch(() => undefined);
    expect(childSignal?.aborted).toBe(true);
    expect(test.requests()).toBe(1);
    expect(test.read).toHaveBeenCalledTimes(1);
    expect(test.messages.some(message => message.parts.some(part => part.type === 'tool-result' && part.parentCallId === 'script-parent' && part.isError))).toBe(true);
  });

  it('rechecks argument-specific host capability before executing an advertised child', async () => {
    const test = setup("return await tools.call('readNote', {value: 7});");
    test.context.tools.canCallFromScript = (id, args) => id === 'readNote' && (args === undefined || args.value !== 7);
    await run(test.context);
    expect(test.read).not.toHaveBeenCalled();
    expect(test.messages.some(message => message.parts.some(part => part.type === 'tool-result' && part.parentCallId === 'script-parent' && part.isError))).toBe(true);
  });

  it('does not infer script capability from an advertised tool name', async () => {
    const test = setup("return await tools.call('readNote', {value: 7});");
    test.context.tools.canCallFromScript = undefined;
    await run(test.context);
    expect(test.read).not.toHaveBeenCalled();
    expect(test.messages.filter(message => message.role === 'tool')).toHaveLength(1);
    expect(test.messages.some(message => message.parts.some(part => part.type === 'tool-result' && part.isError))).toBe(true);
  });

  it.each([
    { source: "return await tools.call('readNote', {value: 7});", denied: true },
    { source: "return await tools.call('readNote', {value: 'wrong'});", denied: false },
    { source: "return await tools.call('notActive', {});", denied: false },
  ])('blocks denied, invalid, inactive, child calls: $source', async ({ source, denied }) => {
    const test = setup(source, denied);
    await run(test.context);
    expect(test.requests()).toBe(2);
    expect(test.read).not.toHaveBeenCalled();
    const results = test.messages.flatMap(message => message.parts).filter(part => part.type === 'tool-result');
    expect(results).toHaveLength(source.includes('notActive') ? 1 : 2);
    expect(results.every(part => part.isError)).toBe(true);
    if (!source.includes('notActive')) expect(results[0].parentCallId).toBe('script-parent');
    expect(results.at(-1)?.toolCallId).toBe('script-parent');
  });
});

it('discovers and invokes an opted-in named registration', async () => {
  const test = setup(`
    const [brief] = (await tools.search('readNote')).items;
    const detail = await tools.describe('readNote');
    return [brief.description, detail.description, await tools.call('readNote', {value: 7})];
  `);
  const registry = new RuntimeToolRegistry(test.context.tools, new Map(), new ToolSchemaRegistry());
  registry.registerTool({ name: 'readNote', description: 'Descriptor note', parameters: { type: 'object' }, execute: test.read });
  registry.setToolScriptAccess('readNote', true);
  test.context.tools = registry;
  await run(test.context);
  expect(test.read).toHaveBeenCalledOnce();
  expect(JSON.stringify(test.tails).match(/Descriptor note/g)).toHaveLength(2);
});
