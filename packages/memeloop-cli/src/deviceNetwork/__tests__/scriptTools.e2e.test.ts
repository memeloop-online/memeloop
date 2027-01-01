import { createDeviceIdentity, Libp2pDeviceNetworkService } from '@memeloop/libp2p';
import { type ILLMProvider, ProviderRegistry, type ToolInvocationContext } from 'memeloop';
import { createPairedConversationToolsBridge, createPairedScriptDevices, SCRIPT_TOOLS_RPC_REGISTRATIONS } from 'memeloop/device-network';
import { runScript } from 'memeloop/scripts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createCliAgentRunner } from '../../chat/types.js';
import { createNodeRuntime } from '../../runtime/nodeRuntime.js';
import { SQLiteAgentStorage } from '../../storage/sqliteStorage.js';
import { TerminalSessionManager } from '../../terminal/index.js';
import { createCliDeviceRpcRouter } from '../index.js';
import { createCliScriptToolsRpcHandler } from '../scriptTools.js';
import { FileDeviceTrustStore } from '../trustStore.js';

it.each(['default', 'restricted'])('executes script tools over a local pairing (%s policy) and propagates cancellation', async mode => {
  const directory = mkdtempSync(join(tmpdir(), 'script-device-'));
  const [local, remote] = await Promise.all([createDeviceIdentity('cli', 'Initiator'), createDeviceIdentity('cli', 'Receiver')]);
  const transport = {
    enableMdns: false,
    enableCircuitRelay: false,
    listen: { addresses: ['/ip4/127.0.0.1/tcp/0'] },
  };
  const source = new Libp2pDeviceNetworkService({
    ...transport,
    identity: local,
    trustStore: new FileDeviceTrustStore(join(directory, 'a.json')),
    rpcMethods: SCRIPT_TOOLS_RPC_REGISTRATIONS,
  });
  const targetStore = new FileDeviceTrustStore(join(directory, 'b.json'));
  const storage = new SQLiteAgentStorage({ filename: ':memory:' });
  const targetStorage = new SQLiteAgentStorage({ filename: ':memory:' });
  onTestFinished(() => {
    storage.close();
    targetStorage.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const blocked = vi.fn();
  let pendingSignal: AbortSignal | undefined;
  const slow = vi.fn(async (_args: unknown, invocation: ToolInvocationContext) => {
    pendingSignal = invocation.signal;
    await new Promise<void>(resolve => {
      invocation.signal!.addEventListener('abort', () => {
        resolve();
      }, { once: true });
    });
    return 'stopped';
  });
  const denied = ['blocked', 'not-shared', 'unapproved', 'sender-off', 'receiver-off', 'outside-list'];
  const tools = mode === 'default' ? undefined : { allowlist: ['file-read', 'slow', ...denied.filter(id => id !== 'outside-list')], blocklist: ['not-shared'] };
  const receiver = await createNodeRuntime({
    storage: targetStorage,
    localNodeId: remote.peerId,
    includeVscodeCli: false,
    fileBaseDir: directory,
    wikiBasePath: mode === 'default' ? join(directory, 'wikis') : undefined,
    terminalManager: new TerminalSessionManager(),
    llmProvider: { name: 'unused', chat: async () => 'unused' },
    modelGateway: { enabled: false, routeLoops: false },
    pairedConversationTools: createPairedConversationToolsBridge({ getTrustedDevice: id => target.getTrustedDevice(id), sendRpc: vi.fn() }),
    config: { tools },
    configureTools(registry) {
      for (const name of [...denied, 'slow']) {
        registry.registerTool(name, name === 'slow' ? slow : blocked, { type: 'object' });
        if (name !== 'unapproved') registry.setToolScriptAccess(name, true);
      }
    },
  });
  onTestFinished(() => receiver.stop());
  const project = join(directory, 'selected-project');
  mkdirSync(join(project, 'child-folder'), { recursive: true });
  if (mode === 'default') await receiver.wikiManager!.createWiki!('notes');
  await createCliAgentRunner(receiver, 'chat');
  await targetStorage.appendLocalEvent({
    kind: 'metadataPatch',
    conversationId: 'chat',
    eventId: 'settings',
    originNodeId: remote.peerId,
    timestamp: Date.now(),
    patch: {
      folder: { nodeId: remote.peerId, path: project },
      ...(mode === 'default' ? { wiki: { nodeId: remote.peerId, workspaceId: 'notes' } } : { disabledTools: ['receiver-off'] }),
    },
  });
  const rpc = createCliScriptToolsRpcHandler({ context: receiver.context, getTrustedDevice: id => target.getTrustedDevice(id), tools });
  const fallback = vi.fn();
  const target: Libp2pDeviceNetworkService = new Libp2pDeviceNetworkService({
    ...transport,
    identity: remote,
    trustStore: targetStore,
    ...createCliDeviceRpcRouter({ scriptToolsRpc: rpc, rpcHandler: fallback }),
  });
  const pairedConversationTools = createPairedConversationToolsBridge({
    getTrustedDevice: id => source.getTrustedDevice(id),
    sendRpc: (...args) => source.sendRpc(...args),
  });
  const scriptDevices = createPairedScriptDevices({
    ...pairedConversationTools,
    localNodeId: local.peerId,
    listDevices: () => source.listDevices(),
  });
  const chat = vi.fn<ILLMProvider['chat']>(async function*(request) {
    if (request.messages.at(-1)?.role === 'user') {
      const source = mode === 'default'
        ? `export default async ({tools}) => {
        const peer = (await tools.devices()).find(device => !device.local);
        const remote = tools.on(peer.nodeId);
        const folder = await remote.call('folder-list');
        const wikis = await remote.call('wiki-list');
        const terminal = await remote.call('terminal-start', {
          command:${JSON.stringify(process.execPath)}, args:['-e','console.log("remote-terminal:" + process.cwd())'], background:false
        });
        const resources = await remote.call('conversation-get');
        if (resources.conversationId !== 'chat' || resources.wiki !== 'notes' || !wikis.workspaces.some(w => w.workspaceId === 'notes')) throw Error('bad conversation');
        await remote.call('conversation-update', {wiki: null});
        return [folder.folders, wikis.workspaces, terminal];
      }`
        : `export default async ({tools}) => {
        const peer = (await tools.devices()).find(device => !device.local);
        const remote = tools.on(peer.nodeId);
        const roots = await remote.tree();
        const files = await remote.tree('file');
        const hits = await remote.search('file-read');
        const schema = await remote.describe('file-read');
        const hidden = ${JSON.stringify(denied)};
        const denied = await Promise.allSettled(hidden.flatMap(id => [remote.call(id), remote.describe(id)]));
        const catalog = (await Promise.all(roots.map(({root}) => remote.tree(root)))).flat();
        if (denied.some(item => item.status !== 'rejected') || catalog.some(tool => hidden.includes(tool.name)) ||
          !roots.some(x=>x.root==='file') || files.length!==1 || hits.items[0].name!==schema.name || !schema.parameters) throw Error('bad directory');
        return remote.call('file-read', {path:'proof.txt', format:'json'});
      }`;
      yield { type: 'tool-call', toolName: 'run-tool-script', toolCallId: 'test-script', input: { source } };
      yield { type: 'finish', finishReason: 'tool-calls' };
    } else {
      yield { type: 'text-delta', id: 'answer', text: 'Done' };
      yield { type: 'finish', finishReason: 'stop' };
    }
  });
  const provider = { name: 'demo', chat };
  const providerRegistry = new ProviderRegistry();
  providerRegistry.register({ ownerId: 'test', kind: 'host' }, provider, { models: [{ modelId: 'demo', wireModelId: 'demo', apiMode: 'chat-completions' }] });
  const sender = await createNodeRuntime({
    storage,
    localNodeId: local.peerId,
    pairedConversationTools,
    scriptDevices,
    includeVscodeCli: false,
    llmProvider: provider,
    providerRegistry,
    modelGateway: { enabled: false, routeLoops: false },
    config: { defaultModelConfig: { providerId: 'demo', modelId: 'demo' } },
    ...(mode === 'restricted' && { agentToolLoop: { toolPermissions: { default: 'allow', rules: [{ pattern: 'blocked', action: 'deny' }] } } }),
  });
  onTestFinished(() => sender.stop());
  writeFileSync(join(project, 'proof.txt'), 'only-on-receiver');
  try {
    await source.start();
    await target.start();
    const pairing = await source.requestLocalPairing(remote.peerId, { multiaddrs: target.getMultiaddrs() });
    await target.acceptPairing(pairing.sessionId);
    await source.acceptPairing(pairing.sessionId);
    await createCliAgentRunner(sender, 'chat');
    if (mode === 'restricted') {
      await storage.appendLocalEvent({
        kind: 'metadataPatch',
        conversationId: 'chat',
        eventId: 'exclusions',
        originNodeId: local.peerId,
        timestamp: Date.now(),
        patch: { disabledTools: ['sender-off'] },
      });
    }
    const { runId } = await sender.runtime.sendMessage({ conversationId: 'chat', message: 'Check the receiver' });
    await vi.waitFor(async () => {
      expect((await sender.runtime.getRunStatus(runId))?.state).toBe('completed');
    }, { timeout: 15_000 });
    expect(blocked).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    const reply = JSON.stringify(chat.mock.calls[1]?.[0].messages.at(-1));
    if (mode === 'default') {
      expect(reply).toContain('child-folder');
      expect(reply).toContain('workspaceId');
      expect(reply).toContain('notes');
      expect(reply).toContain('remote-terminal:');
      expect(reply).toContain('selected-project');
      expect((await targetStorage.getConversationMeta('chat'))?.wiki).toBeNull();
    } else {
      expect(reply).toContain('only-on-receiver');
    }
    const controller = new AbortController();
    const pending = runScript({
      tools: { scriptDevices, list: () => [], call: vi.fn() },
      signal: controller.signal,
      script: `export default ({tools}) => tools.on("${remote.peerId}").call("slow")`,
    });
    const stopped = expect(pending).rejects.toThrow('cancel script');
    await vi.waitFor(() => {
      expect(slow).toHaveBeenCalledOnce();
    }, { timeout: 3000 });
    controller.abort(new Error('cancel script'));
    await stopped;
    await vi.waitFor(() => {
      expect(pendingSignal?.aborted).toBe(true);
    }, { timeout: 3000 });
  } finally {
    await Promise.all([source.stop(), target.stop()]);
  }
});
