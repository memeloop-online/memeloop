import { createDeviceIdentity, Libp2pDeviceNetworkService } from '@memeloop/libp2p';
import {
  CONVERSATION_TOOLS_RPC_METHODS,
  CONVERSATION_TOOLS_RPC_REGISTRATIONS,
  type ConversationToolsRpcHost,
  createAgentDeviceRpcClient,
  createAgentRuntimeDeviceRpcHandler,
  createConversationToolsRpcHandler,
  createPairedConversationToolsBridge,
  type DeviceRpcHandler,
  type ILLMProvider,
  type PortableLlmStreamPart,
  ProviderRegistry,
} from 'memeloop';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';

import { SQLiteAgentStorage } from '../../storage/sqliteStorage.js';
import type { LocalToolApprovalBroker } from '../localToolExecution.js';
import { createNodeRuntime, type NodeRuntimeResult } from '../nodeRuntime.js';

const transport = {
  enableMdns: false,
  enableCircuitRelay: false,
  listen: { addresses: ['/ip4/127.0.0.1/tcp/0'] },
  rpcMethods: CONVERSATION_TOOLS_RPC_REGISTRATIONS,
};

it.each(['default', 'owner-callback'] as const)('routes only authenticated paired tools with a real dataDir: %s', async route => {
  const conversationId = 'paired-chat';
  const ownerId = await createDeviceIdentity('desktop', 'Synthetic owner');
  const executorId = await createDeviceIdentity('cli', 'Synthetic executor');
  const descriptor = { name: 'wiki_lookup', description: 'Read a page', revision: 'wiki:v1', parameters: { type: 'object' } };
  const list = vi.fn<ConversationToolsRpcHost['list']>(async () => [descriptor, { ...descriptor, name: 'wiki_denied' }]);
  const execute = vi.fn<ConversationToolsRpcHost['execute']>(async call => {
    if (route === 'owner-callback' && call.parentCallId) {
      // The owner cannot inherit the paired route for a callback to a CLI tool.
      await call.tools!.call('audit_write', {}, call.signal!).catch(() => {});
    }
    return { result: `page:${String(call.args.title)}` };
  });
  const owner: Libp2pDeviceNetworkService = new Libp2pDeviceNetworkService({
    ...transport,
    identity: ownerId,
    rpcHandler: createConversationToolsRpcHandler({
      sendRpc: (...input) => owner.sendRpc(...input),
      authorize: input => input.remotePeerId === executorId.peerId && input.conversationId === conversationId,
      list,
      execute,
    }),
  });
  let handleAgentRpc: DeviceRpcHandler;
  const executor: Libp2pDeviceNetworkService = new Libp2pDeviceNetworkService({
    ...transport,
    identity: executorId,
    rpcHandler: async request => {
      const dispatch: DeviceRpcHandler = request.method === CONVERSATION_TOOLS_RPC_METHODS.child ? paired.childRpc : handleAgentRpc;
      return dispatch(request);
    },
  });
  const paired = createPairedConversationToolsBridge(executor);
  const chat = vi.fn<ILLMProvider['chat']>(async function*(request): AsyncGenerator<PortableLlmStreamPart> {
    if (request.messages.at(-1)?.role === 'user') {
      yield { type: 'tool-call', toolCallId: 'direct', toolName: descriptor.name, input: { title: 'Direct' } };
      yield { type: 'tool-call', toolCallId: 'denied', toolName: 'wiki_denied', input: {} };
      yield { type: 'tool-call', toolCallId: 'local', toolName: 'audit_write', input: {} };
      yield {
        type: 'tool-call',
        toolCallId: 'script',
        toolName: 'run-tool-script',
        input: {
          source: `export default async ({tools}) => {
            const result = await tools.call('wiki_lookup', {title: 'Child'});
            await tools.call('audit_write', {}).catch(() => {});
            return result;
          }`,
        },
      };
      yield { type: 'finish', finishReason: 'tool-calls' };
    } else {
      yield { type: 'text-delta', id: 'answer', text: 'Done' };
      yield { type: 'finish', finishReason: 'stop' };
    }
  });
  const provider = { name: 'synthetic', chat };
  const registry = new ProviderRegistry();
  registry.register({ ownerId: 'test', kind: 'host' }, provider, {
    models: [{ modelId: 'demo', wireModelId: 'demo', apiMode: 'chat-completions' }],
  });
  const write = vi.fn(async () => 'must not run');
  const requestApproval = vi.fn<LocalToolApprovalBroker['requestApproval']>(async ({ toolName }) => ({
    approvalId: `approval:${toolName}`,
    actor: 'test:reviewer',
    decision: 'deny',
    decidedAt: new Date().toISOString(),
  }));
  const dataDir = mkdtempSync(join(tmpdir(), 'memeloop-paired-route-'));
  const messages = new SQLiteAgentStorage({ filename: ':memory:' });
  const wikiHost = { resolveConversationTools: vi.fn(async () => []), resolveWorkflowHookHandlers: vi.fn(async () => []) };
  let node: NodeRuntimeResult | undefined;
  try {
    node = await createNodeRuntime({
      dataDir,
      storage: messages,
      modelGateway: { enabled: false, routeLoops: false },
      localNodeId: executorId.peerId,
      includeVscodeCli: false,
      llmProvider: provider,
      providerRegistry: registry,
      config: {
        defaultModelConfig: { providerId: provider.name, modelId: 'demo' },
        agents: [{
          id: 'agent',
          name: 'Test',
          description: 'Test',
          workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
          contributions: { prompts: [{ id: 'system', role: 'system', text: 'Read a page' }] },
          toolPolicy: { allowedTools: ['audit_write'] },
        }],
      },
      pairedConversationTools: route === 'owner-callback' ? paired : executor,
      wikiHost,
      agentToolLoop: {
        toolPermissions: { rules: [{ pattern: 'wiki_denied', action: 'deny' }] },
      },
      configureTools(tools) {
        tools.registerTool('audit_write', write, z.object({}).strict(), 'update');
        tools.setToolScriptAccess('audit_write', true);
      },
      toolPolicy: {
        admission: { defaultAction: 'allow', rules: [{ toolPattern: 'audit_write', action: 'require-approval' }] },
        approvalBroker: { requestApproval },
      },
    });
    const { runtime, storage } = node;
    handleAgentRpc = createAgentRuntimeDeviceRpcHandler({
      runtime,
      storage: storage as Parameters<typeof createAgentRuntimeDeviceRpcHandler>[0]['storage'],
      localNodeId: executorId.peerId,
      authorize: request => request.remotePeerId === ownerId.peerId,
      scheduledTaskHandler: vi.fn(),
    });
    await executor.start();
    await owner.start();
    const pairing = await owner.requestLocalPairing(executorId.peerId, { multiaddrs: executor.getMultiaddrs() });
    await executor.acceptPairing(pairing.sessionId);
    await owner.acceptPairing(pairing.sessionId);
    const client = createAgentDeviceRpcClient({ peerId: executorId.peerId, sendRpc: (...input) => owner.sendRpc(...input) });
    await client.createAgent({ conversationId, definitionId: 'agent' });
    const { runId } = await client.send({ conversationId, requestId: 'request', turnId: 'turn', message: 'Read pages' });
    const status = await vi.waitUntil(async () => {
      const current = await runtime.getRunStatus(runId);
      return current?.state === 'completed' || current?.state === 'failed' ? current : undefined;
    }, { timeout: 12_000 });
    expect(status.state, JSON.stringify(status.error)).toBe('completed');
    expect(list).toHaveBeenCalledOnce();
    expect(wikiHost.resolveConversationTools).not.toHaveBeenCalled();
    expect(wikiHost.resolveWorkflowHookHandlers).not.toHaveBeenCalled();
    expect(chat).toHaveBeenCalledTimes(2);
    const page = await storage.getFullContentMessagePage(conversationId, { limit: 32, maxBytes: 128 * 1024 });
    if (page.reset) throw new Error('Unexpected message reset');
    const results = page.items.flatMap(message => message.parts).filter(part => part.type === 'tool-result');
    expect(results.find(part => part.toolCallId === 'denied')).toMatchObject({ isError: true, result: 'Denied by tool permission' });
    expect(execute).toHaveBeenCalledTimes(2);
    const scope = { runId, conversationId, remotePeerId: executorId.peerId, expectedRevision: descriptor.revision, name: descriptor.name };
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ ...scope, callId: 'direct', args: { title: 'Direct' } }));
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ ...scope, callId: 'script:child:1', parentCallId: 'script', args: { title: 'Child' } }));
    expect(results.find(part => part.toolCallId === 'direct')).toMatchObject({ isError: false, result: 'page:Direct' });
    expect(results.find(part => part.toolCallId === 'script')).toMatchObject({ isError: false, result: 'page:Child' });
    if (route === 'owner-callback') {
      expect(results.find(part => part.parentCallId === 'script:child:1')).toMatchObject({ toolName: 'audit_write', isError: true });
    }
    const localCalls = route === 'owner-callback' ? 3 : 2;
    expect(requestApproval.mock.calls.every(([call]) => call.toolName === 'audit_write' && call.conversationId === conversationId)).toBe(true);
    expect(requestApproval).toHaveBeenCalledTimes(localCalls);
    expect(write).not.toHaveBeenCalled();
    expect(node.toolRegistry.getTool(descriptor.name)).toBeUndefined();
  } finally {
    await executor.stop();
    await owner.stop();
    await node?.stop();
    messages.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
