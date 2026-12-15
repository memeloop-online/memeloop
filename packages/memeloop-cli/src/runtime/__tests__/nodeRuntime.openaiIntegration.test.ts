import { createDeviceIdentity, Libp2pDeviceNetworkService } from '@memeloop/libp2p';
import { Libp2pDeviceNetworkService as BrowserNetwork } from '@memeloop/libp2p/browser';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
  AGENT_DEVICE_RPC_METHODS,
  type ChatMessage,
  createAgentRuntimeDeviceRpcHandler,
  LocalTrustDeviceAuthorizer,
  MAX_CONVERSATION_MESSAGE_WINDOW_BYTES,
  MAX_CONVERSATION_MESSAGE_WINDOW_SIZE,
} from 'memeloop';

import { authorizeAgentRuntimeRpcWithDeviceAuthorizer } from '../../deviceNetwork/authorizer.js';
import { SQLiteAgentStorage } from '../../storage/sqliteStorage.js';
import { startMockOpenAI } from '../../testing/mockOpenAI.js';
import { createNodeRuntime } from '../nodeRuntime.js';
import { ToolRegistry } from '../toolRegistry.js';

const INTEGRATION_TEST_TIMEOUT_MS = 30_000;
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
        const storage = new SQLiteAgentStorage({ filename: path.join(dataDir, `${platform}.sqlite`) });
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
    try {
      const { runtime, storage } = await createNodeRuntime({
        config: {
          providers: [{
            ...configuredProvider(mock.baseUrl),
          }],
          defaultModelConfig: configuredModel.defaultModelConfig,
        },
        dataDir,
      });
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
    try {
      const { runtime, storage } = await createNodeRuntime({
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
      await mock.stop();
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it('keeps native tool calls, results, output budget and conversation cache key across the default gateway', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memeloop-oai-native-'));
    dirs.push(dataDir);
    const mock = await startMockOpenAI([
      { toolCall: { id: 'call-1', name: 'e2eEcho' }, response: '{"text":<stream_split>"input-1"}' },
      { toolCall: { id: 'call-2', name: 'e2eEcho' }, response: '{"text":<stream_split>"input-2"}' },
      { response: 'finished native tools' },
    ]);
    const echo = vi.fn(async (args: Record<string, unknown>) => ({ echoed: `result-${String(args.text)}` }));
    let node: Awaited<ReturnType<typeof createNodeRuntime>> | undefined;
    try {
      node = await createNodeRuntime({
        config: {
          providers: [{ ...configuredProvider(mock.baseUrl), models: [{ ...configuredModel.models[0], wireModelId: 'gpt-test' }] }],
          agents: [{ id: 'echo-agent', name: 'Echo', description: 'Test native tools', systemPrompt: 'Use echo.', tools: ['e2eEcho'], version: '1' }],
          defaultModelConfig: configuredModel.defaultModelConfig,
          tools: { allowlist: ['e2eEcho'] },
        },
        dataDir,
        modelGateway: { loopBudget: { maxOutputTokens: 321 } },
        configureTools(registry) {
          registry.registerTool('e2eEcho', echo, z.object({ text: z.string() }).strict());
        },
      });
      expect(node.modelGateway).toBeDefined();
      const { runtime, storage } = node;
      const { conversationId } = await runtime.createAgent({ definitionId: 'echo-agent' });
      const handle = await runtime.sendMessage({ conversationId, message: 'use echo twice' });
      const status = await vi.waitUntil(async () => {
        const current = await runtime.getRunStatus(handle.runId);
        return current?.state === 'completed' || current?.state === 'failed' ? current : undefined;
      }, { timeout: 10_000 });
      const requests = mock.requestBodies.map(body => JSON.parse(body) as { messages: unknown[]; tools: unknown[]; max_tokens: number; prompt_cache_key: string });
      const cacheKey = createHash('sha256').update(conversationId).digest('hex');
      for (const request of requests) {
        expect(request.max_tokens).toBe(321);
        expect(request.prompt_cache_key).toBe(cacheKey);
        expect(request.tools).toContainEqual(expect.objectContaining({
          type: 'function',
          function: expect.objectContaining({ name: 'e2eEcho', parameters: expect.objectContaining({ required: ['text'] }) }),
        }));
      }
      expect(status.state).toBe('completed');
      expect(requests).toHaveLength(3);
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
        config: { providers: [configuredProvider(mock.baseUrl)], defaultModelConfig: configuredModel.defaultModelConfig },
        dataDir,
      });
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
    try {
      const { toolRegistry } = await createNodeRuntime({
        config: {
          providers: [{
            ...configuredProvider(mock.baseUrl),
          }],
          defaultModelConfig: configuredModel.defaultModelConfig,
        },
        dataDir,
      });
      const tools = toolRegistry.listTools();
      expect(tools).toContain('file.read');
      expect(tools).toContain('git');
      expect(tools).toContain('webFetch');
      expect(tools).toContain('summary');
    } finally {
      await mock.stop();
    }
  });

  it('drains the MemeLoop runtime before closing its owned SQLite storage', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memeloop-stop-order-'));
    dirs.push(dataDir);
    const mock = await startMockOpenAI([{ response: 'ok' }]);
    try {
      const node = await createNodeRuntime({
        config: {
          providers: [{
            ...configuredProvider(mock.baseUrl),
          }],
          defaultModelConfig: configuredModel.defaultModelConfig,
        },
        dataDir,
      });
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
    const { runtime, providerRegistry } = await createNodeRuntime({
      storage,
      llmProvider,
      toolRegistry: new ToolRegistry(),
    });
    expect(runtime).toBeDefined();
    expect(providerRegistry).toBeDefined();
  });
});
