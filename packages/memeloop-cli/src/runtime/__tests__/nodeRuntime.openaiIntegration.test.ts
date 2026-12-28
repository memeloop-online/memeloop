import { createDeviceIdentity, Libp2pDeviceNetworkService } from '@memeloop/libp2p';
import { Libp2pDeviceNetworkService as BrowserNetwork } from '@memeloop/libp2p/browser';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';

import {
  AGENT_DEVICE_RPC_METHODS,
  type ChatMessage,
  createAgentRuntimeDeviceRpcHandler,
  createAuditRecordAuthorizer,
  createPolicyDecisionAuthorizer,
  LocalTrustDeviceAuthorizer,
  MAX_CONVERSATION_MESSAGE_WINDOW_BYTES,
  MAX_CONVERSATION_MESSAGE_WINDOW_SIZE,
  resolveAgentModelRoute,
} from 'memeloop';
import { createDeviceModelStreamHandler, listExecutionModelAccounts, resolvePeerModelRoute, type SharedModelAccount } from 'memeloop/device-network';

import { authorizeAgentRuntimeRpcWithDeviceAuthorizer } from '../../deviceNetwork/authorizer.js';
import { SQLiteControlStore } from '../../orchestration/sqliteControlStore.js';
import { SQLiteAgentStorage } from '../../storage/sqliteStorage.js';
import { startMockOpenAI } from '../../testing/mockOpenAI.js';
import { createNodeRuntime } from '../nodeRuntime.js';
import { ToolRegistry } from '../toolRegistry.js';

const INTEGRATION_TEST_TIMEOUT_MS = 30_000;
// Each HTTP peer lives for one test. Keep real SQLite schemas, gateway audit
// and policy checks without fsyncing each registration on a shared test disk.
// The owned-storage shutdown test still opens the real on-disk conversation DB.
function modelHost({ ownedStorage = false } = {}) {
  const storage = ownedStorage ? undefined : new SQLiteAgentStorage({ filename: ':memory:' });
  const policy = createPolicyDecisionAuthorizer();
  const audit = createAuditRecordAuthorizer();
  const controlStore = new SQLiteControlStore({
    filename: ':memory:',
    authorizer: {
      authorize(request) {
        if (!['admin', 'controller', 'verifier'].includes(request.actor.kind)) throw new Error('Unexpected control store actor');
        policy(request);
        audit(request);
      },
    },
  });
  onTestFinished(async () => {
    await controlStore.close();
    storage?.close();
  });
  return { storage, controlStore, workloadExecution: { enabled: false }, workerGateway: { enabled: false } };
}
const configuredModel = {
  defaultModelConfig: { providerId: 'oai', modelId: 'test-model' },
  models: [{ modelId: 'test-model', wireModelId: 'test-model', apiMode: 'chat-completions' as const }],
} as const;

function configuredProvider(baseUrl: string) {
  return {
    providerId: 'oai',
    providerType: 'openai-compatible',
    baseUrl,
    models: configuredModel.models.map(model => ({ ...model })),
  } as const;
}

function includesText(value: unknown, expected: string): boolean {
  return typeof value === 'string' && value.includes(expected);
}

async function readTestMessages(
  storage: Pick<SQLiteAgentStorage, 'getFullContentMessagePage'>,
  conversationId: string,
): Promise<ChatMessage[]> {
  const page = await storage.getFullContentMessagePage(conversationId, {
    limit: MAX_CONVERSATION_MESSAGE_WINDOW_SIZE,
    maxBytes: MAX_CONVERSATION_MESSAGE_WINDOW_BYTES,
  });
  if (page.reset) throw new Error('unexpected message-page reset without a cursor');
  if (page.hasMoreBefore || page.hasMoreAfter) {
    throw new Error('integration fixture unexpectedly exceeded one bounded message page');
  }
  return page.items;
}

describe('createNodeRuntime + mock OpenAI HTTP', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    dirs.length = 0;
  });

  it('runs two clients on one CLI host and syncs the original conversation and both replies', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memeloop-host-'));
    dirs.push(dataDir);
    const model = await startMockOpenAI([{ response: 'first reply' }, { response: 'second reply' }]);
    const identity = await createDeviceIdentity('cli', 'execution host');
    const host = await createNodeRuntime({
      ...modelHost(),
      config: { providers: [configuredProvider(model.baseUrl)], defaultModelConfig: configuredModel.defaultModelConfig },
      dataDir,
      localNodeId: identity.peerId,
    });
    const requests = model.requestBodies;
    const authorizer = new LocalTrustDeviceAuthorizer({ getTrustedDevice: id => server.getTrustedDevice(id) });
    const server: Libp2pDeviceNetworkService = new Libp2pDeviceNetworkService({
      identity,
      enableMdns: false,
      listen: { addresses: ['/ip4/127.0.0.1/tcp/0/ws'] },
      syncStorage: host.storage,
      rpcHandler: createAgentRuntimeDeviceRpcHandler({
        runtime: host.runtime,
        storage: host.storage as Parameters<typeof createAgentRuntimeDeviceRpcHandler>[0]['storage'],
        localNodeId: identity.peerId,
        scheduledTaskHandler: vi.fn(),
        authorize: authorizeAgentRuntimeRpcWithDeviceAuthorizer(authorizer),
      }),
    });
    const conversationId = 'handoff';
    const definitionId = 'memeloop:general-assistant';
    try {
      await server.start();
      for (const platform of ['desktop', 'mobile'] as const) {
        const clientId = await createDeviceIdentity(platform, platform);
        // Each client is used once. Keep replicas isolated without two additional
        // on-disk schema migrations competing with the host's execution lease.
        const storage = new SQLiteAgentStorage({ filename: ':memory:' });
        const Network = platform === 'mobile' ? BrowserNetwork : Libp2pDeviceNetworkService;
        const client = new Network({ identity: clientId, syncStorage: storage, enableMdns: false, listen: { addresses: [] } });
        const sync = () => client.syncWithDevice(identity.peerId, { conversationIds: [conversationId] });
        try {
          await client.start();
          const session = await client.requestLocalPairing(identity.peerId, { multiaddrs: server.getMultiaddrs() });
          await server.acceptPairing(session.sessionId);
          await client.acceptPairing(session.sessionId);
          if (platform === 'desktop') {
            await storage.appendLocalEvent({
              kind: 'metadataPatch',
              eventId: `metadata:create:${conversationId}`,
              conversationId,
              originNodeId: clientId.peerId,
              timestamp: Date.now(),
              patch: { definitionId, executionPeerId: identity.peerId, title: 'handoff', isUserInitiated: true },
            });
          }
          expect((await sync()).complete).toBe(true);
          expect((await storage.getConversationMeta(conversationId))?.executionPeerId).toBe(identity.peerId);
          const handle = await client.sendRpc<{ runId: string }>(identity.peerId, AGENT_DEVICE_RPC_METHODS.runTurn, {
            definitionId,
            conversationId,
            requestId: `request-${platform}`,
            turnId: `turn-${platform}`,
            message: `from ${platform}`,
            userMessage: { content: `from ${platform}` },
          });
          await vi.waitFor(async () => {
            expect((await host.runtime.getRunStatus(handle.runId))?.state).toBe('completed');
          }, { timeout: 10_000 });
          expect((await sync()).complete).toBe(true);
          const messages = await readTestMessages(storage, conversationId);
          expect(messages.at(-1)?.content).toContain(platform === 'desktop' ? 'first reply' : 'second reply');
        } finally {
          await client.stop();
          storage.close();
        }
      }
      expect(requests).toHaveLength(2);
      expect(requests[1]).toContain('first reply');
      expect(requests[1]).toContain('from mobile');
    } finally {
      await server.stop();
      await host.stop();
      await model.stop();
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it('completes a user turn with JSON chat/completions (dialogue)', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memeloop-oai-'));
    dirs.push(dataDir);
    const mock = await startMockOpenAI([{ response: 'mock says hello', stream: true }]);
    let node: Awaited<ReturnType<typeof createNodeRuntime>> | undefined;
    try {
      node = await createNodeRuntime({
        ...modelHost(),
        config: {
          providers: [{
            ...configuredProvider(mock.baseUrl),
          }],
          defaultModelConfig: configuredModel.defaultModelConfig,
        },
        dataDir,
      });
      const { runtime, storage } = node;
      const { conversationId } = await runtime.createAgent({
        definitionId: 'memeloop:general-assistant',
      });
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => {
          reject(new Error('timeout'));
        }, 20_000);
        const off = runtime.subscribeToUpdates(conversationId, (u) => {
          const update = u as {
            type?: string;
            error?: string;
            step?: { type?: string; data?: unknown };
          };
          if (update.type === 'agent-step') {
            const step = update.step;
            if (step) {
              // debugging: log step types
              void step;
            }
          }
          if (update.type === 'agent-done') {
            clearTimeout(t);
            off();
            resolve();
          }
          if (update.type === 'agent-error') {
            clearTimeout(t);
            off();
            reject(
              new Error(
                typeof update.error === 'string'
                  ? update.error
                  : JSON.stringify(update.error ?? 'agent-error'),
              ),
            );
          }
        });
        void runtime.sendMessage({ conversationId, message: 'hi' });
      });

      const msgs = await readTestMessages(storage, conversationId);
      expect(msgs.some((m) => m.role === 'user')).toBe(true);
      expect(
        msgs.some((m) =>
          m.role === 'assistant' &&
          includesText(m.content, 'mock says hello')
        ),
        JSON.stringify(msgs),
      ).toBe(true);
    } finally {
      await node?.stop();
      await mock.stop();
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it('runs a tool round-trip: first completion requests tool, second completes', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memeloop-oai-tool-'));
    dirs.push(dataDir);
    const mock = await startMockOpenAI([
      { response: '<tool_use name="e2eEcho">{"text":"openai-mock"}</tool_use>', stream: true },
      { response: 'final line after tool execution', stream: true },
    ]);
    let node: Awaited<ReturnType<typeof createNodeRuntime>> | undefined;
    try {
      node = await createNodeRuntime({
        ...modelHost(),
        config: {
          providers: [{
            ...configuredProvider(mock.baseUrl),
          }],
          defaultModelConfig: configuredModel.defaultModelConfig,
          tools: { allowlist: ['e2eEcho'] },
        },
        dataDir,
        agentToolLoop: { textToolCallProtocolEnabled: true },
        configureTools(registry) {
          registry.registerTool(
            'e2eEcho',
            async (args: Record<string, unknown>) => ({
              echoed: typeof args.text === 'string' ? args.text : '',
            }),
            z.object({ text: z.string() }).strict(),
          );
        },
      });

      const { runtime, storage } = node;
      const { conversationId } = await runtime.createAgent({
        definitionId: 'memeloop:general-assistant',
      });

      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => {
          reject(new Error('timeout'));
        }, 25_000);
        const off = runtime.subscribeToUpdates(conversationId, (u) => {
          if ((u as { type?: string }).type === 'agent-done') {
            clearTimeout(t);
            off();
            resolve();
          }
          if ((u as { type?: string }).type === 'agent-error') {
            clearTimeout(t);
            off();
            const error = (u as { error?: unknown }).error;
            reject(new Error(typeof error === 'string' ? error : JSON.stringify(error ?? 'agent-error')));
          }
        });
        void runtime.sendMessage({ conversationId, message: 'use echo' });
      });

      const msgs = await readTestMessages(storage, conversationId);
      expect(
        msgs.some((m) => m.role === 'tool'),
        JSON.stringify(msgs),
      ).toBe(true);
      const toolMsg = msgs.find((m) => m.role === 'tool');
      expect(
        toolMsg?.parts?.some(part => part.type === 'tool-result' && part.toolName === 'e2eEcho'),
        JSON.stringify(toolMsg),
      ).toBe(true);
      expect(
        msgs.some((m) =>
          m.role === 'assistant' &&
          includesText(m.content, 'final line after tool')
        ),
      ).toBe(true);
    } finally {
      await node?.stop();
      await mock.stop();
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it.each(['local', 'paired'])('keeps native tools, usage, budget and a stable hashed cache key across the %s gateway', async mode => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memeloop-oai-native-'));
    dirs.push(dataDir);
    const mock = await startMockOpenAI([
      { toolCall: { id: 'call-1', name: 'e2eEcho' }, response: '{"text":<stream_split>"input-1"}' },
      { toolCall: { id: 'call-2', name: 'e2eEcho' }, response: '{"text":<stream_split>"input-2"}' },
      { response: 'finished native tools', usage: { prompt_tokens: 23, completion_tokens: 5, total_tokens: 28 } },
    ]);
    const echo = vi.fn(async (args: Record<string, unknown>) => ({ echoed: `result-${String(args.text)}` }));
    let node: Awaited<ReturnType<typeof createNodeRuntime>> | undefined;
    let owner: Awaited<ReturnType<typeof createNodeRuntime>> | undefined;
    let server: Libp2pDeviceNetworkService | undefined;
    let client: Libp2pDeviceNetworkService | undefined;
    let controller: Libp2pDeviceNetworkService | undefined;
    let rpcHandler: ReturnType<typeof createAgentRuntimeDeviceRpcHandler> | undefined;
    const received: Array<{ conversationId?: string; conversationCacheKey?: string }> = [];
    try {
      const providers = [{ ...configuredProvider(mock.baseUrl), models: [{ ...configuredModel.models[0], wireModelId: 'gpt-test' }] }];
      const ownerId = await createDeviceIdentity('cli', 'owner');
      const executorId = await createDeviceIdentity('cli', 'executor');
      if (mode === 'paired') {
        owner = await createNodeRuntime({ ...modelHost(), config: { providers }, dataDir: fs.mkdtempSync(path.join(dataDir, 'owner-')), localNodeId: ownerId.peerId });
        const registry = owner.context.modelProviderRegistry!;
        server = new Libp2pDeviceNetworkService({
          identity: ownerId,
          enableMdns: false,
          listen: { addresses: ['/ip4/127.0.0.1/tcp/0/ws'] },
          modelHandler: createDeviceModelStreamHandler({
            isSharedWith: id => id === executorId.peerId,
            listAccounts: async () => providers,
            resolveLocal: async selection => {
              const route = resolveAgentModelRoute(registry, selection);
              return {
                ...route,
                provider: {
                  ...route.provider,
                  chat(request) {
                    received.push({ conversationId: request.conversationId, conversationCacheKey: request.conversationCacheKey });
                    return route.provider.chat(request);
                  },
                },
              };
            },
          }),
        });
        client = new Libp2pDeviceNetworkService({
          identity: executorId,
          enableMdns: false,
          listen: { addresses: ['/ip4/127.0.0.1/tcp/0/ws'] },
          rpcHandler: async input => {
            if (!rpcHandler) throw new Error('executor not ready');
            return rpcHandler(input);
          },
        });
        await server.start();
        await client.start();
        const session = await client.requestLocalPairing(ownerId.peerId, { multiaddrs: server.getMultiaddrs() });
        await server.acceptPairing(session.sessionId);
        await client.acceptPairing(session.sessionId);
      }
      node = await createNodeRuntime({
        ...modelHost(),
        localNodeId: executorId.peerId,
        resolvePeerModelRoute: client ? resolvePeerModelRoute.bind(undefined, client) : undefined,
        config: {
          providers: client ? [] : providers,
          agents: [{
            id: 'echo-agent',
            name: 'Echo',
            description: 'Test native tools',
            workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
            contributions: { prompts: [{ id: 'system', role: 'system', text: 'Use echo.' }] },
            toolPolicy: { allowedTools: ['e2eEcho'] },
          }],
          ...(client ? {} : { defaultModelConfig: configuredModel.defaultModelConfig }),
          tools: { allowlist: ['e2eEcho'] },
        },
        dataDir,
        modelGateway: { loopBudget: { maxOutputTokens: 321 } },
        configureTools(registry) {
          registry.registerTool('e2eEcho', echo, z.object({ text: z.string() }).strict());
        },
      });
      expect(node.modelGateway).toBeDefined();
      if (client) expect(node.providerRegistry.list()).toEqual([]);
      const { runtime, storage } = node;
      const { conversationId } = await runtime.createAgent({ definitionId: 'echo-agent' });
      let handle: { runId: string };
      if (client) {
        const executor = client;
        const authorizer = new LocalTrustDeviceAuthorizer({ getTrustedDevice: id => executor.getTrustedDevice(id) });
        rpcHandler = createAgentRuntimeDeviceRpcHandler({
          runtime,
          storage: storage as Parameters<typeof createAgentRuntimeDeviceRpcHandler>[0]['storage'],
          localNodeId: executorId.peerId,
          scheduledTaskHandler: vi.fn(),
          authorize: authorizeAgentRuntimeRpcWithDeviceAuthorizer(authorizer),
          listExecutionModels: (peerId, signal) =>
            listExecutionModelAccounts(executor, peerId, {
              isSharedWith: () => false,
              listAccounts: async () => [],
            }, signal),
        });
        const controllerId = await createDeviceIdentity('desktop', 'controller');
        controller = new Libp2pDeviceNetworkService({ identity: controllerId, enableMdns: false, listen: { addresses: [] } });
        await controller.start();
        const pairing = await controller.requestLocalPairing(executorId.peerId, { multiaddrs: executor.getMultiaddrs() });
        await executor.acceptPairing(pairing.sessionId);
        await controller.acceptPairing(pairing.sessionId);
        expect(controller.getTrustedDevice(ownerId.peerId)).toBeUndefined();
        const scope = { conversationId, definitionId: 'echo-agent' };
        const { accounts } = await controller.sendRpc<{ accounts: SharedModelAccount[] }>(executorId.peerId, AGENT_DEVICE_RPC_METHODS.listExecutionModels, scope);
        expect(accounts).toHaveLength(1);
        const [account] = accounts;
        expect(account).toMatchObject({ ownerPeerId: ownerId.peerId, providerId: 'oai' });
        expect(account).not.toHaveProperty('baseUrl');
        expect(account).not.toHaveProperty('secretRef');
        handle = await controller.sendRpc<{ runId: string }>(executorId.peerId, AGENT_DEVICE_RPC_METHODS.runTurn, {
          ...scope,
          modelConfig: { ownerPeerId: account.ownerPeerId, providerId: account.providerId, modelId: account.models[0].modelId },
          requestId: 'remote-echo-request',
          turnId: 'remote-echo-turn',
          message: 'use echo twice',
          userMessage: { content: 'use echo twice' },
        });
      } else {
        handle = await runtime.sendMessage({ conversationId, message: 'use echo twice' });
      }
      const status = await vi.waitUntil(async () => {
        const current = await runtime.getRunStatus(handle.runId);
        return current?.state === 'completed' || current?.state === 'failed' ? current : undefined;
      }, { timeout: 10_000 });
      const requests = mock.requestBodies.map(body => JSON.parse(body) as { messages: unknown[]; tools: unknown[]; max_tokens: number; prompt_cache_key: string });
      const cacheKey = createHash('sha256').update(conversationId).digest('hex');
      expect(requests.map(request => request.prompt_cache_key)).toEqual([cacheKey, cacheKey, cacheKey]);
      if (client) {
        expect(received).toHaveLength(3);
        for (const metadata of received) expect(metadata).toStrictEqual({ conversationId: undefined, conversationCacheKey: cacheKey });
      }
      for (const request of requests) {
        expect(request.max_tokens).toBe(321);
        expect(request.tools).toContainEqual(expect.objectContaining({
          type: 'function',
          function: expect.objectContaining({ name: 'e2eEcho', parameters: expect.objectContaining({ required: ['text'] }) }),
        }));
      }
      expect(status.state, JSON.stringify(status.error)).toBe('completed');
      for (const host of owner ? [node, owner] : [node]) {
        const audit = await host.controlStore!.list({ apiVersion: 'models.memeloop.io/v1alpha1', kind: 'ModelCallRecord' });
        expect(audit.items).toHaveLength(3);
        expect(JSON.stringify(audit.items)).not.toContain(cacheKey);
        expect(audit.items.map(record => record.status)).toContainEqual(expect.objectContaining({
          phase: 'Completed',
          usage: expect.objectContaining({ inputTokens: 23, outputTokens: 5 }),
        }));
      }
      expect(echo).toHaveBeenCalledTimes(2);
      for (const round of [1, 2]) {
        expect(requests[round].messages).toContainEqual(expect.objectContaining({
          role: 'tool',
          tool_call_id: `call-${round}`,
          content: expect.stringContaining(`result-input-${round}`),
        }));
      }
      const messages = await readTestMessages(storage, conversationId);
      expect(messages.filter(message => message.role === 'tool')).toHaveLength(2);
      expect(messages.at(-1)?.content).toBe('finished native tools');
    } finally {
      await node?.stop();
      await controller?.stop();
      await client?.stop();
      await server?.stop();
      await owner?.stop();
      await mock.stop();
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it('preserves non-streaming structured output through the default gateway', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memeloop-oai-structured-'));
    dirs.push(dataDir);
    const mock = await startMockOpenAI([{ response: '{"answer":"verified"}' }]);
    let node: Awaited<ReturnType<typeof createNodeRuntime>> | undefined;
    try {
      node = await createNodeRuntime({
        ...modelHost(),
        config: { providers: [configuredProvider(mock.baseUrl)], defaultModelConfig: configuredModel.defaultModelConfig },
        dataDir,
      });
      if (!node.context.llmProvider) throw new Error('missing gateway provider');
      const stream = await node.context.llmProvider.chat({
        providerId: 'oai',
        logicalModelId: 'test-model',
        wireModelId: 'test-model',
        apiMode: 'chat-completions',
        messages: [{ role: 'user', content: 'Return an answer as JSON.' }],
        stream: false,
        output: { type: 'json', schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] } },
      });
      if (typeof stream !== 'object' || !(Symbol.asyncIterator in stream)) throw new Error('expected gateway stream');
      const parts = [];
      for await (const part of stream) parts.push(part);
      expect(mock.requestBodies).toHaveLength(1);
      const request = JSON.parse(mock.requestBodies[0]) as { stream?: boolean; response_format?: unknown };
      expect(request.stream).not.toBe(true);
      expect(request.response_format).toBeDefined();
      expect(parts).toContainEqual({ type: 'structured-output', output: { answer: 'verified' } });
      expect(parts.at(-1)).toMatchObject({ type: 'finish', finishReason: 'stop' });
    } finally {
      await node?.stop();
      await mock.stop();
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it('registers node environment tools in memeloop-cli runtime', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memeloop-cli-tools-'));
    dirs.push(dataDir);
    const mock = await startMockOpenAI([{ response: 'ok' }]);
    let node: Awaited<ReturnType<typeof createNodeRuntime>> | undefined;
    try {
      node = await createNodeRuntime({
        ...modelHost(),
        config: {
          providers: [{
            ...configuredProvider(mock.baseUrl),
          }],
          defaultModelConfig: configuredModel.defaultModelConfig,
        },
        dataDir,
      });
      const tools = node.toolRegistry.listTools();
      expect(tools).toEqual(expect.arrayContaining(['file-read', 'file-edit', 'file-write', 'git-run', 'web-fetch']));
      for (const retired of ['summary', 'read_file', 'write_file', 'edit_file', 'terminal.execute', 'bash']) {
        expect(tools, retired).not.toContain(retired);
        expect(node.toolRegistry.getTool(retired)).toBeUndefined();
        expect(node.toolRegistry.canCallFromScript?.(retired)).toBe(false);
      }
    } finally {
      await node?.stop();
      await mock.stop();
    }
  });

  it('drains the MemeLoop runtime before closing its owned SQLite storage', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memeloop-stop-order-'));
    dirs.push(dataDir);
    const mock = await startMockOpenAI([{ response: 'ok' }]);
    try {
      const node = await createNodeRuntime({
        ...modelHost({ ownedStorage: true }),
        config: {
          providers: [{
            ...configuredProvider(mock.baseUrl),
          }],
          defaultModelConfig: configuredModel.defaultModelConfig,
        },
        dataDir,
      });
      expect(fs.existsSync(path.join(dataDir, 'memeloop.db'))).toBe(true);
      const order: string[] = [];
      const originalDispose = node.runtime.dispose.bind(node.runtime);
      const originalClose = (node.storage as SQLiteAgentStorage).close.bind(node.storage);
      vi.spyOn(node.runtime, 'dispose').mockImplementation(async () => {
        order.push('runtime.dispose');
        await originalDispose();
      });
      vi.spyOn(node.storage as SQLiteAgentStorage, 'close').mockImplementation(() => {
        order.push('storage.close');
        originalClose();
      });

      await node.stop();

      expect(order).toEqual(['runtime.dispose', 'storage.close']);
    } finally {
      await mock.stop();
    }
  });

  it('embed / SDK mode: injected storage + llmProvider without dataDir', async () => {
    const storage = new SQLiteAgentStorage({ filename: ':memory:' });
    const llmProvider = {
      name: 'embed-test',
      model: {},
      chat: async function*() {
        yield { type: 'text-delta' as const, id: 'embed-delta', text: 'ok' };
        yield { type: 'finish' as const, finishReason: 'stop' };
      },
    };
    const node = await createNodeRuntime({
      storage,
      llmProvider,
      toolRegistry: new ToolRegistry(),
    });
    try {
      expect(node.runtime).toBeDefined();
      expect(node.providerRegistry).toBeDefined();
    } finally {
      await node.stop();
      storage.close();
    }
  });
});
