import { createWikiHost } from '@memeloop/tiddlywiki';
import { bootWiki } from '@memeloop/tiddlywiki/node';
import { type AgentRunRecord, type ILLMProvider, ProviderRegistry } from 'memeloop';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createCliAgentRunner } from '../../chat/types.js';
import { TiddlyWikiWikiManager, type WikiHost } from '../../knowledge/wikiManager.js';
import { SQLiteAgentStorage } from '../../storage/sqliteStorage.js';
import { createLocalWikiHost, restrictPairedWikiTools } from '../localWikiHost.js';
import { createNodeRuntime, type NodeRuntimeOptions } from '../nodeRuntime.js';

async function setup(options: NodeRuntimeOptions = {}) {
  const storage = new SQLiteAgentStorage({ filename: ':memory:' });
  const node = await createNodeRuntime({
    storage,
    localNodeId: 'local',
    llmProvider: { name: 'test', chat: async () => 'ok' },
    includeVscodeCli: false,
    projectMemory: '',
    workloadExecution: { enabled: false },
    workerGateway: { enabled: false },
    modelEndpointRegistration: { enabled: false },
    modelGateway: { enabled: false, routeLoops: false },
    ...options,
  });
  onTestFinished(async () => {
    await node.stop();
    storage.close();
  });
  return node;
}

const scope = { conversationId: 'chat', runId: 'run' };
const hookScope = { ...scope, points: ['review@1'] };
const signal = new AbortController().signal;

it('does not install resolvers on an unconfigured node', async () => {
  const node = await setup();
  expect(node.wikiManager).toBeUndefined();
  expect(node.context.resolveConversationTools).toBeUndefined();
  expect(node.context.resolveWorkflowHookHandlers).toBeUndefined();
});

it('requests only the default Wiki and only grants execution with an explicit trusted config', async () => {
  const manager = new TiddlyWikiWikiManager('unused');
  vi.spyOn(manager, 'listAgentDefinitionsFromWiki').mockResolvedValue([]);
  const bind = vi.spyOn(manager, 'getWikiHost').mockResolvedValue(undefined);
  const node = await setup({ wikiManager: manager, wikiAgentDefinitionWikiIds: ['other'], config: { wikiAccess: 'trusted' } });
  expect(bind).not.toHaveBeenCalled();
  expect(await node.context.resolveConversationTools!('chat', 'missing')).toEqual([]);
  expect(bind).not.toHaveBeenCalled();
  expect(await node.context.resolveConversationTools!('chat')).toEqual([]);
  expect(bind).toHaveBeenCalledWith('default', 'trusted');
});

function hostFixture() {
  const execute = vi.fn(async () => 'result');
  const invoke = vi.fn(async () => 'reviewed');
  const host: WikiHost = {
    resolveConversationTools: vi.fn(async () => [{ name: 'local_wiki', description: 'test', parameters: { type: 'object' }, execute }]),
    resolveWorkflowHookHandlers: vi.fn(async () => [{ id: 'handler', point: 'review@1', invoke }]),
  };
  return { host, execute, invoke };
}

it('requires the same live local run for discovery and dispatch; never delegates host tools', async () => {
  const { host, execute, invoke } = hostFixture();
  const record: AgentRunRecord = {
    ...scope,
    requestPeerId: 'local',
    state: 'running',
    turnId: 'turn',
    definitionId: 'agent',
    requestId: 'request',
    payloadDigest: 'hash',
    acceptedAt: 1,
    updatedAt: 1,
  };
  const load = vi.fn(() => host);
  const get = vi.fn(async (id: string) => id === 'missing' ? undefined : record);
  const local = createLocalWikiHost(load, { get }, 'local', false);
  for (const runId of [undefined, '', 'missing', 'wrong']) {
    expect(await local.resolveConversationTools('chat', runId)).toEqual([]);
    expect(await local.resolveWorkflowHookHandlers({ ...hookScope, runId })).toEqual([]);
  }
  expect(await local.resolveConversationTools('other', 'run')).toEqual([]);
  record.requestPeerId = 'remote';
  expect(await local.resolveConversationTools('chat', 'run')).toEqual([]);
  expect(await local.resolveWorkflowHookHandlers(hookScope)).toEqual([]);
  expect(load).not.toHaveBeenCalled();
  record.requestPeerId = 'local';
  const [tool] = await local.resolveConversationTools('chat', 'run');
  const [hook] = await local.resolveWorkflowHookHandlers(hookScope);
  await expect(tool.execute({}, { ...scope, tools: {} as never })).resolves.toBe('result');
  expect(execute).toHaveBeenCalledWith({}, scope);
  for (const mismatch of [{ runId: 'other' }, { conversationId: 'other' }]) {
    await expect(tool.execute({}, { ...scope, ...mismatch })).rejects.toThrow(/local run/);
  }
  record.cancelRequestedAt = 0;
  await expect(tool.execute({}, scope)).rejects.toThrow(/local run/);
  await expect(hook.invoke(null, signal)).rejects.toThrow(/local run/);
  expect(execute).toHaveBeenCalledOnce();
  expect(invoke).not.toHaveBeenCalled();
});

it.each(['restricted', 'quarantine'] as const)('does not bind or boot a Wiki on %s workers', async trustClass => {
  const { host } = hostFixture();
  const node = await setup({ trustClass, wikiHost: host, config: { wikiPath: 'unused', wikiAccess: 'trusted' } });
  expect(node.context.resolveConversationTools).toBeUndefined();
  expect(node.context.resolveWorkflowHookHandlers).toBeUndefined();
  expect(node.wikiManager).toBeUndefined();
  expect(node.refreshWikiAgentDefinitions).toBeUndefined();
  expect(node.toolRegistry.getTool('wiki-put')).toBeUndefined();
});

it('uses the embedded host and its conversation policy without opening a second Wiki or inheriting paired-rpc', async () => {
  const instance = await bootWiki({ tiddlers: [{ title: 'Embedded', tags: ['$:/tags/AI/Prompt/Describe'], text: 'From the host' }] });
  const host = createWikiHost({ instance, workspaceId: 'embed', access: 'read', allowConversation: id => id === 'chat' });
  const node = await setup({ wikiHost: host, wikiBasePath: 'unused' });
  expect(node.wikiManager).toBeUndefined();
  const resolve = node.context.resolveConversationTools!;
  expect(resolve.executionRoute).toBe('local-host');
  expect(await resolve('other')).toEqual([]);
  expect(await resolve('chat')).toMatchObject([{ name: 'wiki-catalog', guide: 'Wiki plugins (und):\n- Embedded: From the host' }]);
});

it('discovers and calls live plugin entries in a CLI turn with the documentation gateway disabled', async () => {
  const plugin = '$:/plugins/author/calendar';
  const title = `${plugin}/Add event`;
  const fields = [
    {
      title,
      caption: '安排会议',
      language: 'zh-CN',
      description: 'Save the meeting',
      tags: ['$:/tags/AI/Prompt/Actions'],
      parameters: JSON.stringify({ type: 'object', properties: { subject: { type: 'string' } }, required: ['subject'], additionalProperties: false }),
      text: '<$action-setfield $tiddler="Meeting" tags="Event" text=<<subject>>/>',
    },
    { title: 'Upcoming', tags: ['$:/tags/AI/Prompt/DataSource'], filter: '[tag[Event]]', description: 'Find meetings' },
    {
      title: `${plugin}/total.js`,
      type: 'application/javascript',
      'module-type': 'ai-tool',
      tags: ['$:/tags/AI/Tool'],
      name: 'total',
      description: 'Count meetings',
      parameters: '{"type":"object"}',
      text: 'exports.execute = (_, {$tw}) => $tw.wiki.getTiddlersWithTag("Event").length;',
    },
  ];
  const instance = await bootWiki({
    tiddlers: [{
      title: plugin,
      type: 'application/json',
      'plugin-type': 'plugin',
      text: JSON.stringify({ tiddlers: Object.fromEntries(fields.map(item => [item.title, item])) }),
    }],
  });
  const wikiHost = createWikiHost({ instance, access: 'trusted', workspaceId: 'notes' });
  const chat = vi.fn<ILLMProvider['chat']>(async function*(request) {
    if (request.messages.at(-1)?.role === 'user') {
      yield {
        type: 'tool-call',
        toolName: 'run-tool-script',
        toolCallId: 'discover',
        input: {
          source: `export default async ({tools}) => {
            const [hit] = (await tools.search("安排会议")).items;
            const root = (await tools.tree()).find(r => r.root.includes(hit.source.pluginTitle));
            const branch = await tools.tree(root.root);
            const action = await tools.describe(hit.name);
            const query = branch.find(t => t.source.type === "DataSource");
            const js = (await tools.search(hit.source.pluginTitle)).items.find(t => t.source.type === "ai-tool");
            await tools.call(action.name, {subject:"Budget"});
            return [root.count, hit.source.language, action.parameters.required, action.source.tiddlerTitle, (await tools.call(query.name)).items,
              (await tools.describe(js.name)).source.tiddlerTitle, await tools.call(js.name)];
          }`,
        },
      };
      yield { type: 'finish', finishReason: 'tool-calls' };
    } else {
      yield { type: 'text-delta', id: 'done', text: 'done' };
      yield { type: 'finish', finishReason: 'stop' };
    }
  });
  const provider = { name: 'synthetic', chat };
  const providerRegistry = new ProviderRegistry();
  providerRegistry.register({ kind: 'host', ownerId: 'test' }, provider, { models: [{ modelId: 'demo', wireModelId: 'demo', apiMode: 'chat-completions' }] });
  const node = await setup({
    wikiHost,
    llmProvider: provider,
    providerRegistry,
    config: { tools: { blocklist: ['wiki-catalog'] }, defaultModelConfig: { providerId: provider.name, modelId: 'demo' } },
  });
  const run = await createCliAgentRunner(node, 'chat');
  for await (const _step of run!({ conversationId: 'chat', message: 'Schedule a meeting' })) { /* drain */ }
  const [first, next] = chat.mock.calls;
  expect(first[0].tools?.map(tool => tool.name)).toEqual(['run-tool-script']);
  expect(JSON.stringify(first[0])).not.toContain(plugin);
  const result = JSON.stringify(next[0].messages.filter(message => message.role === 'tool'));
  expect(result).toContain(title);
  expect(result).toContain('zh-CN');
  expect(result).toContain('Meeting');
  expect(result).toContain(`${plugin}/total.js`);
  expect(result).not.toContain('wiki-catalog');
  expect(instance.wiki.getTiddler('Meeting')?.fields.text).toBe('Budget');
});

it('rechecks individual and operation exclusions on local and paired Wiki routes, including legacy by-title calls', async () => {
  const instance = await bootWiki({
    tiddlers: [{
      title: 'Save',
      tags: ['$:/tags/AI/Prompt/Actions'],
      text: '<$action-setfield $tiddler="Edited" text="yes"/>',
    }],
  });
  const host = createWikiHost({ instance, workspaceId: 'notes', access: 'trusted' });
  const disabled = new Set<string>();
  const permits = (name: string) => !disabled.has(name);
  const local = createLocalWikiHost(() => host, { get: async () => undefined }, 'local', true, permits);
  for (const resolve of [local.resolveConversationTools, restrictPairedWikiTools(host.resolveConversationTools, permits)]) {
    const invocation = { conversationId: 'chat' };
    const tools = await resolve('chat');
    const direct = tools.find(tool => tool.source?.type === 'Actions')!;
    const generic = tools.find(tool => tool.name === 'wiki-run-action')!;
    for (const name of [direct.name, generic.name]) {
      disabled.add(name);
      expect((await resolve('chat')).some(tool => tool.name === direct.name)).toBe(false);
      await expect(direct.execute({}, invocation)).rejects.toThrow('unavailable');
      await expect(generic.execute({ title: 'Save' }, invocation)).rejects.toThrow('unavailable');
      disabled.clear();
    }
  }
  expect(instance.wiki.getTiddler('Edited')).toBeUndefined();
});

it('keeps the paired resolver dedicated and never falls back to the local host for an unknown owner', async () => {
  const { host } = hostFixture();
  const node = await setup({ wikiHost: host, pairedConversationTools: { getTrustedDevice: vi.fn(), sendRpc: vi.fn() } });
  const resolve = node.context.resolveConversationTools!;
  expect(resolve.executionRoute).toBeUndefined();
  expect(await resolve('chat')).toEqual([]);
  expect(await resolve('chat', 'missing')).toEqual([]);
  expect(await node.context.resolveWorkflowHookHandlers!(hookScope)).toEqual([]);
  expect(host.resolveConversationTools).not.toHaveBeenCalled();
  expect(host.resolveWorkflowHookHandlers).not.toHaveBeenCalled();
});

it('routes active local SQLite runs to the local Wiki even with pairing, never remote or completed runs', async () => {
  const { host } = hostFixture();
  const getTrustedDevice = vi.fn();
  const sendRpc = vi.fn();
  const node = await setup({ wikiHost: host, pairedConversationTools: { getTrustedDevice, sendRpc } });
  const storage = node.storage as SQLiteAgentStorage;
  const local: AgentRunRecord = {
    ...scope,
    requestPeerId: 'local',
    state: 'running',
    turnId: 'turn',
    definitionId: 'agent',
    requestId: 'request',
    payloadDigest: 'hash',
    acceptedAt: 1,
    updatedAt: 1,
  };
  await storage.createOrGet(local);
  await storage.createOrGet({ ...local, requestPeerId: 'peer', runId: 'remote' });
  const { resolveConversationTools: tools, resolveWorkflowHookHandlers: hooks } = node.context;
  expect(Object.hasOwn(tools!, 'selectForRun')).toBe(true);
  expect(Object.hasOwn(tools!, 'executionRoute')).toBe(false);
  const select = tools!.selectForRun!;
  const localResolver = await select('chat', 'run');
  const pairedResolver = await select('chat', 'remote');
  expect(localResolver?.executionRoute).toBe('local-host');
  expect(pairedResolver?.executionRoute).toBe('paired-rpc');
  expect(await select('other', 'run')).toBeUndefined();
  expect(await select('chat', 'missing')).toBeUndefined();
  expect(host.resolveConversationTools).not.toHaveBeenCalled();
  expect(getTrustedDevice).not.toHaveBeenCalled();
  expect((await tools!('chat', 'run')).map(tool => tool.name)).toEqual(['local_wiki']);
  expect((await hooks!(hookScope)).map(hook => hook.point)).toEqual(['review@1']);
  expect(await tools!('chat', 'remote')).toEqual([]);
  expect(await hooks!({ ...hookScope, runId: 'remote' })).toEqual([]);
  expect(getTrustedDevice).toHaveBeenCalledWith('peer');
  expect(sendRpc).not.toHaveBeenCalled();
  const executionLease = await storage.claimExecution('run', 'executor', Date.now(), 60_000);
  expect(
    await storage.transition(
      'run',
      ['running'],
      { ...local, state: 'completed', finishedAt: 2, updatedAt: 2 },
      { executionLease },
    ),
  ).toBe(true);
  expect(await select('chat', 'run')).toBeUndefined();
  expect(await localResolver!('chat', 'run')).toEqual([]);
  expect(await tools!('chat', 'run')).toEqual([]);
  expect(await hooks!(hookScope)).toEqual([]);
  expect(host.resolveConversationTools).toHaveBeenCalledOnce();
  expect(host.resolveWorkflowHookHandlers).toHaveBeenCalledOnce();
});

it.each(['auto', 'local', 'paired-node'] as const)('reads the default Wiki in a local CLI agent with a real dataDir: %s', async mode => {
  const root = mkdtempSync(join(tmpdir(), 'cli-agent-wiki-'));
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const wikiPath = join(root, 'wikis');
  const dir = join(wikiPath, 'default');
  mkdirSync(join(dir, 'tiddlers'), { recursive: true });
  writeFileSync(join(dir, 'tiddlywiki.info'), '{}');
  writeFileSync(join(dir, 'tiddlers', 'guide.tid'), 'title: Guide\ntags: $:/tags/AI/Prompt/Describe\n\nTest instructions');
  writeFileSync(join(dir, 'tiddlers', 'action.tid'), 'title: Write\ntags: $:/tags/AI/Prompt/Actions\n\nNo default writes');
  writeFileSync(join(dir, 'tiddlers', 'note.tid'), 'title: Ordinary note\ntags: Notes\n\nUnpublished notes');
  const chat = vi.fn<ILLMProvider['chat']>(async function*(request) {
    if (request.messages.at(-1)?.role === 'user') {
      yield {
        type: 'tool-call',
        toolCallId: 'discover',
        toolName: 'run-tool-script',
        input: {
          source: `export default async ({ tools }) => {
            const groups = await Promise.all((await tools.tree()).map(({root}) => tools.tree(root, {limit: 100})));
            const names = groups.flat().map(tool => tool.name);
            const page = await tools.call('wiki-catalog', { operation: 'read', title: 'Guide' });
            const search = JSON.parse(await tools.call('wiki-search', { query: 'Unpublished' }));
            const note = JSON.parse(await tools.call('wiki-read', { title: search.tiddlers[0].title }));
            return { names, page, note: note.tiddler };
          }`,
        },
      };
      yield { type: 'finish', finishReason: 'tool-calls' };
    } else {
      yield { type: 'text-delta', id: 'done', text: 'done' };
      yield { type: 'finish', finishReason: 'stop' };
    }
  });
  const provider = { name: 'synthetic', chat };
  const providerRegistry = new ProviderRegistry();
  providerRegistry.register({ kind: 'host', ownerId: 'test' }, provider, {
    models: [{ modelId: 'demo', wireModelId: 'demo', apiMode: 'chat-completions' }],
  });
  const paired = { getTrustedDevice: vi.fn(), sendRpc: vi.fn() };
  const node = await setup({
    dataDir: root,
    llmProvider: provider,
    providerRegistry,
    agentToolLoop: mode === 'local' ? { toolExecutionRoute: 'local' } : undefined,
    pairedConversationTools: mode === 'paired-node' ? paired : undefined,
    config: { wikiPath, tools: { blocklist: ['wiki-recent'] }, defaultModelConfig: { providerId: provider.name, modelId: 'demo' } },
  });
  const resolve = node.context.resolveConversationTools!;
  expect(node.toolRegistry.getTool('wiki-catalog')).toBeUndefined();
  expect(node.toolRegistry.getTool('wiki-put')).toBeUndefined();
  if (mode === 'paired-node') {
    expect(resolve.executionRoute).toBeUndefined();
    expect(await resolve('chat')).toEqual([]);
    expect(node.toolRegistry.getTool('wiki-read')).toBeUndefined();
    await node.runtime.createAgent({ conversationId: 'chat', definitionId: 'memeloop:general-assistant' });
    const { runId } = await node.runtime.sendMessage({ conversationId: 'chat', message: 'Read the guide' });
    await vi.waitFor(async () => {
      expect(await node.runtime.getRunStatus(runId)).toMatchObject({ state: 'completed', requestPeerId: 'local' });
    }, { timeout: 15_000 });
    expect(paired.getTrustedDevice).not.toHaveBeenCalled();
    expect(paired.sendRpc).not.toHaveBeenCalled();
  } else {
    expect(resolve.executionRoute).toBe('local-host');
    const run = await createCliAgentRunner(node, 'chat');
    for await (const _step of run!({ conversationId: 'chat', message: 'Read the guide' })) { /* drain the standalone turn */ }
  }
  expect(chat).toHaveBeenCalledTimes(2);
  const results = JSON.stringify(chat.mock.calls[1][0].messages.filter(message => message.role === 'tool'));
  expect(results).toContain('wiki-catalog');
  expect(results).toContain('wiki-read');
  expect(results).toContain('wiki-search');
  expect(results).toContain('Test instructions');
  expect(results).toContain('Ordinary note');
  expect(results).toContain('Unpublished notes');
  expect(results).not.toContain('knowledge.');
  expect(results).not.toContain('wiki-recent');
  expect(results).not.toContain('wiki-put');
  expect(results).not.toContain('wiki-run-action');
});
