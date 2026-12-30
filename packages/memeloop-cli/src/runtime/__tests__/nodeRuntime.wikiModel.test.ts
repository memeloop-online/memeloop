import { createDeviceIdentity, Libp2pDeviceNetworkService } from '@memeloop/libp2p';
import { AGENT_DEVICE_RPC_METHODS, createAgentDeviceRpcClient, createAgentRuntimeDeviceRpcHandler, LocalTrustDeviceAuthorizer } from 'memeloop';
import { createDeviceModelStreamHandler, resolvePeerModelRoute } from 'memeloop/device-network';
import { TiddlyWikiWikiManager } from '../../knowledge/wikiManager.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { authorizeAgentRuntimeRpcWithDeviceAuthorizer } from '../../deviceNetwork/authorizer.js';
import { createConfiguredProvider } from '../../providers/configuredProvider.js';
import { startMockOpenAI } from '../../testing/mockOpenAI.js';
import { createNodeRuntime } from '../nodeRuntime.js';

it('executes the Wiki owner’s turn over a real pairing without sharing any accounts', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'memeloop-wiki-model-'));
  const mock = await startMockOpenAI([{ response: 'only from the Wiki', stream: true }]);
  const ownerId = await createDeviceIdentity('desktop', 'Wiki');
  const executorId = await createDeviceIdentity('cli', 'executor');
  const model = { modelId: 'alias', wireModelId: 'gpt-test', apiMode: 'chat-completions' as const };
  const root = join(dataDir, 'default');
  mkdirSync(root);
  mkdirSync(join(dataDir, 'owner'));
  writeFileSync(join(root, 'tiddlywiki.info'), '{}');
  const wikiManager = new TiddlyWikiWikiManager(dataDir);
  await wikiManager.setTiddler('default', {
    title: 'Writer', tags: ['$:/tags/AI/Provider'],
    text: JSON.stringify({ plugin: 'example', id: 'writer', name: 'Writer', baseUrl: mock.baseUrl,
      models: [{ ...model, reasoning: true, limit: { context: 32768 } }] }),
  });
  const host = await wikiManager.getWikiHost('default');
  const [approved] = host!.providers!.list();
  const { providerId } = approved.account;
  const definitionId = 'memeloop:general-assistant';
  const conversationId = 'wiki-conversation';
  const modelConfig = { ownerPeerId: ownerId.peerId, providerId, modelId: model.modelId, parameters: { reasoningEffort: 'high' as const } };
  const listAccounts = vi.fn(async () => []);
  const resolveLocal = vi.fn();
  const checked: string[] = [];
  const listen = { addresses: ['/ip4/127.0.0.1/tcp/0/ws'] };
  const ownerNode = await createNodeRuntime({
    dataDir: join(dataDir, 'owner'), wikiManager, localNodeId: ownerId.peerId,
    llmProvider: { name: 'unused', chat: vi.fn() },
    wikiProviderOwner: {
      isPaired: id => id === executorId.peerId && !!owner.getTrustedDevice(id),
      revisionFor: input => input.conversationId === conversationId && input.providerId === providerId && input.modelId === model.modelId
        ? approved.revision : undefined,
      async authorize(descriptor, input) {
        expect(descriptor.revision).toBe(approved.revision);
        expect(input).toMatchObject({ remotePeerId: executorId.peerId, conversationId, providerId, modelId: model.modelId });
        if (input.runId) {
          const client = createAgentDeviceRpcClient({ peerId: executorId.peerId, sendRpc: owner.sendRpc.bind(owner) });
          const { status } = await client.getRunStatus({ runId: input.runId }, { signal: input.signal });
          expect(status).toMatchObject({ conversationId, definitionId, runId: input.runId, state: 'running', requestPeerId: ownerId.peerId });
          checked.push(input.runId);
        }
        const provider = await createConfiguredProvider(descriptor.account, 'test-owner-only');
        return {
          revision: approved.revision, provider,
          account: { ...descriptor.account, providerId: 'owner' },
          isCurrent: () => !!owner.getTrustedDevice(executorId.peerId),
        };
      },
    },
  });
  const owner: Libp2pDeviceNetworkService = new Libp2pDeviceNetworkService({
    identity: ownerId,
    enableMdns: false,
    listen,
    modelHandler: createDeviceModelStreamHandler({
      isSharedWith: () => false,
      listAccounts,
      resolveLocal,
      conversation: ownerNode.wikiConversationModels,
    }),
  });
  let rpcHandler: ReturnType<typeof createAgentRuntimeDeviceRpcHandler> | undefined;
  const executor = new Libp2pDeviceNetworkService({
    identity: executorId,
    enableMdns: false,
    listen,
    rpcHandler: async input => {
      if (!rpcHandler) throw new Error('executor not ready');
      return rpcHandler(input);
    },
  });
  let node: Awaited<ReturnType<typeof createNodeRuntime>> | undefined;
  try {
    await owner.start();
    await executor.start();
    const session = await owner.requestLocalPairing(executorId.peerId, { multiaddrs: executor.getMultiaddrs() });
    await executor.acceptPairing(session.sessionId);
    await owner.acceptPairing(session.sessionId);
    node = await createNodeRuntime({
      dataDir,
      localNodeId: executorId.peerId,
      config: { providers: [] },
      resolvePeerModelRoute: resolvePeerModelRoute.bind(undefined, executor),
      modelGateway: { loopBudget: { maxOutputTokens: 321 } },
    });
    const { runtime, storage } = node;
    await runtime.createAgent({ conversationId, definitionId });
    const authorizer = new LocalTrustDeviceAuthorizer({ getTrustedDevice: id => executor.getTrustedDevice(id) });
    rpcHandler = createAgentRuntimeDeviceRpcHandler({
      runtime,
      storage: storage as Parameters<typeof createAgentRuntimeDeviceRpcHandler>[0]['storage'],
      localNodeId: executorId.peerId,
      scheduledTaskHandler: vi.fn(),
      authorize: authorizeAgentRuntimeRpcWithDeviceAuthorizer(authorizer),
    });
    await expect(runtime.sendMessage({ conversationId, modelConfig, message: 'not from the owner' }))
      .rejects.toThrow('conversation_model_requester_mismatch');
    const { runId } = await owner.sendRpc<{ runId: string }>(executorId.peerId, AGENT_DEVICE_RPC_METHODS.runTurn, {
      definitionId,
      conversationId,
      modelConfig,
      requestId: 'wiki-request',
      turnId: 'wiki-turn',
      message: 'hello',
      userMessage: { content: 'hello' },
    });
    const status = await vi.waitUntil(async () => {
      const current = await runtime.getRunStatus(runId);
      return current?.state === 'completed' || current?.state === 'failed' ? current : undefined;
    }, { timeout: 10_000 });
    expect(status.state, JSON.stringify(status.error)).toBe('completed');
    expect(checked).toEqual([runId]);
    expect(mock.requestBodies).toHaveLength(1);
    expect(JSON.parse(mock.requestBodies[0])).toMatchObject({
      model: 'gpt-test',
      max_tokens: 321,
      reasoning_effort: 'high',
      prompt_cache_key: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    const messages = await storage.getFullContentMessagePage(conversationId, { limit: 10, maxBytes: 65536 });
    if (messages.reset) throw new Error('unexpected message reset');
    expect(messages.items.at(-1)?.content).toContain('only from the Wiki');
    expect(node.providerRegistry.list()).toEqual([]);
    expect(listAccounts).not.toHaveBeenCalled();
    expect(resolveLocal).not.toHaveBeenCalled();
  } finally {
    await executor.stop();
    await owner.stop();
    await ownerNode.stop();
    await node?.stop();
    await mock.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
