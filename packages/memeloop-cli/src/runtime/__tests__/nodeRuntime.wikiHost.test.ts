import { createWikiHost } from '@memeloop/tiddlywiki';
import { bootWiki } from '@memeloop/tiddlywiki/node';
import { type AgentRunRecord, type ILLMProvider, ProviderRegistry, SCRIPT_TOOLS_RPC_METHODS, type TrustedDeviceRecord } from 'memeloop';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createCliAgentRunner } from '../../chat/types.js';
import { createCliScriptToolsRpcHandler } from '../../deviceNetwork/scriptTools.js';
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

it('provides a lazy standalone agent Wiki without trusting executable Wiki content', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'cli-wiki-lazy-'));
  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });
  const node = await setup({ dataDir });
  const call = (name: string, input: Record<string, unknown>) => {
    const tool = node.toolRegistry.getTool(name) as (input: Record<string, unknown>, invocation: { conversationId: string }) => Promise<unknown>;
    return tool(input, { conversationId: 'chat' });
  };
  await expect(call('tiddler-read', { title: 'Note' })).resolves.toMatchObject({ result: { found: false, workspaceId: 'default' } });
  expect(existsSync(join(dataDir, 'wikis'))).toBe(false);
  await call('tiddler-put', { title: 'Note', text: 'private' });
  expect(existsSync(join(dataDir, 'wikis', 'default', 'tiddlywiki.info'))).toBe(true);
  expect(await node.context.resolveConversationTools!('chat')).toEqual([]);
  expect(node.refreshWikiAgentDefinitions).toBeUndefined();
});

it('reopens a project Wiki from persisted conversation metadata without discovering other projects', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'cli-wiki-restart-'));
  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });
  const folder = join(dataDir, 'repo', '.memeloop', 'wiki');
  const start = async () => {
    // Let the runtime own and close the on-disk SQLite storage.
    const node = await setup({ dataDir, storage: undefined });
    const call = (name: string, args: Record<string, unknown> = {}) => {
      const handler = node.toolRegistry.getTool(name) as (input: Record<string, unknown>, scope: { conversationId: string }) => Promise<unknown>;
      return handler(args, { conversationId: 'project' });
    };
    return { node, call };
  };
  const first = await start();
  await first.node.runtime.createAgent({ conversationId: 'project', definitionId: 'memeloop:general-assistant' });
  await expect(first.call('conversation-get')).resolves.toMatchObject({ result: { defaults: { wiki: 'default' } } });
  await first.call('wiki-create', { folder });
  await first.call('conversation-update', { wiki: folder });
  await first.call('tiddler-put', { title: 'Task', text: 'persisted' });
  await first.node.stop();

  const next = await start();
  await expect(next.call('wiki-list')).resolves.toMatchObject({ result: { workspaces: [] } });
  await expect(next.call('tiddler-read', { title: 'Task' })).resolves.toMatchObject({
    result: { found: true, workspaceId: folder, tiddler: { text: 'persisted' } },
  });
  await expect(next.call('wiki-list')).resolves.toMatchObject({ result: { workspaces: [{ workspaceId: folder }] } });
  await expect(next.call('tiddler-read', { title: 'Task', workspaceId: 'default' })).resolves.toMatchObject({ result: { found: false } });
  expect(existsSync(join(dataDir, 'wikis'))).toBe(false);
});

it('keeps local Wiki tools callable through tools.on() for a paired conversation without a Wiki binding', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'cli-wiki-rpc-'));
  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });
  const peer: TrustedDeviceRecord = {
    peerId: 'caller',
    deviceName: 'caller',
    platform: 'cli',
    publicKeyMultibase: 'key',
    createdAt: 1,
    trustMode: 'local-pairing',
  };
  const getTrustedDevice = (id: string) => id === peer.peerId ? peer : undefined;
  const sendRpc = vi.fn();
  const node = await setup({ dataDir, fileBaseDir: dataDir, pairedConversationTools: { getTrustedDevice, sendRpc } });
  const rpc = createCliScriptToolsRpcHandler({ context: node.context, getTrustedDevice });
  const call = (name: string, args: Record<string, unknown>, remotePeerId = 'caller') =>
    rpc({
      remotePeerId,
      method: SCRIPT_TOOLS_RPC_METHODS.call,
      parameters: { version: 1, requestId: `request-${name}`, conversationId: 'remote-chat', name, args },
    });
  for (const name of ['wiki-list', 'wiki-create', 'tiddler-list', 'tiddler-read', 'tiddler-put', 'tiddler-patch', 'tiddler-delete']) {
    expect(node.toolRegistry.getTool(name)).toBeTypeOf('function');
  }
  await expect(call('wiki-create', { folder: 'rejected' }, 'stranger')).rejects.toThrow('rpc_permission_denied');
  await expect(call('wiki-list', {})).resolves.toMatchObject({ value: { workspaces: [] } });
  await expect(call('tiddler-list', {})).resolves.toMatchObject({ value: { workspaceId: 'default', count: 0 } });
  expect(existsSync(join(dataDir, 'wikis'))).toBe(false);
  const workspaceId = join(dataDir, 'notes');
  await expect(call('wiki-create', { folder: 'notes' })).resolves.toMatchObject({ value: { workspaceId } });
  await call('tiddler-put', { title: 'Note', text: 'mine' });
  await expect(call('tiddler-read', { title: 'Note' })).resolves.toMatchObject({ value: { workspaceId: 'default', tiddler: { text: 'mine' } } });
  await expect(call('tiddler-read', { title: 'Note', workspaceId })).resolves.toMatchObject({ value: { found: false } });
  expect(sendRpc).not.toHaveBeenCalled();
});

it('uses only this node’s current conversation Wiki for ordinary scoped tools', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cli-wiki-local-'));
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const manager = new TiddlyWikiWikiManager(root, { agentWiki: true });
  const getConversationMeta = vi.fn().mockResolvedValue({ wiki: { nodeId: 'local', workspaceId: 'notes' } });
  const host = createLocalWikiHost(() => manager.getWikiHost('default', 'trusted'), { get: async () => undefined }, 'local', true, undefined, { getConversationMeta });
  const tools = await host.resolveConversationTools('chat');
  const call = (name: string, input: Record<string, unknown>) => tools.find(tool => tool.name === name)!.execute(input, { conversationId: 'chat' });
  await call('wiki-create', { folder: 'notes' });
  await call('tiddler-read', { title: 'Note', workspaceId: 'explicit' });
  expect(getConversationMeta).not.toHaveBeenCalled();
  await call('tiddler-put', { title: 'Note', text: 'mine' });
  expect(getConversationMeta).toHaveBeenCalledWith('chat');
  await expect(call('tiddler-read', { title: 'Note' })).resolves.toMatchObject({ result: { found: true, workspaceId: 'notes' } });
  for (const wiki of [null, { nodeId: 'peer', workspaceId: 'notes' }]) {
    getConversationMeta.mockResolvedValue({ wiki });
    await expect(call('tiddler-read', { title: 'Note' })).resolves.toMatchObject({ result: { found: false, workspaceId: 'default' } });
  }
  expect(existsSync(join(root, 'default'))).toBe(false);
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
  expect(node.toolRegistry.getTool('tiddler-put')).toBeUndefined();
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

it.each(['standalone', 'paired-node'] as const)('reads the default Wiki in a local CLI agent with a real dataDir: %s', async mode => {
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
            const search = await tools.call('tiddler-search', { query: 'Unpublished' });
            const note = await tools.call('tiddler-read', { title: search.tiddlers[0].title });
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
    pairedConversationTools: mode === 'paired-node' ? paired : undefined,
    config: { wikiPath, tools: { blocklist: ['tiddler-recent'] }, defaultModelConfig: { providerId: provider.name, modelId: 'demo' } },
  });
  const resolve = node.context.resolveConversationTools!;
  expect(node.toolRegistry.getTool('wiki-catalog')).toBeUndefined();
  expect(node.toolRegistry.getTool('tiddler-put')).toBeUndefined();
  if (mode === 'paired-node') {
    expect(resolve.executionRoute).toBeUndefined();
    expect(await resolve('chat')).toEqual([]);
    expect(node.toolRegistry.getTool('tiddler-read')).toBeTypeOf('function');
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
  expect(results).toContain('tiddler-read');
  expect(results).toContain('tiddler-search');
  expect(results).toContain('Test instructions');
  expect(results).toContain('Ordinary note');
  expect(results).toContain('Unpublished notes');
  expect(results).not.toContain('knowledge.');
  expect(results).not.toContain('tiddler-recent');
  expect(results).not.toContain('tiddler-put');
  expect(results).not.toContain('wiki-run-action');
});
