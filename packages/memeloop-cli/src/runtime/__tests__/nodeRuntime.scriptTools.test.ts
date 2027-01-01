import {
  type ConversationToolsRpcHost,
  createAgentDeviceRpcClient,
  createConversationToolsRpcHandler,
  getBuiltinPersonas,
  LocalTrustDeviceAuthorizer,
  type PortableLlmRequest,
  type PortableLlmStreamPart,
  ProviderRegistry,
  type TrustedDeviceRecord,
} from 'memeloop';
import { mainConversationSyncStorage } from 'memeloop/device-network/portable';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ToolPermissionConfig } from '../../config.js';
import { createDaemonAgentRpcHandler } from '../../deviceNetwork/daemonAgentRpc.js';
import { SQLiteAgentStorage } from '../../storage/sqliteStorage.js';
import { TerminalSessionManager } from '../../terminal/index.js';
import { createNodeRuntime, type NodeRuntimeOptions } from '../nodeRuntime.js';

const conversationId = 'script-discovery';
const definitionId = 'memeloop:general-assistant';
// On Windows the terminal deadline includes starting the PowerShell Job controller
// and assigning the gated child. Leave time for the rest of the turn after that.
const foregroundTimeoutMs = process.platform === 'win32' ? 15_000 : 5_000;
const foregroundTurnTimeoutMs = foregroundTimeoutMs + 10_000;

// No transport, accounts or network listeners. Exercise the daemon's actual RPC
// authorizer, default MJS, script worker, local tools and terminal manager.
async function setup(
  tools?: ToolPermissionConfig,
  configureTools?: NodeRuntimeOptions['configureTools'],
  policy?: Pick<NodeRuntimeOptions, 'agentToolLoop' | 'toolPolicy' | 'allowBackgroundTasks'>,
  realWiki = false,
) {
  const dataDir = mkdtempSync(join(tmpdir(), 'cli-script-'));
  const terminalManager = new TerminalSessionManager();
  const start = vi.spyOn(terminalManager, 'start');
  const search = vi.fn(async () => [{ title: 'Fixture' }]);
  const owner: TrustedDeviceRecord = {
    peerId: 'owner',
    deviceName: 'Test owner',
    publicKeyMultibase: 'zPublicKey',
    platform: 'desktop',
    trustMode: 'local-pairing',
    createdAt: 1,
  };
  const getTrustedDevice = (id: string) => id === 'owner' ? owner : undefined;
  const list = vi.fn<ConversationToolsRpcHost['list']>(async () => []);
  const ownerHandler = createConversationToolsRpcHandler({
    authorize: async request => request.remotePeerId === 'cli',
    list,
    execute: vi.fn(),
  });
  let source = '';
  const chat = vi.fn(async function*(request: PortableLlmRequest): AsyncGenerator<PortableLlmStreamPart> {
    if (request.messages.at(-1)?.role === 'user') {
      yield { type: 'tool-call', toolCallId: 'script', toolName: 'run-tool-script', input: { source } };
      yield { type: 'finish', finishReason: 'tool-calls' };
    } else {
      yield { type: 'text-delta', id: 'done', text: 'done' };
      yield { type: 'finish', finishReason: 'stop' };
    }
  });
  const provider = { name: 'synthetic', chat };
  const providerRegistry = new ProviderRegistry();
  providerRegistry.register({ ownerId: 'test', kind: 'host' }, provider, {
    models: [{ modelId: 'demo', wireModelId: 'demo', apiMode: 'chat-completions' }],
  });
  const storage = new SQLiteAgentStorage({ filename: ':memory:' });
  const node = await createNodeRuntime({
    storage,
    localNodeId: 'cli',
    fileBaseDir: dataDir,
    projectMemory: '',
    terminalManager,
    ...(realWiki ? { dataDir } : {
      wikiManager: {
        search,
        getTiddler: vi.fn(),
        setTiddler: vi.fn(),
        listTiddlers: vi.fn(),
        listAgentDefinitionsFromWiki: async () => [],
        clearWikiCache: vi.fn(),
      },
    }),
    providerRegistry,
    llmProvider: provider,
    configureTools,
    ...policy,
    config: { tools, defaultModelConfig: { providerId: provider.name, modelId: 'demo' } },
    pairedConversationTools: {
      getTrustedDevice,
      sendRpc: async (peer, method, parameters, options) => {
        expect(peer).toBe(owner.peerId);
        return ownerHandler({ remotePeerId: 'cli', method, parameters, signal: options?.signal });
      },
    },
  });
  onTestFinished(async () => {
    for (const session of await terminalManager.list()) await terminalManager.cancel(session.sessionId);
    await node.stop();
    storage.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const handler = createDaemonAgentRpcHandler(node.context, new LocalTrustDeviceAuthorizer({ getTrustedDevice }), {
    runtime: node.runtime,
    storage,
    localNodeId: 'cli',
    scheduledTaskHandler: vi.fn(),
  });
  const client = (remotePeerId: string) =>
    createAgentDeviceRpcClient({
      peerId: 'cli',
      sendRpc: (_peerId, method, parameters) => handler({ remotePeerId, method, parameters }),
    });
  await client('owner').createAgent({ conversationId, definitionId });
  let turn = 0;
  const send = (peer: string, script: string) => {
    source = script;
    turn += 1;
    return client(peer).send({ conversationId, requestId: `request-${turn}`, turnId: `turn-${turn}`, message: 'test' });
  };
  const run = async (script: string, timeout = 15_000) => {
    const { runId } = await send('owner', script);
    const status = await vi.waitUntil(async () => {
      const current = await node.runtime.getRunStatus(runId);
      return current?.state === 'completed' || current?.state === 'failed' ? current : undefined;
    }, { timeout });
    expect(status.state, JSON.stringify(status.error)).toBe('completed');
    const page = await node.storage.getFullContentMessagePage(conversationId, { limit: 32, maxBytes: 128 * 1024 });
    if (page.reset) throw new Error('Unexpected reset');
    return page.items.filter(message => message.turnId === `turn-${turn}`).flatMap(message => message.parts).filter(part => part.type === 'tool-result');
  };
  const command = JSON.stringify({
    command: process.execPath,
    background: false,
    args: ['-e', 'process.stdout.write(process.env.CLI_SCRIPT_MARKER)'],
    env: { CLI_SCRIPT_MARKER: 'cli-ok' },
    cwd: dataDir,
    timeoutMs: foregroundTimeoutMs,
  });
  return { dataDir, command, send, run, start, chat, search, owner, list, terminalManager, storage, runtime: node.runtime, definitions: node.agentDefinitions };
}

describe('CLI script execution', () => {
  it('returns terminal-list as script data even when optional session fields are absent', async () => {
    const { run, command } = await setup();
    const results = await run(
      `export default async ({ tools }) => {
      await tools.call('terminal-start', ${command});
      const {sessions} = await tools.call('terminal-list', {});
      return sessions.map(({status,exitCode}) => ({status,exitCode}));
    }`,
      foregroundTurnTimeoutMs,
    );
    expect(results.find(row => row.toolName === 'terminal-list')).toMatchObject({ isError: false });
    expect(results.find(row => row.toolCallId === 'script')).toMatchObject({ payload: [{ status: 'exited', exitCode: 0 }] });
  }, foregroundTurnTimeoutMs);

  it('discovers, creates and switches project resources between actual script turns without touching the default Wiki', async () => {
    const { dataDir, run } = await setup(undefined, undefined, undefined, true);
    const folder = join(dataDir, 'project');
    mkdirSync(folder);
    const wiki = join(folder, '.memeloop', 'wiki');
    const step = async (body: string) => {
      const results = await run(`export default async ({tools}) => {${body}}`);
      const outer = results.find(row => row.toolCallId === 'script');
      expect(outer, JSON.stringify(results)).toMatchObject({ isError: false });
      return outer?.payload;
    };
    expect(
      await step(`
      const initial = await tools.call('conversation-get', {});
      const listing = await tools.call('folder-list', {});
      const empty = await tools.call('tiddler-list', {});
      await tools.call('conversation-update', {folder: 'project'});
      const created = await tools.call('wiki-create', {folder: '.memeloop/wiki'});
      await tools.call('conversation-update', {wiki: created.workspaceId});
      return {initial, listing, empty, created};
    `),
    ).toMatchObject({
      initial: { folder: null, wiki: null, defaults: { folder: dataDir, wiki: 'default' } },
      listing: { path: dataDir },
      empty: { tiddlers: [] },
      created: { workspaceId: wiki },
    });
    expect(
      await step(`
      const project = await tools.call('conversation-get', {});
      const list = await tools.call('wiki-list', {});
      await tools.call('tiddler-put', {title: 'Project', text: 'Only here'});
      const note = await tools.call('tiddler-read', {title: 'Project'});
      await tools.call('conversation-update', {folder: null, wiki: null});
      return {project, list, note};
    `),
    ).toMatchObject({
      project: { folder, wiki },
      list: { workspaces: [{ workspaceId: wiki }] },
      note: { workspaceId: wiki, tiddler: { text: 'Only here' } },
    });
    expect(
      await step(`
      return {env: await tools.call('conversation-get', {}), note: await tools.call('tiddler-read', {title: 'Project'})};
    `),
    ).toMatchObject({ env: { folder: null, wiki: null }, note: { found: false } });
    expect(readFileSync(join(wiki, 'tiddlers', 'Project.tid'), 'utf8')).toContain('Only here');
    expect(existsSync(join(dataDir, 'wikis', 'default'))).toBe(false);
  }, 30_000);

  it('publishes an artifact from the default script using source MIME and only authorizes the active chat', async () => {
    const { dataDir, run, storage, chat } = await setup();
    const bytes = Buffer.from('<p>local-artifact-bytes</p>');
    writeFileSync(join(dataDir, 'report.HTML'), bytes);
    const results = await run(`export default async ({ tools }) => {
      const name = 'artifact-submit';
      await tools.describe(name);
      await tools.call(name, { path: 'report.HTML', filename: 'download.txt', caption: 'Report' });
      return 'published';
    }`);
    expect(chat.mock.calls[0][0].tools?.map(tool => tool.name)).toEqual(['run-tool-script']);
    expect(results.find(row => row.toolCallId === 'script'), JSON.stringify(results)).toMatchObject({ isError: false, result: 'published' });
    const page = await storage.getFullContentMessagePage(conversationId, { limit: 32, maxBytes: 128 * 1024 });
    if (page.reset) throw new Error('Unexpected reset');
    const messages = page.items.filter(m => m.role === 'assistant' && m.parts.some(p => p.type === 'attachment'));
    expect(messages).toHaveLength(1);
    const part = messages[0].parts.find(p => p.type === 'attachment')!;
    expect(messages[0].content).toBe('Report');
    expect(part.attachment).toMatchObject({ filename: 'download.txt', mimeType: 'text/html', size: bytes.length });
    const { contentHash } = part.attachment;
    expect(await storage.conversationReferencesAttachment(conversationId, contentHash)).toBe(true);
    expect(await storage.conversationReferencesAttachment('other', contentHash)).toBe(false);
    expect(await storage.readAttachmentData(contentHash)).toEqual(new Uint8Array(bytes));
    expect(JSON.stringify(results)).not.toContain('local-artifact-bytes');
  });

  it.each(['host', 'conversation', 'agent', 'approval', 'policy', 'revoked', 'submit-disabled'])('rejects script artifact import before reading: %s', async scope => {
    const { dataDir, run, storage, owner, chat } = await setup(
      scope === 'host' ? { blocklist: ['file-read'] } : scope === 'submit-disabled' ? { blocklist: ['artifact-submit'] } : undefined,
      undefined,
      scope === 'agent'
        ? { agentToolLoop: { toolPermissions: { perAgent: { [definitionId]: { rules: [{ pattern: 'file-*', action: 'deny' }] } } } } }
        : scope === 'approval'
        ? { agentToolLoop: { toolPermissions: { rules: [{ pattern: 'file-read', action: 'ask' }] } } }
        : scope === 'policy'
        ? { toolPolicy: { admission: { defaultAction: 'allow', rules: [{ toolPattern: 'file-read', effects: ['read'], action: 'deny' }] } } }
        : undefined,
    );
    writeFileSync(join(dataDir, 'report.md'), 'private');
    const read = vi.spyOn(storage, 'importAttachmentFromPath');
    if (scope === 'conversation') {
      await storage.appendLocalEvent({
        kind: 'metadataPatch',
        conversationId,
        eventId: 'metadata:disable-read',
        originNodeId: 'cli',
        timestamp: Date.now(),
        patch: { disabledTools: ['file-read'] },
      });
    }
    if (scope === 'revoked') {
      const original = chat.getMockImplementation()!;
      chat.mockImplementationOnce(request => {
        owner.revokedAt = Date.now();
        return original(request);
      });
    }
    const results = await run(`export default async ({ tools }) => {
      const [attempt] = await Promise.allSettled([tools.call('artifact-submit', { path: 'report.md' })]);
      return attempt.status;
    }`);
    expect(results.find(row => row.toolCallId === 'script'), JSON.stringify(results)).toMatchObject({ isError: false, result: 'rejected' });
    expect(read).not.toHaveBeenCalled();
  });

  it('rejects escaped and missing artifact paths without disclosing host paths', async () => {
    const { dataDir, run } = await setup();
    const results = await run(`export default async ({ tools }) => {
      const attempts = await Promise.allSettled(['../escaped.txt', 'missing.txt'].map(path => tools.call('artifact-submit', { path })));
      return attempts.map(attempt => attempt.status);
    }`);
    expect(results.find(row => row.toolCallId === 'script')).toMatchObject({ payload: ['rejected', 'rejected'] });
    expect(results.map(row => row.result).join()).not.toContain(dataDir);
  });

  it('propagates cancellation of a managed script to an ongoing artifact import', async () => {
    const { storage, runtime, send, dataDir } = await setup();
    writeFileSync(join(dataDir, 'report.md'), 'private');
    const original = storage.importAttachmentFromPath.bind(storage);
    let release!: () => void;
    const pause = new Promise<void>(resolve => {
      release = resolve;
    });
    const read = vi.spyOn(storage, 'importAttachmentFromPath').mockImplementationOnce(async (path, options) => {
      await pause;
      return original(path, options);
    });
    const { runId } = await send('owner', `export default ({tools}) => tools.call('artifact-submit', {path: 'report.md'})`);
    try {
      const signal = await vi.waitUntil(() => read.mock.calls[0]?.[1].signal, { timeout: 10_000 });
      expect(signal.aborted).toBe(false);
      expect(await runtime.cancelRun(runId)).toBe(true);
      await vi.waitFor(() => {
        expect(signal.aborted).toBe(true);
      });
    } finally {
      release();
    }
    await expect(read.mock.results[0].value).rejects.toThrow();
  });

  it('applies synced tool-only patches to an existing paired conversation without clearing host denials', async () => {
    const { storage, run, command, search, start } = await setup({ blocklist: ['terminal-start'] });
    const owner = new SQLiteAgentStorage({ filename: ':memory:' });
    onTestFinished(() => {
      owner.close();
    });
    const initial = await storage.getConversationEventPage(conversationId, { direction: 'forward', limit: 32 });
    await owner.insertEventsIfAbsent(initial.items);
    const incoming = mainConversationSyncStorage(storage);
    const outgoing = mainConversationSyncStorage(owner);
    const select = async (eventId: string, disabledTools: string[]) => {
      await owner.appendLocalEvent({
        kind: 'metadataPatch',
        conversationId,
        eventId,
        originNodeId: 'owner',
        timestamp: Date.now(),
        patch: {
          disabledTools,
          instanceDelta: { modelConfig: { providerId: 'owner-only', modelId: 'private' } },
          sourceChannel: { channelId: 'private', platform: 'chat', imUserId: 'owner' },
        },
      });
      const page = await outgoing.getConversationEventPage(conversationId, { direction: 'forward', limit: 32 });
      const event = page.items.find(item => item.eventId === eventId);
      if (event?.kind !== 'metadataPatch') throw new Error('Expected a metadata patch');
      expect(event.patch).toEqual({ disabledTools });
      await incoming.insertEventsIfAbsent([event]);
    };
    const check = async (enabled: boolean) => {
      const result = await run(`export default async ({tools}) => {
        const groups = await Promise.all((await tools.tree()).map(({root}) => tools.tree(root, {limit: 100})));
        const names = groups.flat().map(tool => tool.name);
        const [wiki, terminal] = await Promise.allSettled([
          tools.call('tiddler-search', { query: 'Fixture' }),
          tools.call('terminal-start', ${command})
        ]);
        return { visible: names.includes('tiddler-search'), wiki: wiki.status,
          terminalVisible: names.includes('terminal-start'), terminal: terminal.status };
      }`);
      expect(result.find(row => row.toolCallId === 'script'), JSON.stringify(result)).toMatchObject({
        isError: false,
        payload: { visible: enabled, wiki: enabled ? 'fulfilled' : 'rejected', terminalVisible: false, terminal: 'rejected' },
      });
      expect(start).not.toHaveBeenCalled();
    };
    await check(true);
    await select('disable', ['tiddler-search']);
    await check(false);
    expect(search).toHaveBeenCalledOnce();
    const instanceDelta = { toolPolicy: { disabledTools: ['tiddler-search'] }, workflowInputs: { note: 'host-only' } };
    await storage.appendLocalEvent({
      kind: 'metadataPatch',
      conversationId,
      eventId: 'local-policy',
      originNodeId: 'cli',
      timestamp: Date.now(),
      patch: { instanceDelta },
    });
    await select('clear', []);
    await check(false);
    expect(search).toHaveBeenCalledOnce();
    expect(await storage.getConversationMeta(conversationId)).toMatchObject({ disabledTools: [], instanceDelta });
    expect(await storage.getConversationMeta(conversationId)).not.toHaveProperty('sourceChannel');
    await storage.appendLocalEvent({
      kind: 'metadataPatch',
      conversationId,
      eventId: 'clear-local',
      originNodeId: 'cli',
      timestamp: Date.now(),
      patch: { instanceDelta: {} },
    });
    await check(true);
    expect(search).toHaveBeenCalledTimes(2);
  });

  it('names only the current conversation through a script child and protects a same-text manual title', async () => {
    const { storage, run, chat } = await setup();
    const current = await storage.getConversationMeta(conversationId);
    await storage.appendLocalEvent({
      kind: 'metadataPatch',
      conversationId,
      eventId: 'metadata:title:manual',
      originNodeId: 'cli',
      timestamp: Date.now(),
      patch: { title: current!.title },
    });
    const results = await run(`export default async ({ tools }) => {
      const name = 'conversation-update';
      const descriptor = await tools.describe(name);
      const invalid = await Promise.allSettled([
        tools.call(name, { conversationId: 'other', title: 'escape' }),
        tools.call(name, {}),
        tools.call(name, { shortName: '  ' })
      ]);
      const result = await tools.call(name, { title: 'ignored', shortName: '  「Astra」  ' });
      return { fields: Object.keys(descriptor.parameters.properties).sort(), invalid: invalid.map(item => item.status), result: JSON.parse(result) };
    }`);
    expect(results.find(row => row.toolCallId === 'script'), JSON.stringify(results)).toMatchObject({
      isError: false,
      payload: {
        fields: ['folder', 'resources', 'shortName', 'title', 'wiki'],
        invalid: ['rejected', 'rejected', 'rejected'],
        result: { updated: { shortName: 'Astra' }, protectedFields: ['title'] },
      },
    });
    expect(chat.mock.calls[0][0].tools?.map(tool => tool.name)).toEqual(['run-tool-script']);
    expect(await storage.getConversationMeta(conversationId)).toMatchObject({ title: current!.title, shortName: 'Astra' });
    expect(await storage.getConversationMeta('other')).toBeNull();
  });

  it.each(['host', 'conversation'])('hides naming disabled by the %s and rejects an explicit script call', async scope => {
    const disabledTools = ['conversation-update'];
    const { run, storage } = await setup(scope === 'host' ? { blocklist: disabledTools } : undefined);
    if (scope === 'conversation') {
      await storage.appendLocalEvent({
        kind: 'metadataPatch',
        conversationId,
        eventId: 'metadata:settings:disable-naming',
        originNodeId: 'cli',
        timestamp: Date.now(),
        patch: { instanceDelta: { toolPolicy: { disabledTools } } },
      });
    }
    const results = await run(`export default async ({ tools }) => {
      const name = 'conversation-update';
      const [call] = await Promise.allSettled([tools.call(name, {shortName: 'blocked'})]);
      return { matches: (await tools.search(name)).items, status: call.status };
    }`);
    expect(results.find(row => row.toolCallId === 'script')).toMatchObject({ payload: { matches: [], status: 'rejected' } });
    expect((await storage.getConversationMeta(conversationId))?.shortName).toBeUndefined();
  });

  it('keeps implicit CLI and paired tool definitions out of the initial and follow-up provider requests', async () => {
    const { list, run, chat } = await setup();
    const paired = {
      name: 'ownerInspect',
      description: 'paired-description-marker',
      guide: 'paired-guide-marker',
      revision: 'owner:v1',
      parameters: { type: 'object', properties: { pairedSchemaMarker: { type: 'string' } } },
    };
    list.mockResolvedValue([paired]);
    // Return only facts about discovery, not the catalog, so even the second
    // provider request must be free of the workspace-specific names and schema.
    const results = await run(`export default async ({tools}) => {
      const [brief] = (await tools.search('owner')).items;
      const details = await tools.describe(brief.name);
      return {briefOnly: !brief.parameters, fields: Object.keys(details.parameters.properties).length,
        hasGuide: details.description.length > brief.description.length};
    }`);
    expect(results.find(row => row.toolCallId === 'script')).toMatchObject({
      isError: false,
      payload: { briefOnly: true, fields: 1, hasGuide: true },
    });
    expect(chat).toHaveBeenCalledTimes(2);
    for (const [request] of chat.mock.calls) {
      expect(request.tools?.map(tool => tool.name)).toEqual(['run-tool-script']);
      for (const key of ['executionTools', 'scriptTools', 'acceptsCall']) expect(request).not.toHaveProperty(key);
      const wire = JSON.stringify(request);
      for (const marker of [paired.name, paired.description, paired.guide, 'pairedSchemaMarker', 'terminal-start', 'tiddler-search', 'file-write']) {
        expect(wire).not.toContain(marker);
      }
    }
  });

  it('rejects a known but ungranted host tool both directly and inside the top-level script', async () => {
    const internal = vi.fn(async () => 'private');
    const { chat, run } = await setup(undefined, registry => {
      registry.registerTool('internalProbe', internal, { type: 'object', properties: {}, additionalProperties: false });
    });
    const original = chat.getMockImplementation()!;
    chat.mockImplementationOnce(async function*(request) {
      yield { type: 'tool-call', toolCallId: 'direct', toolName: 'internalProbe', input: {} } as const;
      yield* original(request);
    });
    const results = await run(`export default async ({tools}) => {
      const matches = (await tools.search('internalProbe')).items;
      const attempts = await Promise.allSettled([tools.describe('internalProbe'), tools.call('internalProbe', {})]);
      return {matches, states: attempts.map(attempt => attempt.status)};
    }`);
    expect(chat.mock.calls[0][0].tools?.map(tool => tool.name)).toEqual(['run-tool-script']);
    expect(results.find(row => row.toolCallId === 'direct')).toMatchObject({ isError: true });
    expect(results.find(row => row.toolCallId === 'script')).toMatchObject({
      isError: false,
      payload: { matches: [], states: ['rejected', 'rejected'] },
    });
    expect(internal).not.toHaveBeenCalled();
  });

  it('waits for the process in one-shot hosts and refuses explicit background work without starting it', async () => {
    const { run, dataDir, storage, start } = await setup(undefined, undefined, { allowBackgroundTasks: false });
    const command = { command: process.execPath, args: ['-e', 'setTimeout(() => console.log("foreground-ok"), 50)'], cwd: dataDir };
    const results = await run(`export default async ({tools}) => {
      const command = ${JSON.stringify(command)};
      const schema = (await tools.describe('terminal-start')).parameters;
      const output = await tools.call('terminal-start', command);
      const [attempt] = await Promise.allSettled([tools.call('terminal-start', {...command, background: true})]);
      return { output, background: schema.properties.background, attempt: attempt.status };
    }`);
    expect(results.find(row => row.toolCallId === 'script')).toMatchObject({
      isError: false,
      payload: {
        output: {
          done: true,
          exitCode: 0,
          stdout: expect.stringContaining('foreground-ok'),
          summary: expect.stringContaining('exitCode: 0\n---\nforeground-ok'),
        },
        background: { default: false, enum: [false] },
        attempt: 'rejected',
      },
    });
    expect(start).toHaveBeenCalledOnce();
    expect(start.mock.calls[0][0]).toMatchObject({ mode: 'await' });
    expect((await storage.backgroundTaskStore.load(conversationId))?.tasks ?? []).toEqual([]);
  });

  it('returns the managed terminal receipt directly to MJS so receipt.taskId identifies the accepted job', async () => {
    const { run, dataDir, storage, start } = await setup();
    const command = { command: process.execPath, args: ['-e', 'console.log("background-ok")'], cwd: dataDir };
    const results = await run(`export default async ({tools}) => {
      const receipt = await tools.call('terminal-start', ${JSON.stringify(command)});
      if (typeof receipt.taskId !== 'string') throw new Error('Expected a terminal receipt object');
      return { taskId: receipt.taskId, kind: receipt.kind, revision: receipt.revision };
    }`);
    const task = (await storage.backgroundTaskStore.load(conversationId))?.tasks.find(item => item.kind === 'terminal');
    expect(task?.taskId).toBeTruthy();
    expect(results.find(row => row.toolCallId === 'script'), JSON.stringify(results)).toMatchObject({
      isError: false,
      payload: { taskId: task?.taskId, kind: 'terminal', revision: expect.any(Number) },
    });
    await vi.waitFor(async () => {
      const completed = (await storage.backgroundTaskStore.load(conversationId))?.tasks.find(item => item.taskId === task?.taskId);
      expect(completed).toMatchObject({ state: 'finished', exitCode: 0, result: { summary: expect.stringContaining('background-ok') } });
    }, { timeout: 15_000 });
    expect(start).toHaveBeenCalledOnce();
  });

  it('discovers and calls real CLI tools without adding them to the agent profile or native prompt', async () => {
    const { dataDir, command, run, start, chat, search } = await setup();
    const results = await run(
      `export default async ({ tools }) => {
      const groups = await Promise.all((await tools.tree()).map(({root}) => tools.tree(root, {limit: 100})));
      const names = groups.flat().map(tool => tool.name);
      const schema = (await tools.describe('terminal-start')).parameters;
      await tools.call('terminal-start', ${command});
      await tools.call('file-write', {path: 'fixture.txt', content: 'isolated'});
      await tools.call('tiddler-search', {query: 'Fixture'});
      const retired = ['summary', 'terminal.execute', 'bash', 'read_file', 'write_file', 'edit_file'];
      return {names, required: schema.required, retired: names.filter(name => retired.includes(name))};
    }`,
      foregroundTurnTimeoutMs,
    );
    expect(chat.mock.calls[0][0].tools?.map(tool => tool.name)).toEqual(['run-tool-script']);
    expect(results.find(row => row.toolCallId === 'script'), JSON.stringify(results)).toMatchObject({
      isError: false,
      payload: {
        names: expect.arrayContaining(['terminal-start', 'file-read', 'file-write', 'file-edit', 'tiddler-search']),
        required: ['command'],
        retired: [],
      },
    });
    expect(start).toHaveBeenCalledOnce();
    const terminal = results.find(row => row.toolName === 'terminal-start');
    expect(terminal).toMatchObject({
      isError: false,
      payload: { sessionId: expect.any(String), done: true, status: 'exited', exitCode: 0, stdout: 'cli-ok', summary: expect.stringContaining('exitCode: 0\n---\ncli-ok') },
    });
    const { sessionId } = terminal!.payload as { sessionId: string };
    expect(terminal!.payload).toMatchObject({ detailRef: `terminal:${sessionId}`, terminalConversationId: `terminal:${sessionId}` });
    expect(readFileSync(join(dataDir, 'fixture.txt'), 'utf8')).toBe('isolated');
    expect(search).toHaveBeenCalledWith('default', 'Fixture');
  });

  it('delivers readable matches or a structured search page through the same script bridge as file-read', async () => {
    const { dataDir, run } = await setup();
    writeFileSync(join(dataDir, 'note.txt'), 'first\nhit-1 hit-2\n');
    writeFileSync(join(dataDir, 'ignore.log'), 'hit-3');
    const results = await run(`export default async ({ tools }) => {
      const query = { pattern: 'hit-[0-9]', include: '*.txt', onlyMatching: true };
      const display = await tools.call('file-search', { ...query, maxMatches: 1 });
      const page = await tools.call('file-search', { ...query, format: 'json', maxMatches: 2 });
      return { display, matches: page.matches, count: page.count, path: page.path, pattern: page.pattern };
    }`);
    expect(results.find(row => row.toolCallId === 'script')).toMatchObject({
      isError: false,
      payload: {
        display: expect.stringMatching(/^Found 1 matches.*\n.*note\.txt:2:hit-1$/u),
        path: '.',
        matches: [expect.stringMatching(/note\.txt:2:hit-1$/u), expect.stringMatching(/note\.txt:2:hit-2$/u)],
        count: 2,
        pattern: 'hit-[0-9]',
      },
    });
  });

  it('passes a numbered file page and its edit anchor through the managed script bridge', async () => {
    const { dataDir, run } = await setup();
    writeFileSync(join(dataDir, 'page.txt'), 'first\nsecond\n');
    const results = await run(`export default async ({ tools }) => {
      const path = 'page.txt';
      const reference = await tools.call('file-read', { path, mode: 'reference', format: 'json' });
      if (reference.anchor || reference.content) throw new Error('Reference unexpectedly exposed content or an anchor');
      const page = await tools.call('file-read', { path, offset: 1, limit: 1, format: 'json' });
      if (typeof page !== 'object') throw new Error('Expected file-read page, received ' + typeof page);
      const edit = await tools.call('file-edit', { anchor: page.anchor, edits: [{at: page.startLine, text: 'updated'}] });
      const display = await tools.call('file-read', { path });
      return { content: page.content, anchor: page.anchor, uri: reference.fileUri, edited: edit.ok && edit.anchor !== page.anchor, display };
    }`);
    expect(results.find(row => row.toolCallId === 'script'), JSON.stringify(results)).toMatchObject({
      isError: false,
      payload: {
        content: 'second\n',
        anchor: expect.stringMatching(/^page\.txt#[0-9A-F]{8}$/u),
        uri: 'memeloop://node/cli/file/page.txt',
        edited: true,
        display: expect.stringContaining('1:first\n2:updated\n'),
      },
    });
    expect(readFileSync(join(dataDir, 'page.txt'), 'utf8')).toBe('first\nupdated\n');
  });

  it('can call a known terminal name without a native selection on the general Persona', async () => {
    const identity = getBuiltinPersonas().find(persona => persona.id === definitionId)!;
    expect(identity).not.toHaveProperty('toolPolicy');
    const { command, run, start, chat, definitions } = await setup();
    expect(definitions.find(definition => definition.id === definitionId)).toStrictEqual(identity);
    const results = await run(`export default ({tools}) => tools.call('terminal-start', ${command})`, foregroundTurnTimeoutMs);
    expect(chat.mock.calls[0][0].tools?.map(tool => tool.name)).toEqual(['run-tool-script']);
    expect(results.find(row => row.toolCallId === 'script')).toMatchObject({
      isError: false,
      payload: { exitCode: 0, stdout: 'cli-ok', summary: expect.stringContaining('exitCode: 0\n---\ncli-ok') },
    });
    expect(start).toHaveBeenCalledOnce();
  });

  it.each([
    { revokedAt: 0 },
    { trustMode: 'cloud-account' },
    { peerId: 'different-peer' },
    { locallyUnpaired: true },
  ])('rejects strangers before a run and rechecks pairing after discovery: %j', async change => {
    const { chat, command, send, run, start, owner } = await setup();
    await expect(send('stranger', '')).rejects.toThrow('rpc_permission_denied');
    expect(chat).not.toHaveBeenCalled();
    const original = chat.getMockImplementation()!;
    chat.mockImplementationOnce(request => {
      Object.assign(owner, change);
      return original(request);
    });
    const results = await run(`export default ({tools}) => tools.call('terminal-start', ${command})`);
    expect(results.find(row => row.toolName === 'terminal-start')).toMatchObject({ isError: true, result: expect.stringContaining('trusted paired requester') });
    expect(start).not.toHaveBeenCalled();
  });

  it('honours a block on the script entry point even for a known-name call', async () => {
    const { command, run, start, chat } = await setup({ blocklist: ['run-tool-script'] });
    const results = await run(`export default ({tools}) => tools.call('terminal-start', ${command})`);
    expect(chat.mock.calls[0][0].tools?.map(tool => tool.name) ?? []).not.toContain('run-tool-script');
    expect(results.find(row => row.toolName === 'run-tool-script')).toMatchObject({ isError: true });
    expect(start).not.toHaveBeenCalled();
  });

  it('stops the owned process when its managed script run is cancelled', async () => {
    const { dataDir, send, terminalManager, runtime } = await setup();
    const command = { command: process.execPath, cwd: dataDir, args: ['-e', 'setTimeout(() => {}, 10000)'], background: false };
    const { runId } = await send('owner', `export default ({tools}) => tools.call('terminal-start', ${JSON.stringify(command)})`);
    const session = await vi.waitUntil(async () => (await terminalManager.list())[0], { timeout: 10_000 });
    expect(session.status).toBe('running');
    expect(await runtime.cancelRun(runId)).toBe(true);
    await vi.waitFor(() => {
      expect(terminalManager.get(session.sessionId)?.status).toBe('killed');
    }, { timeout: 2000 });
  });

  it('cannot list or call denied tools by known name, or execute invalid arguments', async () => {
    const { run, start, search } = await setup({
      allowlist: ['run-tool-script', 'terminal-list', 'terminal-start'],
      blocklist: ['terminal-list'],
    });
    const results = await run(`export default async ({tools}) => {
      const groups = await Promise.all((await tools.tree()).map(({root}) => tools.tree(root, {limit: 100})));
      const names = groups.flat().map(tool => tool.name).sort();
      const blocked = (await tools.search('terminal-list')).items;
      const calls = await Promise.allSettled([
        tools.describe('terminal-list'),
        tools.call('terminal-list', {}),
        tools.call('tiddler-search', {query: 'Fixture'}),
        tools.call('terminal-start', {command: 'node', args: [42]})
      ]);
      return { names, blocked, states: calls.map(call => call.status) };
    }`);
    expect(results.find(row => row.toolCallId === 'script'), JSON.stringify(results)).toMatchObject({
      isError: false,
      payload: { names: ['run-tool-script', 'terminal-start'], blocked: [], states: ['rejected', 'rejected', 'rejected', 'rejected'] },
    });
    expect(results.find(row => row.toolName === 'terminal-start')).toMatchObject({ isError: true, result: expect.stringContaining('Invalid arguments') });
    expect(start).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });
});
