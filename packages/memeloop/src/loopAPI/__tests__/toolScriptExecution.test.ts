import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { configureLoopTestContext } from '../../__tests__/testLoopContext.js';
import { createTestStorage } from '../../__tests__/testStorage.js';
import type { AgentDefinition } from '../../agent/types.js';
import type { ChatMessage, ChatToolCallPart } from '../../conversation/index.js';
import { ToolApprovalBroker } from '../../tools/approval.js';
import { defineTool } from '../../tools/defineTool.js';
import type { PromptConcatTool } from '../../tools/types.js';
import type { AgentFrameworkContext, ToolInvocationContext } from '../../types.js';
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
    description: '',
    systemPrompt: '',
    version: '1',
    tools: ['runToolScript', 'readNote', 'writeNote'],
    agentFrameworkConfig: { prompts: [], plugins: [{ id: 'writeNote', toolId: 'writeNote' }] },
  };
  let requests = 0;
  const context: AgentFrameworkContext = {
    storage,
    localNodeId: 'node',
    promptPlugins: plugins,
    syncAdapters: [],
    network: { start: async () => {}, stop: async () => {} },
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
        requests++;
        if (requests === 1) {
          yield { type: 'tool-call', toolCallId: 'script-parent', toolName: 'runToolScript', input: { source: `export default async function({tools}) { ${source} }` } };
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
  configureLoopTestContext(context);
  context.resolveAgentDefinition = async () => definition;
  return { context, definition, messages, read, pluginCalls, requests: () => requests };
}

async function run(context: AgentFrameworkContext, signal?: AbortSignal) {
  for await (const _step of createAgentToolLoopRunner(context)({ conversationId: 'script-conversation', runId: 'script-run', message: 'Run the script', signal })) { /* drain */ }
}

describe('tool script dispatch', () => {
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
    test.definition.tools = ['readNote', 'writeNote'];
    test.context.tools.hasTool = name => name === 'runToolScript';
    await run(test.context);
    expect(test.requests()).toBe(2);
    expect(test.read).toHaveBeenCalledTimes(1);
  });

  it('keeps immediate parent IDs and unique child IDs across nested parallel scripts', async () => {
    const inner = "export default async function({tools}) { return await Promise.all([tools.call('readNote', {value: 1}), tools.call('readNote', {value: 2})]); }";
    const test = setup(`return await tools.call('runToolScript', {source: ${JSON.stringify(inner)}});`);
    await run(test.context);
    expect(test.requests()).toBe(2);
    expect(test.read).toHaveBeenCalledTimes(2);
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
            toolName: 'runToolScript',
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
