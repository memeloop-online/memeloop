import { runInNewContext } from 'node:vm';

import { describe, expect, it, vi } from 'vitest';

import { createTestStorage } from '../../__tests__/testStorage.js';
import { PromptPreviewAuditSessionStore } from '../../agent-management/PromptPreviewAuditSessionStore.js';
import { PromptPreviewController } from '../../agent-management/PromptPreviewController.js';
import type { AgentDefinition } from '../../agent/types.js';
import { type ChatMessage, createContextCompactionBoundaryFromCoverage } from '../../conversation/index.js';
import { prepareModelRequest, resolveAgentModelRoute } from '../../llm/prepareModelRequest.js';
import { ProviderRegistry } from '../../llm/providerRegistry.js';
import type { PortableLlmMessage } from '../../llm/request.js';
import type { PromptNode } from '../../promptUtilities/types.js';
import { GOAL_SYSTEM_PROMPT } from '../../tools/builtins/goal.js';
import type { ILLMProvider, WorkflowContext } from '../../types.js';
import { buildLlmMessages, prepareAgentModelRequest } from '../agent-tool-loop/modelMessages.js';
import { estimateMessageTokens } from '../agent-tool-loop/modelRequestBudget.js';

function policyPrompts(text: string, nested: boolean): PromptNode[] {
  const node: PromptNode = { id: 'policy', role: 'system' };
  return [nested ? { ...node, children: [{ id: 'paragraph', text }] } : { ...node, text }];
}

describe('prepareModelRequest', () => {
  it('projects the sender-selected reply format through the workflow without changing the transcript', async () => {
    const context = { storage: createTestStorage(), promptPlugins: new Map(), tools: {} } as unknown as WorkflowContext;
    const definition: AgentDefinition = {
      id: 'definition',
      name: 'Definition',
      description: '',
      version: '1',
      contributions: { prompts: [{ id: 'workflow:reply-format', role: 'system', text: 'Local format' }] },
      toolPolicy: { allowedTools: [] },
    };
    const user: ChatMessage = {
      messageId: 'turn',
      turnId: 'turn',
      conversationId: 'chat',
      originNodeId: 'desktop',
      originSequence: 1,
      lamportClock: 1,
      timestamp: 1,
      role: 'user',
      content: 'Hello',
      parts: [{ type: 'text', text: 'Hello' }],
      metadata: { replyFormat: 'wikitext' },
    };
    const messages = await buildLlmMessages(context, definition, [user]);
    expect(messages).toContainEqual({ role: 'system', content: expect.stringContaining('TiddlyWiki WikiText') });
    expect(messages).not.toContainEqual({ role: 'system', content: 'Local format' });
    expect(messages).toContainEqual({ role: 'user', content: 'Hello' });
    for (const replyFormat of ['markdown', 'not a prompt', 'constructor']) {
      const next = await buildLlmMessages(context, definition, [{ ...user, metadata: { replyFormat } }]);
      expect(next).toContainEqual({ role: 'system', content: replyFormat === 'markdown' ? expect.stringContaining('Markdown') : 'Local format' });
    }
    expect(user.content).toBe('Hello');
  });

  it.each(['image', 'file'] as const)('budgets a Buffer-backed %s exactly like Uint8Array without expanding its bytes', type => {
    const estimate = (bytes: Uint8Array) =>
      estimateMessageTokens({
        role: 'user',
        content: [{ type, mediaType: 'image/png', data: { type: 'bytes', bytes } }],
      });
    const buffer = Buffer.alloc(4096, 255);
    const toJSON = vi.spyOn(buffer, 'toJSON');
    expect(estimate(buffer)).toBe(estimate(new Uint8Array(buffer)));
    expect(toJSON).not.toHaveBeenCalled();
  });

  it.each([false, true])('repairs incomplete selected native history only on the wire (nested prompt=%s)', async nested => {
    const provider: ILLMProvider = { name: 'repair-provider', chat: vi.fn(async () => 'unused') };
    const registry = new ProviderRegistry();
    registry.register({ ownerId: 'test/repair', kind: 'host' }, provider, {
      models: [{ modelId: 'model', wireModelId: 'model', apiMode: 'responses' }],
    });
    const context = { storage: createTestStorage(), promptPlugins: new Map(), tools: {} } as unknown as WorkflowContext;
    const definition: AgentDefinition = {
      id: 'definition',
      name: 'Definition',
      description: '',
      contributions: { prompts: policyPrompts('policy', nested) },
      toolPolicy: { allowedTools: [] },
      version: '1',
    };
    const message = (id: string, role: ChatMessage['role'], parts: ChatMessage['parts']): ChatMessage => ({
      messageId: id,
      turnId: 'turn',
      conversationId: 'conversation',
      originNodeId: 'node',
      originSequence: 1,
      lamportClock: 1,
      timestamp: Date.now(),
      role,
      content: id,
      parts,
    });
    const call = (id: string, name: string) => ({ type: 'tool-call' as const, toolCallId: id, toolName: name, arguments: {} });
    const result = (id: string, name: string) => ({ type: 'tool-result' as const, toolCallId: id, toolName: name, result: 'done' });
    const history = [
      message('orphan', 'tool', [result('compacted-call', 'search')]),
      message('partial', 'assistant', [{ type: 'text', text: 'working' }, call('mcp', 'mcp-ui_evaluate'), call('wiki', 'tiddler-search'), call('operation', 'wiki-operation')]),
      message('partial-result', 'tool', [result('mcp', 'mcp-ui_evaluate')]),
      message('retry', 'user', [{ type: 'text', text: 'continue' }]),
      message('late-result', 'tool', [result('wiki', 'tiddler-search')]),
      message('empty-batch', 'assistant', [call('missing', 'search')]),
      message('text-protocol', 'assistant', [{ type: 'text', text: '<tool>search</tool>' }]),
      message('valid', 'assistant', [call('operation-1', 'wiki-operation'), call('operation-2', 'wiki-operation')]),
      message('valid-results', 'tool', [result('operation-1', 'wiki-operation'), result('operation-2', 'wiki-operation')]),
      message('duplicate-result', 'tool', [result('operation-1', 'wiki-operation')]),
    ];
    const original = structuredClone(history);
    const prepared = await prepareAgentModelRequest(context, definition, history, {
      route: resolveAgentModelRoute(registry, { providerId: provider.name, modelId: 'model' }),
      conversationId: 'conversation',
      stream: true,
      inputText: 'next',
    });
    const parts = prepared.request.messages.flatMap<Extract<PortableLlmMessage['content'], unknown[]>[number]>(item => typeof item.content === 'string' ? [] : item.content);
    expect(parts.filter(part => part.type === 'tool-call').map(part => part.toolCallId)).toEqual(['mcp', 'operation-1', 'operation-2']);
    expect(parts.filter(part => part.type === 'tool-result').map(part => part.toolCallId)).toEqual(['mcp', 'operation-1', 'operation-2']);
    expect(parts).toContainEqual({ type: 'text', text: 'working' });
    expect(prepared.request.messages).toContainEqual({ role: 'assistant', content: '<tool>search</tool>' });
    expect(prepared.provenance.map(item => item.messageId).filter(Boolean)).toEqual([
      'partial',
      'partial-result',
      'retry',
      'text-protocol',
      'valid',
      'valid-results',
    ]);
    expect(prepared.provenance).toHaveLength(prepared.request.messages.length);
    expect(history).toEqual(original);
  });

  it.each([false, true].flatMap(nested => [false, true].map(registered => ({ nested, registered }))))(
    'compiles the same goal preview with nested prompt=$nested and host goal registration=$registered',
    async ({ nested, registered }) => {
      const provider: ILLMProvider = { name: 'goal-provider', chat: vi.fn(async () => 'unused') };
      const registry = new ProviderRegistry();
      registry.register({ ownerId: 'test/goal', kind: 'host' }, provider, {
        models: [{ modelId: 'model', wireModelId: 'model', apiMode: 'responses' }],
      });
      const context: WorkflowContext = {
        storage: createTestStorage(),
        llmProvider: provider,
        promptPlugins: new Map(),
        tools: {
          registerTool: vi.fn(),
          hasTool: name => registered && name === 'goal',
          getTool: name => registered && name === 'goal' ? vi.fn() : undefined,
          listTools: () => registered ? ['goal'] : [],
        },
        syncAdapters: [],
        network: { start: async () => {}, stop: async () => {} },
        goals: {
          get: async () => ({
            id: 'goal',
            conversationId: 'conversation',
            definitionId: 'definition',
            executionNodeId: 'node',
            objective: 'Verify the deliverable',
            status: 'active',
            revision: 2,
            round: 1,
            pendingRound: { requestId: 'request', turnId: 'turn', runId: 'goal-run', message: 'Verify the deliverable' },
            updatedAt: new Date().toISOString(),
          }),
          completeFromRun: vi.fn(),
          blockFromRun: vi.fn(),
        },
      };
      const definition: AgentDefinition = {
        id: 'definition',
        name: 'Definition',
        description: '',
        contributions: { prompts: policyPrompts('Base policy', nested) },
        toolPolicy: { allowedTools: [] },
        version: '1',
      };
      const history: ChatMessage[] = [{
        messageId: 'turn',
        turnId: 'turn',
        conversationId: 'conversation',
        originNodeId: 'node',
        originSequence: 1,
        lamportClock: 1,
        timestamp: 1,
        role: 'user',
        content: 'Verify the deliverable',
        parts: [{ type: 'text', text: 'Verify the deliverable' }],
      }];
      const options = { route: resolveAgentModelRoute(registry, { providerId: provider.name, modelId: 'model' }), conversationId: 'conversation', stream: true };
      const prepared = await prepareAgentModelRequest(context, definition, history, options);
      expect(prepared.request.messages).toContainEqual({ role: 'system', content: 'Base policy' });
      const index = prepared.request.messages.findIndex(message => message.content === GOAL_SYSTEM_PROMPT);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(prepared.request.messages[index].role).toBe('system');
      expect(prepared.provenance[index]).toMatchObject({ source: 'prompt', promptPath: [{ id: 'builtin:goal', caption: 'Goal', fieldPaths: [] }] });
      expect(prepared.request.messages.filter(message => message.role === 'user')).toEqual([{ role: 'user', content: 'Verify the deliverable' }]);
      expect(prepared.request.tools).toEqual([expect.objectContaining({ name: 'goal', inputSchema: expect.objectContaining({ required: ['action'] }) })]);
      const custom = await prepareAgentModelRequest(
        {
          ...context,
          workflowCapabilities: { goal: true, goalPolicy: { systemPrompt: 'Verify the acceptance checklist.' } },
        },
        definition,
        history,
        options,
      );
      expect(custom.request.messages[index]).toEqual({ role: 'system', content: 'Verify the acceptance checklist.' });
      const disabled = await prepareAgentModelRequest({ ...context, workflowCapabilities: { goal: false } }, definition, history, options);
      expect(disabled.request.tools).toBeUndefined();
      expect(disabled.request.messages.some(message => message.content === GOAL_SYSTEM_PROMPT)).toBe(false);
      history.push({
        ...history[0],
        messageId: 'inbox:delivery',
        turnId: 'inbox:delivery',
        content: 'Another conversation has news',
        parts: [{ type: 'text', text: 'Another conversation has news' }],
        metadata: {
          conversationInbox: {
            batchId: 'batch',
            references: [{
              sourceConversationId: 'source',
              sourceTitle: 'Source',
              messages: [{ messageId: 'source-message', author: 'assistant', preview: 'Another conversation has news' }],
            }],
          },
        },
      });
      const withInbox = await prepareAgentModelRequest(context, definition, history, options);
      expect(withInbox.request.messages.some(message => message.content === GOAL_SYSTEM_PROMPT)).toBe(true);
      expect(withInbox.request.tools?.some(tool => tool.name === 'goal')).toBe(true);
      expect(JSON.stringify(withInbox.request.messages.at(-1))).toContain('source-message');
      const supplement = {
        ...history[0],
        messageId: 'extra',
        turnId: 'extra',
        content: 'Check the Android build too',
        parts: [{ type: 'text' as const, text: 'Check the Android build too' }],
        metadata: { supplementToRunId: 'goal-run' },
      };
      const supplemented = await prepareAgentModelRequest(context, definition, [...history, supplement], options);
      expect(supplemented.request.messages.at(-1)).toEqual({ role: 'user', content: supplement.content });
      expect(supplemented.request.messages.some(message => message.content === GOAL_SYSTEM_PROMPT)).toBe(true);
      expect(supplemented.request.tools?.some(tool => tool.name === 'goal')).toBe(true);
      const otherRun = await prepareAgentModelRequest(context, definition, [...history, { ...supplement, metadata: { supplementToRunId: 'other-run' } }], options);
      expect(otherRun.request.messages.some(message => message.content === GOAL_SYSTEM_PROMPT)).toBe(false);
      expect(otherRun.request.tools).toBeUndefined();
      const draft = await prepareAgentModelRequest(context, definition, history, { ...options, inputText: 'Manual draft' });
      expect(draft.request.messages.some(message => message.content === GOAL_SYSTEM_PROMPT)).toBe(false);
      expect(draft.request.tools?.some(tool => tool.name === 'goal') ?? false).toBe(false);
      history.push({ ...history[0], messageId: 'manual-turn', turnId: 'manual-turn', content: 'Manual request', parts: [{ type: 'text', text: 'Manual request' }] });
      const manual = await prepareAgentModelRequest(context, definition, history, options);
      expect(manual.request.messages.some(message => message.content === GOAL_SYSTEM_PROMPT)).toBe(false);
      expect(manual.request.tools?.some(tool => tool.name === 'goal') ?? false).toBe(false);
    },
  );

  it('applies route defaults while preserving explicit parameters and merging provider options', () => {
    const provider: ILLMProvider = {
      name: 'cpa-defaults',
      chat: vi.fn(async () => 'unused'),
    };
    const providers = new ProviderRegistry();
    providers.register(
      { ownerId: 'test/runtime-defaults', kind: 'host' },
      provider,
      {
        models: [{
          modelId: 'logical',
          wireModelId: 'wire',
          apiMode: 'responses',
          requestDefaults: {
            maxOutputTokens: 32_768,
            temperature: 0.4,
            topP: 0.95,
            reasoningEffort: 'high',
            providerOptions: {
              openai: { routeOnly: true, shared: 'route' },
              responses: { include: ['reasoning.encrypted_content'] },
            },
          },
        }],
      },
    );
    const route = resolveAgentModelRoute(providers, {
      providerId: 'cpa-defaults',
      modelId: 'logical',
      parameters: { maxOutputTokens: 8_192, temperature: 0.2 },
    });

    const prepared = prepareModelRequest({
      route,
      messages: [{ role: 'user', content: 'hello' }],
      providerOptions: {
        openai: { shared: 'call', callOnly: 1 },
      },
    });

    expect(prepared.request).toMatchObject({
      maxOutputTokens: 8_192,
      temperature: 0.2,
      topP: 0.95,
      reasoningEffort: 'high',
      providerOptions: {
        openai: { routeOnly: true, shared: 'call', callOnly: 1 },
        responses: { include: ['reasoning.encrypted_content'] },
      },
    });
    expect(prepared.request.providerOptions).not.toBe(route.requestDefaults?.providerOptions);
  });

  it('builds the exact portable request from the runtime provider route and agent model config', () => {
    const provider: ILLMProvider = {
      name: 'cpa',
      chat: vi.fn(async () => 'unused'),
    };
    const providers = new ProviderRegistry();
    providers.register(
      { ownerId: 'test/runtime', kind: 'host' },
      provider,
      {
        models: [{ modelId: 'gpt-sol', wireModelId: 'gpt-5.6-sol', apiMode: 'responses' }],
      },
    );
    const signal = new AbortController().signal;
    const route = resolveAgentModelRoute(providers, {
      providerId: 'cpa',
      modelId: 'gpt-sol',
      parameters: { maxOutputTokens: 4096, temperature: 0.2, topP: 0.9 },
    });
    const prepared = prepareModelRequest({
      route,
      conversationId: 'conversation-1',
      stream: true,
      messages: [
        { role: 'system', content: 'system contract' },
        { role: 'user', content: 'hello' },
      ],
      signal,
    });

    expect(prepared.route.provider).toBe(provider);
    expect(prepared.request).toMatchObject({
      providerId: 'cpa',
      logicalModelId: 'gpt-sol',
      wireModelId: 'gpt-5.6-sol',
      apiMode: 'responses',
      conversationId: 'conversation-1',
      stream: true,
      maxOutputTokens: 4096,
      temperature: 0.2,
      topP: 0.9,
      messages: [
        { role: 'system', content: 'system contract' },
        { role: 'user', content: 'hello' },
      ],
      signal,
    });
  });

  it('normalizes foreign-realm registered tool schemas on the model-request path', async () => {
    const provider: ILLMProvider = {
      name: 'foreign-schema-provider',
      chat: vi.fn(async () => 'unused'),
    };
    const providers = new ProviderRegistry();
    providers.register(
      { ownerId: 'test/foreign-schema', kind: 'host' },
      provider,
      {
        models: [{ modelId: 'logical', wireModelId: 'wire', apiMode: 'chat-completions' }],
      },
    );
    const route = resolveAgentModelRoute(providers, {
      providerId: provider.name,
      modelId: 'logical',
    });
    const foreignSchema = runInNewContext(`({
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query']
    })`) as Record<string, unknown>;
    const context = {
      tools: {
        registerTool: () => undefined,
        getTool: () => undefined,
        listTools: () => ['foreign-tool'],
        getToolParameterSchema: () => foreignSchema,
      },
    } as unknown as WorkflowContext;
    const definition: AgentDefinition = {
      id: 'foreign-schema-definition',
      name: 'Foreign schema',
      description: '',
      contributions: { prompts: [] },
      toolPolicy: { allowedTools: ['foreign-tool'] },
      version: '1',
    };

    const prepared = await prepareAgentModelRequest(context, definition, [], {
      route,
      conversationId: 'foreign-schema-conversation',
      stream: true,
      inputText: 'run it',
    });

    const inputSchema = prepared.request.tools?.[0]?.inputSchema;
    expect(Object.getPrototypeOf(inputSchema!)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(inputSchema?.properties as object)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(inputSchema?.required as object)).toBe(Array.prototype);
  });

  it.each(['mcp-read', 'dynamic-plugin'])('uses the registered native schema without exposing the hook group (%s)', async name => {
    const provider: ILLMProvider = {
      name: 'dynamic-provider',
      chat: vi.fn(async () => 'unused'),
    };
    const providers = new ProviderRegistry();
    providers.register(
      { ownerId: 'test/dynamic-schema', kind: 'host' },
      provider,
      { models: [{ modelId: 'logical', wireModelId: 'wire', apiMode: 'responses' }] },
    );
    const route = resolveAgentModelRoute(providers, {
      providerId: provider.name,
      modelId: 'logical',
    });
    const context = {
      promptPlugins: new Map([['dynamic-plugin', (hooks: {
        processPrompts: { tapAsync: (name: string, handler: (context: unknown, done: () => void) => void) => void };
      }) => {
        hooks.processPrompts.tapAsync('dynamic-plugin', (rawContext, done) => {
          const hookContext = rawContext as {
            toolConfig: { toolId: string };
            registerModelTool: (tool: {
              name: string;
              description: string;
              inputSchema: Record<string, never>;
            }) => void;
          };
          if (hookContext.toolConfig.toolId === 'dynamic-plugin') {
            hookContext.registerModelTool({
              name,
              description: 'Read through MCP',
              inputSchema: {},
            });
          }
          done();
        });
      }]]),
      tools: {
        registerTool: () => undefined,
        getTool: () => undefined,
        listTools: () => [],
        getToolParameterSchema: () => undefined,
        getToolCallNames: (id: string) => id === 'dynamic-plugin' ? [name] : [],
      },
    } as unknown as WorkflowContext;
    const definition: AgentDefinition = {
      id: 'dynamic-schema-definition',
      name: 'Dynamic schema',
      description: '',
      contributions: { prompts: [{ id: 'system', text: 'system' }] },
      toolPolicy: { allowedTools: ['dynamic-plugin'], options: { 'dynamic-plugin': {} } },
      version: '1',
    };

    const prepared = await prepareAgentModelRequest(context, definition, [], {
      route,
      conversationId: 'dynamic-schema-conversation',
      stream: true,
      inputText: 'read it',
    });

    expect(prepared.request.tools).toEqual([{
      name,
      description: 'Read through MCP',
      inputSchema: {},
    }]);
    expect(prepared.request.toolChoice).toBe('auto');

    if (name === 'mcp-read') {
      const conflict = { ...definition, toolPolicy: { ...definition.toolPolicy, allowedTools: [name] } };
      await expect(prepareAgentModelRequest(context, conflict, [], {
        route,
        conversationId: 'native-conflict',
        stream: true,
      })).rejects.toThrow('Dynamic model tool conflicts with configured tool');
    }
  });

  it('prepares plugins once and pages the exact request with prompt ancestry and every history source', async () => {
    const provider: ILLMProvider = { name: 'preview-provider', chat: vi.fn(async () => 'unused') };
    const registry = new ProviderRegistry();
    registry.register({ ownerId: 'test/preview', kind: 'host' }, provider, {
      models: [{ modelId: 'logical', wireModelId: 'wire', apiMode: 'responses' }],
    });
    const route = resolveAgentModelRoute(registry, { providerId: provider.name, modelId: 'logical' });
    let pluginCalls = 0;
    const context = {
      promptPlugins: new Map([['dynamic', (hooks: {
        processPrompts: { tapAsync: (name: string, handler: (context: unknown, done: () => void) => void) => void };
      }) => {
        hooks.processPrompts.tapAsync('dynamic', (raw, done) => {
          pluginCalls += 1;
          const hook = raw as { prompts: PromptNode[] };
          hook.prompts[0].children!.push({
            id: 'generated',
            caption: 'Generated',
            role: 'system',
            text: `plugin pass ${pluginCalls}`,
            source: ['toolPolicy', 'options', 'dynamic'],
          });
          done();
        });
      }]]),
      tools: {},
    } as unknown as WorkflowContext;
    const definition: AgentDefinition = {
      id: 'preview-definition',
      name: 'Preview',
      description: '',
      toolPolicy: { options: { dynamic: {} } },
      version: '1',
      contributions: {
        prompts: [{
          id: 'root',
          caption: 'Policy',
          children: [{ id: 'policy', caption: 'Instructions', role: 'system', text: 'policy' }],
        }, { id: 'example', role: 'user', text: 'example input' }],
      },
    };
    const historyMessage = (id: string, role: ChatMessage['role'], parts: ChatMessage['parts']): ChatMessage => ({
      messageId: id,
      turnId: 'turn',
      conversationId: 'conversation',
      originNodeId: 'node',
      originSequence: 1,
      lamportClock: 1,
      timestamp: 1,
      role,
      content: id,
      parts,
    });
    const summary = historyMessage('summary', 'assistant', [{ type: 'text', text: 'retained memory' }]);
    summary.metadata = {
      compacted: true,
      contextCompaction: createContextCompactionBoundaryFromCoverage({
        coveredVersion: { old: 2 },
        coveredMessageCountByOrigin: { old: 2 },
        coveredUserTurnCountByOrigin: { old: 1 },
      }),
    };
    const history = [
      summary,
      historyMessage('user', 'user', [{ type: 'text', text: 'question' }]),
      historyMessage('call', 'assistant', [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'search', arguments: { query: 'q' } }]),
      historyMessage('result', 'tool', [{ type: 'tool-result', toolCallId: 'call-1', toolName: 'search', result: 'found' }]),
      historyMessage('answer', 'assistant', [{ type: 'text', text: 'answer' }]),
    ];
    const store = new PromptPreviewAuditSessionStore({ createSessionId: () => 'session', createRevision: () => 'revision' });
    let exact: Awaited<ReturnType<typeof prepareAgentModelRequest>> | undefined;
    const rerun = vi.fn(async () => {
      throw new Error('must not rerun plugins');
    });
    const controller = new PromptPreviewController({
      prepareExecutionModelRequest: async () => {
        exact = await prepareAgentModelRequest(context, definition, history, {
          route,
          conversationId: 'conversation',
          stream: true,
          inputText: 'unsent',
        });
        return store.createSession({ request: exact.request, provenance: exact.provenance });
      },
      previewClient: {
        generatePreview: rerun,
        getAuditPage: async request => store.getPage(request),
        getAuditDetail: async request => store.getDetail(request),
        releaseAuditSession: request => {
          store.release(request);
        },
      },
    });
    const preview = await controller.generate(definition.contributions, 'conversation', 'unsent');
    expect(preview).not.toBeNull();
    expect(pluginCalls).toBe(1);
    expect(rerun).not.toHaveBeenCalled();
    expect(exact!.provenance.map(item => item.source)).toEqual([
      'prompt',
      'prompt',
      'context-compaction-summary',
      'prompt',
      'conversation-message',
      'conversation-message',
      'tool',
      'conversation-message',
      'preview-input',
    ]);
    expect(exact!.provenance[0].promptPath).toEqual([
      { id: 'root', caption: 'Policy', fieldPaths: ['prompts', 'root'] },
      { id: 'policy', caption: 'Instructions', fieldPaths: ['prompts', 'root', 'policy'] },
    ]);
    expect(exact!.provenance[1].promptPath?.at(-1)?.fieldPaths).toEqual(['toolPolicy', 'options', 'dynamic']);
    expect(exact!.request.messages[3]).toEqual({ role: 'user', content: 'example input' });
    expect(exact!.provenance[3].promptPath?.at(-1)?.id).toBe('example');
    expect(exact!.provenance.flatMap(item => item.messageId ?? [])).toEqual(history.map(item => item.messageId));

    const reconstructed: unknown[] = [];
    let page = await controller.getAuditPage({
      sessionId: 'session',
      expectedRevision: 'revision',
      mode: 'around',
      entryIndex: 0,
      limit: 2,
      maxBytes: 4_096,
    });
    while (true) {
      for (const entry of page.items) {
        const chunk = await controller.getAuditDetail({
          sessionId: 'session',
          expectedRevision: 'revision',
          target: { kind: 'entry', entryId: entry.entryId, entryIndex: entry.entryIndex },
          maxBytes: 4_096,
        });
        expect(chunk.complete).toBe(true);
        reconstructed.push(JSON.parse(new TextDecoder().decode(chunk.canonicalUtf8)));
      }
      if (!page.nextCursor) break;
      page = await controller.getAuditPage({
        sessionId: 'session',
        expectedRevision: 'revision',
        mode: 'after',
        cursor: page.nextCursor,
        limit: 2,
        maxBytes: 4_096,
      });
    }
    expect(reconstructed).toEqual(exact!.request.messages);
    expect(pluginCalls).toBe(1);
  });

  it('uses structured history once and leaves legacy attachment paths out of template compilation', async () => {
    const readAttachmentFile = vi.fn(async () => {
      throw new Error('file unavailable');
    });
    const context = {
      agentToolLoop: { readAttachmentFile },
      promptPlugins: new Map(),
      tools: {},
    } as unknown as WorkflowContext;
    const definition: AgentDefinition = {
      id: 'definition',
      name: 'Definition',
      description: '',
      contributions: { prompts: [{ id: 'configured-user', role: 'user', text: 'configured instruction' }] },
      toolPolicy: { allowedTools: [] },
      version: '1',
    };
    const history: ChatMessage = {
      conversationId: 'conversation',
      messageId: 'historical-user',
      turnId: 'historical-user',
      originNodeId: 'node',
      originSequence: 1,
      lamportClock: 1,
      timestamp: 1,
      role: 'user',
      content: 'historical question',
      parts: [{ type: 'text', text: 'historical question' }],
      metadata: { file: { path: 'unavailable-image' } },
    };
    const messages = await buildLlmMessages(context, definition, [history]);
    expect(readAttachmentFile).not.toHaveBeenCalled();
    expect(messages.map(message => message.content)).toEqual(['configured instruction', 'historical question']);
    const configured = { ...definition, contributions: { prompts: policyPrompts('policy', false) } };
    expect(await buildLlmMessages(context, configured, [history])).toEqual([
      { role: 'system', content: 'policy' },
      { role: 'user', content: 'historical question' },
    ]);
    const cleared = { ...configured, contributions: { prompts: [] } };
    expect(await buildLlmMessages(context, cleared, [history])).toEqual([{ role: 'user', content: 'historical question' }]);
  });

  it('projects a compaction summary as explicit continuity memory, not an assistant reply', async () => {
    const boundary = createContextCompactionBoundaryFromCoverage({
      coveredVersion: { 'node-a': 10 },
      coveredMessageCountByOrigin: { 'node-a': 10 },
      coveredUserTurnCountByOrigin: { 'node-a': 5 },
    });
    const summary: ChatMessage = {
      messageId: 'compaction:summary-1',
      turnId: 'compaction:summary-1',
      conversationId: 'conversation-summary',
      originNodeId: 'node-summary',
      originSequence: 1,
      lamportClock: 11,
      timestamp: 11,
      role: 'assistant',
      content: 'The user selected project Atlas.',
      parts: [{ type: 'text', text: 'The user selected project Atlas.' }],
      metadata: { contextCompaction: boundary, compacted: true },
    };
    const context = { agentToolLoop: {} } as unknown as WorkflowContext;
    const definition: AgentDefinition = {
      id: 'summary-definition',
      name: 'Summary definition',
      description: '',
      contributions: { prompts: [{ id: 'system', role: 'system' as const, text: 'Original system policy.' }] },
      toolPolicy: { allowedTools: [] },
      version: '1',
    };

    const messages = await buildLlmMessages(context, definition, [summary]);

    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({ role: 'system' });
    expect(messages[1]?.content).toContain('durable conversation context');
    expect(messages[1]?.content).toContain(JSON.stringify(summary.content));
  });

  it('propagates cancellation into an attachment read and does not start the next read', async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    const readAttachmentData = vi.fn((contentHash: string, options?: { signal?: AbortSignal }) => {
      calls.push(contentHash);
      return new Promise<Uint8Array>((_resolve, reject) => {
        const signal = options?.signal;
        if (!signal) {
          reject(new Error('missing attachment read signal'));
          return;
        }
        const rejectAbort = () => {
          reject(signal.reason instanceof Error ? signal.reason : new Error('attachment read aborted'));
        };
        if (signal.aborted) {
          rejectAbort();
          return;
        }
        signal.addEventListener('abort', rejectAbort, { once: true });
      });
    });
    const context = {
      agentToolLoop: {},
      storage: { readAttachmentData },
    } as unknown as WorkflowContext;
    const definition: AgentDefinition = {
      id: 'attachment-definition',
      name: 'Attachment definition',
      description: '',
      contributions: { prompts: [] },
      toolPolicy: { allowedTools: [] },
      version: '1',
    };
    const attachment = (suffix: string) => ({
      contentHash: `sha256:${suffix.repeat(64)}`,
      filename: `${suffix}.png`,
      mimeType: 'image/png',
      size: 300_000,
    });
    const history: ChatMessage[] = [
      {
        messageId: 'attachment-a',
        turnId: 'attachment-a',
        conversationId: 'conversation-attachment',
        originNodeId: 'node-a',
        originSequence: 1,
        lamportClock: 1,
        timestamp: 1,
        role: 'user',
        content: 'first',
        parts: [{ type: 'text', text: 'first' }, { type: 'attachment', attachment: attachment('a') }],
        attachments: [attachment('a')],
      },
      {
        messageId: 'attachment-b',
        turnId: 'attachment-b',
        conversationId: 'conversation-attachment',
        originNodeId: 'node-a',
        originSequence: 2,
        lamportClock: 2,
        timestamp: 2,
        role: 'user',
        content: 'second',
        parts: [{ type: 'text', text: 'second' }, { type: 'attachment', attachment: attachment('b') }],
        attachments: [attachment('b')],
      },
    ];

    const pending = buildLlmMessages(context, definition, history, controller.signal);
    await vi.waitFor(() => {
      expect(readAttachmentData).toHaveBeenCalledOnce();
    });
    expect(readAttachmentData).toHaveBeenCalledWith(
      attachment('a').contentHash,
      { signal: controller.signal },
    );
    controller.abort(new Error('cancel slow attachment read'));
    await expect(pending).rejects.toThrow('cancel slow attachment read');
    expect(calls).toEqual([attachment('a').contentHash]);
  });
});
