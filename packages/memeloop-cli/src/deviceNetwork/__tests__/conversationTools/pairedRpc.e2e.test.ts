import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDeviceIdentity, Libp2pDeviceNetworkService } from '@memeloop/libp2p';
import { createAgentRuntimeDeviceRpcHandler, type ILLMProvider, ProviderRegistry, type ToolInvocationContext } from 'memeloop';
import {
  CONVERSATION_TOOLS_RPC_METHODS as methods,
  CONVERSATION_TOOLS_RPC_REGISTRATIONS,
  type ConversationToolsRpcHost,
  createAgentDeviceRpcClient,
  createConversationToolsRpcHandler,
  createPairedConversationToolsBridge,
  type DeviceRpcHandler,
  isConversationToolsRpcMethod,
} from 'memeloop/device-network';
import { runScript } from 'memeloop/scripts';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { createNodeRuntime } from '../../../runtime/nodeRuntime.js';
import { SQLiteAgentStorage } from '../../../storage/sqliteStorage.js';
import { FileDeviceTrustStore } from '../../trustStore.js';

const conversationId = 'demo-chat';
const tool = {
  name: 'wiki_save',
  revision: 'demo:v1',
  source: { type: 'ai-tool', origin: 'local', tiddlerTitle: 'Save.js', language: 'fr-CA' } as const,
  description: 'Save a synthetic page',
  parameters: { type: 'object' },
};
const lookupSchema = { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false };
const args = { title: 'Example' };
const scriptCallId = 'save-1';
const toolCallId = `${scriptCallId}:child:1`;
const transport = {
  enableMdns: false,
  enableCircuitRelay: false,
  listen: { addresses: ['/ip4/127.0.0.1/tcp/0'] },
  rpcMethods: CONVERSATION_TOOLS_RPC_REGISTRATIONS,
};

function nodeDirectory(role: 'owner' | 'executor') {
  const directory = mkdtempSync(join(tmpdir(), `wiki-tools-${role}-`));
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

describe('paired Wiki tools over loopback Noise RPC', () => {
  it('routes every registered method through the public conversation tool API', () => {
    expect(CONVERSATION_TOOLS_RPC_REGISTRATIONS.map(entry => entry.method)).toEqual(Object.values(methods));
    for (const method of [methods.list, methods.listScoped, methods.execute, methods.child]) expect(isConversationToolsRpcMethod(method)).toBe(true);
    expect(isConversationToolsRpcMethod(`${methods.child}.other`)).toBe(false);
  });

  const scenarios = ['success', 'lost-ack', 'cancel', 'old-owner', 'v1-owner', 'mjs', 'mjs-denied', 'mjs-cancel'] as const;
  it.each(scenarios)('runs a real owner-initiated turn: %s', async scenario => {
    const mjs = scenario.startsWith('mjs');
    const ownerId = await createDeviceIdentity('desktop', 'Synthetic owner');
    const executorId = await createDeviceIdentity('cli', 'Synthetic executor');
    const ownerDir = nodeDirectory('owner');
    const executorDir = nodeDirectory('executor');
    // The executor lives for exactly one turn. Keep both trust stores on disk
    // for the owner's reconnect, but don't charge SQLite fsyncs to RPC timeouts.
    const storage = new SQLiteAgentStorage({ filename: ':memory:' });
    onTestFinished(() => {
      storage.close();
    });
    const receipts = new Map<string, string>();
    const write = vi.fn(() => 'saved-demo-page');
    const lookup = vi.fn(async (input: Record<string, unknown>, invocation: ToolInvocationContext) => {
      if (scenario === 'mjs-cancel') {
        const signal = invocation.signal!;
        signal.throwIfAborted();
        await new Promise<void>(resolve => {
          signal.addEventListener('abort', () => {
            resolve();
          }, { once: true });
        });
        signal.throwIfAborted();
      }
      return { result: { page: input.title } };
    });
    const childRequests: unknown[] = [];
    const execute = vi.fn<ConversationToolsRpcHost['execute']>(async call => {
      if (mjs) {
        return runScript({
          input: call.args,
          tools: call.tools,
          signal: call.signal,
          script: `export default async ({input, tools}) => {
            const groups = await Promise.all((await tools.tree()).map(({root}) => tools.tree(root, {limit: 100})));
            const names = groups.flat().map(tool => tool.name);
            const hidden = await tools.search('disabledDemo');
            const blocked = await Promise.allSettled([tools.describe('disabledDemo'), tools.call('disabledDemo', input)]);
            if (blocked.some(result => result.status !== 'rejected')) throw new Error('Disabled tool exposed');
            const {parameters} = await tools.describe('lookupDemo');
            const answer = await tools.call('lookupDemo', input);
            return {result: {names, parameters, answer, hidden}};
          }`,
        });
      }
      const key = JSON.stringify([call.remotePeerId, call.conversationId, call.runId, call.callId]);
      if (receipts.has(key)) return receipts.get(key);
      if (scenario !== 'cancel') receipts.set(key, write());
      if (scenario === 'cancel' || scenario === 'lost-ack') {
        // Hold the response until the actual stream closes (lost ACK or caller cancellation).
        const { signal } = call;
        if (!signal) throw new Error('Missing RPC signal');
        signal.throwIfAborted();
        await new Promise<void>(resolve => {
          signal.addEventListener('abort', () => {
            resolve();
          }, { once: true });
        });
        signal.throwIfAborted();
      }
      return receipts.get(key);
    });
    const list = vi.fn<ConversationToolsRpcHost['list']>(async () => [
      tool,
      { ...tool, name: 'wiki_save_copy', source: { ...tool.source, tiddlerTitle: 'Copy.js', language: 'de' } },
    ]);
    const legacyMethods = transport.rpcMethods.filter(entry => entry.method === methods.list || entry.method === methods.execute);
    const owner: Libp2pDeviceNetworkService = new Libp2pDeviceNetworkService({
      ...transport,
      rpcMethods: scenario === 'old-owner' ? [] : scenario === 'v1-owner' ? legacyMethods : transport.rpcMethods,
      identity: ownerId,
      trustStore: new FileDeviceTrustStore(join(ownerDir, 'trust.json')),
      rpcHandler: createConversationToolsRpcHandler({
        authorize: context => context.remotePeerId === executorId.peerId && context.conversationId === conversationId,
        sendRpc: (peer, method, parameters, options) => {
          childRequests.push(parameters);
          return owner.sendRpc(peer, method, parameters, options);
        },
        list,
        execute,
      }),
    });
    let release!: () => void;
    const resume = new Promise<void>(resolve => {
      release = resolve;
    });
    const chat = vi.fn<ILLMProvider['chat']>(async function*(request) {
      if (request.messages.at(-1)?.role === 'user' && request.tools?.some(item => item.name === 'run-tool-script')) {
        const source = `export default async ({tools}) => {
          const first = await tools.search('wiki_save', {limit: 1});
          const [save] = first.items;
          if (!save) return 'No paired save tool';
          const {parameters, source} = await tools.describe(save.name);
          const last = await tools.search('wiki_save', {offset: first.nextOffset, limit: 1});
          if (first.total !== 2 || first.nextOffset !== 1 || last.nextOffset !== undefined || last.items[0]?.source.language !== 'de')
            throw new Error('Invalid paired search page');
          const absent = await tools.search('zzNoMatch');
          if (save.source?.language !== 'fr-CA' || source?.language !== 'fr-CA' || absent.missedByLanguage['fr-CA'] !== 1 || absent.missedByLanguage.de !== 1)
            throw new Error('Paired source language lost');
          if (parameters.type !== 'object') throw new Error('Missing paired tool schema');
          return tools.call(save.name, ${JSON.stringify(args)});
        }`;
        yield { type: 'tool-call', toolCallId: scriptCallId, toolName: 'run-tool-script', input: { source } };
        yield { type: 'finish', finishReason: 'tool-calls' };
      } else {
        if (scenario === 'lost-ack') await resume;
        yield { type: 'text-delta', id: 'answer', text: 'Done' };
        yield { type: 'finish', finishReason: 'stop' };
      }
    });
    const provider = { name: 'synthetic', chat };
    const registry = new ProviderRegistry();
    registry.register({ ownerId: 'test', kind: 'host' }, provider, {
      models: [{ modelId: 'demo', wireModelId: 'demo', apiMode: 'chat-completions' }],
    });
    const executor: Libp2pDeviceNetworkService = new Libp2pDeviceNetworkService({
      ...transport,
      identity: executorId,
      trustStore: new FileDeviceTrustStore(join(executorDir, 'trust.json')),
      rpcHandler: request => request.method === methods.child ? bridge.childRpc(request) : handleAgentRpc(request),
    });
    const bridge = createPairedConversationToolsBridge(executor);
    const runtime = await createNodeRuntime({
      storage,
      localNodeId: executorId.peerId,
      trustClass: 'trusted',
      includeVscodeCli: false,
      logger: { warn: vi.fn(), error: vi.fn() },
      llmProvider: provider,
      providerRegistry: registry,
      config: {
        defaultModelConfig: { providerId: provider.name, modelId: 'demo' },
        agents: [{
          id: 'agent',
          name: 'Demo',
          description: 'Demo',
          workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
          contributions: { prompts: [{ id: 'system', role: 'system', text: 'Save a page' }] },
          toolPolicy: { allowedTools: ['lookupDemo', 'privateDemo', 'disabledDemo', 'run-tool-script'], disabledTools: ['disabledDemo'] },
          version: '1',
        }],
      },
      configureTools(registry) {
        registry.registerTool('lookupDemo', lookup, lookupSchema);
        registry.setToolScriptAccess!('lookupDemo', true);
        registry.registerTool('privateDemo', vi.fn());
        registry.registerTool('disabledDemo', vi.fn());
        registry.setToolScriptAccess!('disabledDemo', true);
      },
      pairedConversationTools: bridge,
    });
    onTestFinished(() => runtime.stop());
    if (scenario === 'mjs-denied') {
      runtime.context.agentToolLoop!.toolPermissions = { default: 'allow', rules: [{ pattern: 'lookupDemo', action: 'deny' }] };
    }
    const handleAgentRpc: DeviceRpcHandler = createAgentRuntimeDeviceRpcHandler({
      runtime: runtime.runtime,
      storage,
      localNodeId: executorId.peerId,
      authorize: request => request.remotePeerId === ownerId.peerId,
      scheduledTaskHandler: async () => {
        throw new Error('Unexpected scheduled task');
      },
    });
    const client = createAgentDeviceRpcClient({ peerId: executorId.peerId, sendRpc: (...input) => owner.sendRpc(...input) });
    try {
      await executor.start();
      await owner.start();
      const pairing = await owner.requestLocalPairing(executorId.peerId, { multiaddrs: executor.getMultiaddrs() });
      await executor.acceptPairing(pairing.sessionId);
      await owner.acceptPairing(pairing.sessionId);
      await client.createAgent({ conversationId, definitionId: 'agent' });
      const { runId } = await client.send({ conversationId, requestId: 'request-1', turnId: 'turn-1', message: 'Save Example' });
      if (scenario === 'old-owner') {
        await vi.waitFor(async () => {
          expect(await storage.get(runId)).toMatchObject({ state: 'completed', requestPeerId: ownerId.peerId });
        }, { timeout: 5000 });
        expect(chat).toHaveBeenCalledTimes(2);
        expect(JSON.stringify(chat.mock.calls[1][0].messages.at(-1))).toContain('No paired save tool');
        expect(chat.mock.calls[0][0].tools ?? []).not.toContainEqual(expect.objectContaining({ name: tool.name }));
        expect(list).not.toHaveBeenCalled();
        expect(execute).not.toHaveBeenCalled();
        return;
      }
      await vi.waitFor(() => {
        expect(execute).toHaveBeenCalledOnce();
      }, { timeout: 5000 });
      expect(await storage.get(runId)).toMatchObject({ conversationId, requestPeerId: ownerId.peerId });
      const scope = { conversationId, runId, remotePeerId: executorId.peerId };
      expect(list).toHaveBeenCalledOnce();
      expect(list).toHaveBeenCalledWith(expect.objectContaining(scope));
      expect(chat.mock.calls[0][0].tools?.map(item => item.name)).toEqual(['run-tool-script']);
      expect(execute).toHaveBeenCalledWith(expect.objectContaining({
        ...scope,
        name: tool.name,
        expectedRevision: tool.revision,
        callId: toolCallId,
        args,
      }));
      const signal = execute.mock.calls[0][0].signal;
      if (mjs) {
        if (scenario === 'mjs-cancel') {
          await vi.waitFor(() => {
            expect(lookup).toHaveBeenCalledOnce();
          }, { timeout: 5000 });
          // The genuine callback is still live here: rejection must not depend on parent cleanup.
          const callback = childRequests[1] as Record<string, unknown>;
          await expect(owner.sendRpc(executorId.peerId, methods.child, callback)).rejects.toThrow('rpc_permission_denied');
          const forged = [
            { capabilityId: 'wrong' },
            { conversationId: 'other' },
            { runId: 'other' },
            { parentCallId: 'other' },
            { name: 'privateDemo' },
            { name: 'disabledDemo' },
            { name: 'run-tool-script' },
          ];
          for (const patch of forged) {
            const request = { ...callback, callId: 'another', ...patch };
            await expect(owner.sendRpc(executorId.peerId, methods.child, request)).rejects.toThrow('rpc_permission_denied');
          }
          await expect(bridge.childRpc({ remotePeerId: 'another', method: methods.child, parameters: { ...callback, callId: 'another' } }))
            .rejects.toThrow('rpc_permission_denied');
          expect((await client.cancel({ runId })).ok).toBe(true);
          await vi.waitFor(async () => {
            expect(lookup.mock.calls[0][1].signal?.aborted).toBe(true);
            expect((await storage.get(runId))?.state).toBe('cancelled');
          });
        } else {
          await vi.waitFor(async () => {
            expect((await storage.get(runId))?.state).toBe('completed');
          }, { timeout: 5000 });
          const page = await storage.getFullContentMessagePage(conversationId, { limit: 20, maxBytes: 64 * 1024 });
          if (page.reset) throw new Error('Unexpected reset');
          expect(JSON.stringify(page.items)).not.toContain((childRequests[0] as { capabilityId: string }).capabilityId);
          const children = page.items.flatMap(message => message.parts).filter(part =>
            (part.type === 'tool-result' || part.type === 'tool-call') && part.parentCallId === toolCallId
          );
          expect(children).toMatchObject([
            { type: 'tool-call', toolCallId: `${toolCallId}:child:1`, toolName: 'lookupDemo' },
            { type: 'tool-result', toolCallId: `${toolCallId}:child:1`, isError: scenario === 'mjs-denied' },
          ]);
          if (scenario === 'mjs') {
            expect(lookup).toHaveBeenCalledWith(args, expect.objectContaining({ conversationId, runId, parentCallId: toolCallId, toolCallId: `${toolCallId}:child:1` }));
            const result = page.items.find(message => message.role === 'tool' && !message.metadata?.parentCallId);
            const payload = JSON.parse(result!.content);
            expect(payload.hidden).toEqual({ items: [], total: 0, missed: payload.names.length, missedByLanguage: { de: 1, und: payload.names.length - 1 } });
            expect(payload).toMatchObject({ names: expect.arrayContaining(['lookupDemo', 'wiki_save_copy']), parameters: lookupSchema, answer: { page: args.title } });
            for (const name of ['privateDemo', 'disabledDemo', tool.name, 'run-tool-script']) expect(payload.names).not.toContain(name);
          } else {
            expect(lookup).not.toHaveBeenCalled();
          }
        }
        const childScope = { conversationId, runId, parentCallId: toolCallId, name: 'lookupDemo' };
        expect(childRequests).toMatchObject([{ ...childScope, operation: 'lookup' }, { ...childScope, args }]);
        expect(childRequests[0]).not.toHaveProperty('args');
        expect(JSON.stringify(childRequests)).not.toContain('export default');
        for (const request of childRequests) await expect(owner.sendRpc(executorId.peerId, methods.child, request)).rejects.toThrow('rpc_permission_denied');
        expect(lookup).toHaveBeenCalledTimes(scenario === 'mjs-denied' ? 0 : 1);
        return;
      }
      if (scenario === 'v1-owner') expect(execute.mock.calls[0][0].tools).toBeUndefined();
      if (scenario === 'cancel') {
        expect((await client.cancel({ runId })).ok).toBe(true);
        await vi.waitFor(() => {
          expect(signal?.aborted).toBe(true);
        });
        expect(write).not.toHaveBeenCalled();
      } else if (scenario === 'lost-ack') {
        await owner.stop();
        await vi.waitFor(() => {
          expect(chat).toHaveBeenCalledTimes(2);
        }, { timeout: 5000 });
        expect(JSON.stringify(chat.mock.calls[1][0].messages)).toContain(`conversation_tool_outcome_unknown:${toolCallId}`);
        expect((await storage.get(runId))?.state).toBe('running');
        await owner.start();
        await executor.connectLocalPairedDevice(ownerId.peerId, { multiaddrs: owner.getMultiaddrs() });
        expect(execute).toHaveBeenCalledOnce();
        // Explicit reconciliation of the same logical call; never auto-repeat a lost write.
        const [recovered] = await runtime.context.resolveConversationTools!(conversationId, runId);
        await expect(recovered.execute(args, { conversationId, runId, toolCallId })).resolves.toBe('saved-demo-page');
        expect(execute).toHaveBeenCalledTimes(2);
        expect(write).toHaveBeenCalledOnce();
        release();
      } else {
        await vi.waitFor(() => {
          expect(chat).toHaveBeenCalledTimes(2);
        });
        expect(JSON.stringify(chat.mock.calls[1][0].messages)).toContain('saved-demo-page');
        expect(write).toHaveBeenCalledOnce();
      }
      await vi.waitFor(async () => {
        expect((await storage.get(runId))?.state).toBe(scenario === 'cancel' ? 'cancelled' : 'completed');
      });
      expect(await runtime.context.resolveConversationTools!(conversationId, runId)).toEqual([]);
    } finally {
      release();
      await Promise.all([owner.stop(), executor.stop()]);
    }
  });
});
