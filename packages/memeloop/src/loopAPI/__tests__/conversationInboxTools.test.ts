import { expect, it, vi } from 'vitest';
import { createInboxFixture } from '../../__tests__/conversationInboxFixture.js';
import type { AgentDefinition } from '../../agent/types.js';
import { resolveAgentModelRoute } from '../../llm/prepareModelRequest.js';
import { ProviderRegistry } from '../../llm/providerRegistry.js';
import type { PortableLlmRequest } from '../../llm/request.js';
import { getBuiltinPersona } from '../../personas/loadBuiltins.js';
import { conversationReadSchema, conversationSendSchema } from '../../tools/builtins/conversationInbox.js';
import { RuntimeToolRegistry } from '../../tools/runtimeToolRegistry.js';
import { ToolSchemaRegistry } from '../../tools/schemaRegistry.js';
import type { ILLMProvider, WorkflowContext } from '../../types.js';
import { createAgentToolLoopDefinition } from '../agent-tool-loop/loop.js';
import { prepareAgentModelRequest } from '../agent-tool-loop/modelMessages.js';
import { getBuiltinToolPlugins } from '../plugins/builtinToolsPlugin.js';
import { createAgentProfileRunner } from '../profileRunner.js';
import { LoopRegistryImpl } from '../registry.js';

it('enables the default tools while respecting custom selection and absent host capabilities', async () => {
  const fixture = createInboxFixture();
  const provider: ILLMProvider = { name: 'test', chat: vi.fn(async () => 'unused') };
  const registry = new ProviderRegistry();
  registry.register({ ownerId: 'host', kind: 'host' }, provider, { models: [{ modelId: 'model', wireModelId: 'model', apiMode: 'chat-completions' }] });
  const route = resolveAgentModelRoute(registry, { providerId: 'test', modelId: 'model' });
  const context: WorkflowContext = {
    workflowCapabilities: { toolDisclosure: 'native' },
    storage: fixture.storage,
    conversationInbox: fixture.inbox,
    llmProvider: provider,
    tools: {
      registerTool: vi.fn(),
      getTool: vi.fn(),
      listTools: () => [],
      getToolParameterSchema: name => name === 'conversation-send' ? conversationSendSchema : conversationReadSchema,
    },
    syncAdapters: [],
    network: { start: async () => {}, stop: async () => {} },
  };
  const profile = getBuiltinPersona('memeloop:general-assistant')!;
  expect(profile).not.toHaveProperty('toolPolicy');
  const definition: AgentDefinition = {
    id: 'custom',
    name: 'Custom',
    description: '',
    contributions: { prompts: [{ id: 'system', role: 'system', text: 'Policy' }] },
    toolPolicy: { allowedTools: ['conversation-send'] },
  };
  const options = { route, conversationId: 'source', stream: true };
  expect((await prepareAgentModelRequest(context, definition, [], options)).request.tools?.map(tool => tool.name)).toEqual(['conversation-send']);
  expect((await prepareAgentModelRequest(context, { ...definition, toolPolicy: { allowedTools: [] } }, [], options)).request.tools).toBeUndefined();
  expect((await prepareAgentModelRequest({ ...context, conversationInbox: undefined }, definition, [], options)).request.tools).toBeUndefined();
  fixture.database.close();
});

it('projects real Core schemas for a renamed Persona and respects saved disablement on every request', async () => {
  const fixture = createInboxFixture();
  const provider: ILLMProvider = { name: 'test', chat: vi.fn(async () => 'unused') };
  const providers = new ProviderRegistry();
  providers.register({ ownerId: 'host', kind: 'host' }, provider, { models: [{ modelId: 'model', wireModelId: 'model', apiMode: 'chat-completions' }] });
  const tools = new RuntimeToolRegistry({ registerTool: vi.fn(), getTool: vi.fn(), listTools: () => [] }, new Map(), new ToolSchemaRegistry());
  let imagesAvailable = false;
  const context: WorkflowContext = {
    storage: fixture.storage,
    tools,
    conversationInbox: fixture.inbox,
    llmProvider: provider,
    syncAdapters: [],
    network: { start: async () => {}, stop: async () => {} },
    imageTools: { canGenerateImage: () => imagesAvailable, generateImage: vi.fn(), updateAvatar: vi.fn() },
  };
  const dispose = getBuiltinToolPlugins().map(plugin => plugin.install?.({ ...context, toolRegistry: tools }));
  const definition: AgentDefinition = {
    id: 'memeloop:general-assistant',
    name: 'My renamed assistant',
    description: 'Edited default',
    contributions: { prompts: [{ id: 'system', role: 'system', text: 'Keep my prompt' }] },
    version: '1',
    workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
  };
  const original = structuredClone(definition);
  const options = { route: resolveAgentModelRoute(providers, { providerId: 'test', modelId: 'model' }), conversationId: 'source', stream: true };
  let scopedContext: WorkflowContext | undefined;
  const loops = new LoopRegistryImpl();
  context.loopRegistry = loops;
  context.loopScriptPolicy = { allowSource: true, scriptLoadGate: { admitScriptLoad: async () => ({ allowed: true }) } };
  loops.registerLoop({
    resolveCapabilities: createAgentToolLoopDefinition().resolveCapabilities,
    id: 'agent-tool-loop',
    name: 'Test',
    description: 'Request scope test',
    createRunner: scoped =>
      async function*() {
        scopedContext = scoped as unknown as WorkflowContext;
        yield { type: 'message', message: 'ready' } as never;
      },
  });
  const scope = async (selected: AgentDefinition) => {
    for await (const _step of loops.createRunnerForProfile(selected, { ...context })!({ conversationId: 'source', message: 'continue' })) { /* acquire real profile scope */ }
    return scopedContext!.tools;
  };
  await scope(definition);
  const prepare = async (selected = definition) => prepareAgentModelRequest(scopedContext!, selected, [], options);
  const request = async (selected = definition) => (await prepare(selected)).request;
  const first = await request();
  expect(first.tools?.map(tool => tool.name)).toEqual(['run-tool-script']);
  const noThreads = vi.spyOn(process, 'getBuiltinModule').mockReturnValue(undefined);
  try {
    const fallback = await prepare();
    expect(fallback.request.tools?.map(tool => tool.name)).toContain('conversation-set-avatar');
    expect(fallback.acceptsCall('run-tool-script')).toBe(false);
    const createScriptWorker = vi.fn();
    const injected = await prepareAgentModelRequest({ ...scopedContext!, createScriptWorker }, definition, [], options);
    expect(injected.request.tools).toEqual(first.tools);
    expect(createScriptWorker).not.toHaveBeenCalled();
  } finally {
    noThreads.mockRestore();
  }
  const initial = (await prepare()).executionTools;
  expect(initial.find(tool => tool.name === 'conversation-set-avatar')?.inputSchema).toMatchObject({ required: ['contentHash'] });
  expect(initial.find(tool => tool.name === 'conversation-send')?.inputSchema).toMatchObject({ required: ['conversationId', 'deliveryId'] });
  expect(initial.some(tool => tool.name === 'image-generate')).toBe(false);
  imagesAvailable = true;
  expect((await prepare()).executionTools.map(tool => tool.name)).toContain('image-generate');
  expect(await request()).toEqual(first);
  const disabled: AgentDefinition = {
    ...definition,
    toolPolicy: { disabledTools: ['conversation-send', 'conversation-read-messages', 'image-generate', 'conversation-set-avatar'] },
  };
  expect(await request(disabled)).toEqual(first);
  const disabledNames = (await prepare(disabled)).executionTools.map(tool => tool.name);
  for (const name of disabled.toolPolicy!.disabledTools!) expect(disabledNames).not.toContain(name);
  expect(await request({ ...definition, id: 'custom' })).toEqual(first);
  const workflow = (defaultTools: string[]): AgentDefinition => ({
    ...definition,
    id: 'custom',
    workflow: {
      kind: 'source',
      source: `export const capabilities = { inbox: true, defaultTools: ${JSON.stringify(defaultTools)} }; export default () => {}`,
    },
  });
  expect((await request(workflow([]))).tools).toBeUndefined();
  expect((await request(workflow(['conversation-set-avatar', 'ungrantedTool']))).tools?.map(tool => tool.name)).toEqual(['conversation-set-avatar', 'run-tool-script']);
  expect((await request({ ...workflow(['image-generate']), toolPolicy: { allowedTools: ['image-generate'], disabledTools: ['image-generate'] } })).tools).toBeUndefined();
  expect((await request({ ...definition, workflow: { kind: 'source', source: 'export default () => {}' } })).tools).toBeUndefined();
  const avatarOnly = await scope(workflow(['conversation-set-avatar', 'ungrantedTool']));
  expect(avatarOnly.getTool('conversation-set-avatar')).toBeDefined();
  expect(avatarOnly.getTool('image-generate')).toBeUndefined();
  expect(avatarOnly.getTool('conversation-send')).toBeUndefined();
  expect((await scope(disabled)).getTool('conversation-set-avatar')).toBeUndefined();
  expect((await scope(workflow([]))).getTool('image-generate')).toBeUndefined();
  const restrictedScript: AgentDefinition = {
    ...definition,
    workflow: {
      kind: 'source',
      source: `export const capabilities = { toolDisclosure: "script", defaultTools: ["conversation-set-avatar"] }; export default () => {}`,
    },
  };
  const restricted = await scope(restrictedScript);
  expect(restricted.getTool('conversation-send')).toBeUndefined();
  expect(restricted.getTool('image-generate')).toBeUndefined();
  expect(restricted.getTool('conversation-set-avatar')).toBeDefined();
  const restrictedRequest = await prepare(restrictedScript);
  expect(restrictedRequest.request.tools?.map(tool => tool.name)).toEqual(['run-tool-script']);
  expect(restrictedRequest.acceptsCall('image-generate')).toBe(false);
  expect(restrictedRequest.acceptsCall('conversation-set-avatar')).toBe(true);
  expect((await scope({ ...definition, id: 'another-profile' })).getTool('image-generate')).toBeDefined();
  expect(definition).toEqual(original);
  for (const cleanup of dispose.reverse()) cleanup?.();
  tools.dispose();
  fixture.database.close();
});

it.each([
  { kind: 'custom declared', optedIn: true, disabled: false },
  { kind: 'custom disabled', optedIn: true, disabled: true },
  { kind: 'custom not declared', optedIn: false, disabled: false },
  { kind: 'other builtin profile', optedIn: true, disabled: false },
])('uses the admitted workflow inbox capability in real requests: $kind', async ({ kind, optedIn, disabled }) => {
  const fixture = createInboxFixture();
  const id = kind === 'other builtin profile' ? 'memeloop:git-master' : 'my-custom-profile';
  const definition: AgentDefinition = {
    id,
    name: 'Chosen workflow',
    description: 'Inbox request regression',
    contributions: { prompts: [{ id: 'system', role: 'system' as const, text: 'Read source history when notified' }] },
    ...(disabled ? { toolPolicy: { disabledTools: ['conversation-send', 'conversation-read-messages'] } } : {}),
    version: '1',
    workflow: kind === 'other builtin profile' ? { kind: 'builtin', id: 'builtin:agent-tool-loop/default' } : {
      kind: 'source',
      source: `export const capabilities = { inbox: ${optedIn} };
export default async function* run(ctx) {
  const state = ctx.createState();
  if ((await ctx.startTurn(state)).action === 'stop') return;
  for (;;) { if ((yield* ctx.runIteration(state)).action === 'stop') return; }
}`,
    },
  };
  const getMeta = fixture.storage.getConversationMeta.bind(fixture.storage);
  fixture.storage.getConversationMeta = async conversationId => {
    const meta = await getMeta(conversationId);
    return meta ? { ...meta, definitionId: id } : null;
  };
  fixture.storage.getAgentDefinition = async () => definition;
  await fixture.addSource('source-message', 'x'.repeat(260) + 'SOURCE_TAIL');
  await fixture.inbox.send({ sourceConversationId: 'source', targetConversationId: 'target', deliveryId: 'delivery', messageIds: ['source-message'] });
  const freeze = vi.spyOn(fixture.inbox, 'freeze');
  const requests: PortableLlmRequest[] = [];
  const provider: ILLMProvider = {
    name: 'test',
    async *chat(request) {
      requests.push(structuredClone({ ...request, signal: undefined }));
      if (optedIn && !disabled && requests.length === 1) {
        yield { type: 'tool-call', toolCallId: 'read-source', toolName: 'conversation-read-messages', input: { conversationId: 'source', messageId: 'source-message' } } as const;
        yield { type: 'finish', finishReason: 'tool-calls' } as const;
      } else {
        yield { type: 'text-delta', id: 'answer', text: 'done' } as const;
        yield { type: 'finish', finishReason: 'stop' } as const;
      }
    },
  };
  const providers = new ProviderRegistry();
  providers.register({ ownerId: 'host', kind: 'host' }, provider, { models: [{ modelId: 'model', wireModelId: 'model', apiMode: 'chat-completions' }] });
  const context: WorkflowContext = {
    storage: fixture.storage,
    conversationInbox: fixture.inbox,
    localNodeId: 'node',
    llmProvider: provider,
    modelProviderRegistry: providers,
    defaultModelConfig: { providerId: 'test', modelId: 'model' },
    tools: { registerTool: vi.fn(), getTool: vi.fn(), listTools: () => [] },
    syncAdapters: [],
    network: { start: async () => {}, stop: async () => {} },
    loopScriptPolicy: { allowSource: true, scriptLoadGate: { admitScriptLoad: async () => ({ allowed: true }) } },
  };
  const runner = await createAgentProfileRunner(context, definition);
  for await (
    const _step of runner!({ conversationId: 'target', runId: 'inbox-regression', message: 'Continue', userMessage: { messageId: 'user', turnId: 'user', content: 'Continue' } })
  ) { /* execute admitted MJS, actual builtin and provider */ }
  if (optedIn && !disabled) {
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      if (kind === 'other builtin profile') {
        expect(request.tools?.map(tool => tool.name)).toEqual(['run-tool-script']);
        continue;
      }
      expect(request.tools?.map(tool => tool.name)).toEqual(['conversation-send', 'conversation-read-messages', 'run-tool-script']);
      expect(request.tools?.find(tool => tool.name === 'conversation-read-messages')?.inputSchema).toMatchObject({ required: ['conversationId'] });
    }
    expect(JSON.stringify(requests[0].messages)).not.toContain('SOURCE_TAIL');
    expect(JSON.stringify(requests[1].messages)).toContain('SOURCE_TAIL');
    expect(freeze).toHaveBeenCalledTimes(2); // one freeze for each request boundary, including default MJS explicit calls
  } else {
    expect(requests).toHaveLength(1);
    expect(requests[0].tools).toBeUndefined();
    expect(freeze).not.toHaveBeenCalled();
    expect((await fixture.inbox.freeze({ conversationId: 'target', batchId: 'still-pending' })).deliveries).toHaveLength(1);
  }
  fixture.database.close();
});
