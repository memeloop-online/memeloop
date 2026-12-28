import {
  type AgentDeviceRpcSend,
  type AgentRunRecord,
  assertDeviceRpcRequest,
  CONVERSATION_TOOLS_RPC_METHODS as methods,
  CONVERSATION_TOOLS_RPC_REGISTRATIONS as registrations,
  type ConversationToolsRpcHost,
  createConversationToolsRpcClient,
  createConversationToolsRpcHandler,
  type DeviceConnectionGrant,
  type ILLMProvider,
  isConversationToolsRpcMethod,
  ProviderRegistry,
  type TrustedDeviceRecord,
} from 'memeloop';
import { createPairedConversationToolsResolver } from 'memeloop/device-network';
import { describe, expect, it, vi } from 'vitest';
import { SQLiteAgentStorage } from '../../storage/sqliteStorage.js';
import { TerminalSessionManager } from '../../terminal/index.js';
import { createNodeRuntime } from '../nodeRuntime.js';

const scope = { conversationId: 'chat', runId: 'run' };
const invocation = { ...scope, toolCallId: 'call-1' };
const descriptor = { name: 'wiki_lookup', description: 'Find a page', revision: 'wiki-a:v1', parameters: { type: 'object' } };
const call = { ...scope, name: descriptor.name, expectedRevision: descriptor.revision, callId: invocation.toolCallId, args: { title: 'Demo' } };
const owner = 'paired-owner';

function fixture() {
  const run: AgentRunRecord = {
    ...scope,
    state: 'running',
    requestPeerId: owner,
    definitionId: 'agent',
    turnId: 'turn',
    requestId: 'request',
    payloadDigest: 'digest',
    acceptedAt: 1,
    updatedAt: 2,
  };
  const trust: TrustedDeviceRecord = {
    peerId: owner,
    trustMode: 'local-pairing',
    platform: 'desktop',
    deviceName: 'Owner',
    createdAt: 1,
    publicKeyMultibase: 'public',
  };
  const get = vi.fn(async (id: string) => id === run.runId ? run : undefined);
  const getTrustedDevice = vi.fn((id: string) => id === owner ? trust : undefined);
  const authorize = vi.fn<ConversationToolsRpcHost['authorize']>(async context => context.remotePeerId === 'executor');
  const list = vi.fn<ConversationToolsRpcHost['list']>(async () => [descriptor]);
  const execute = vi.fn<ConversationToolsRpcHost['execute']>(async ({ args }) => ({ found: args.title }));
  const handler = createConversationToolsRpcHandler({ authorize, list, execute });
  const sendRpc = vi.fn<AgentDeviceRpcSend>(async (peerId, method, parameters, options) => {
    expect(peerId).toBe(owner);
    expect(options?.presentedGrant).toBeUndefined();
    assertDeviceRpcRequest(method, parameters, registrations);
    return handler({ remotePeerId: 'executor', method, parameters, signal: options?.signal });
  });
  const resolve = createPairedConversationToolsResolver({ get }, 'executor', { getTrustedDevice, sendRpc });
  return { run, trust, get, getTrustedDevice, authorize, list, execute, handler, sendRpc, resolve };
}

describe('ordinary paired conversation tools', () => {
  it.each(['trusted', 'restricted', 'quarantine'] as const)('binds the SQLite run owner only on ordinary nodes: %s', async trustClass => {
    const f = fixture();
    const wikiHost = { resolveConversationTools: vi.fn(async () => []), resolveWorkflowHookHandlers: vi.fn(async () => []) };
    const storage = new SQLiteAgentStorage({ filename: ':memory:' });
    const chat = vi.fn<ILLMProvider['chat']>(async function*(request) {
      if (request.messages.at(-1)?.role === 'user') {
        yield { type: 'tool-call', toolCallId: call.callId, toolName: descriptor.name, input: call.args };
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
    const runtime = await createNodeRuntime({
      storage,
      localNodeId: 'executor',
      trustClass,
      terminalManager: new TerminalSessionManager(),
      includeVscodeCli: false,
      llmProvider: provider,
      providerRegistry: registry,
      config: {
        defaultModelConfig: { providerId: 'synthetic', modelId: 'demo' },
        agents: [{
          id: 'agent',
          name: 'Demo',
          description: 'Demo',
          workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
          contributions: { prompts: [{ id: 'system', role: 'system', text: 'Read a page' }] },
        }],
      },
      pairedConversationTools: { getTrustedDevice: f.getTrustedDevice, sendRpc: f.sendRpc },
      wikiHost,
    });
    try {
      for (const name of ['terminal.execute', 'bash', 'read_file', 'write_file', 'edit_file']) {
        expect(runtime.toolRegistry.getTool(name)).toBeUndefined();
        expect(runtime.toolRegistry.canCallFromScript?.(name)).toBe(false);
      }
      for (const name of ['terminal-start', 'file-read', 'file-write', 'file-edit']) {
        expect(runtime.toolRegistry.getTool(name)).toBeTypeOf('function');
        expect(runtime.toolRegistry.canCallFromScript?.(name)).toBe(trustClass === 'trusted');
      }
      if (trustClass === 'trusted') {
        expect(runtime.context.resolveConversationTools?.executionRoute).toBeUndefined();
        expect(runtime.context.resolveWorkflowHookHandlers).toBeTypeOf('function');
        await runtime.runtime.createAgent({ conversationId: 'chat', definitionId: 'agent' });
        const { runId } = await runtime.runtime.sendMessage({ conversationId: 'chat', requestPeerId: owner, message: 'Read Demo' });
        await vi.waitFor(async () => {
          expect((await storage.get(runId))?.state).toBe('completed');
        });
        expect(f.list).toHaveBeenCalledOnce();
        expect(f.execute).toHaveBeenCalledWith(expect.objectContaining({ ...call, runId, signal: expect.any(AbortSignal) }));
        expect(chat).toHaveBeenCalledTimes(2);
        // Known-name calls still route to the paired owner without advertising
        // its conversation-specific schema as a native provider tool.
        expect(chat.mock.calls[0][0].tools?.map(tool => tool.name)).toEqual(['run-tool-script']);
        expect(await runtime.context.resolveConversationTools!('chat', runId)).toEqual([]);
        expect(await runtime.context.resolveWorkflowHookHandlers!({ conversationId: 'chat', runId, points: ['test.before@1'] })).toEqual([]);
        expect(runtime.toolRegistry.getTool(descriptor.name)).toBeUndefined();
      } else {
        expect(runtime.context.resolveConversationTools).toBeUndefined();
        expect(runtime.context.resolveWorkflowHookHandlers).toBeUndefined();
        expect(f.sendRpc).not.toHaveBeenCalled();
      }
      expect(wikiHost.resolveConversationTools).not.toHaveBeenCalled();
      expect(wikiHost.resolveWorkflowHookHandlers).not.toHaveBeenCalled();
    } finally {
      await runtime.stop();
      storage.close();
    }
  });

  it('uses only the durable requester and pins the revision and invocation across duplicate deliveries', async () => {
    const f = fixture();
    const [tool] = await f.resolve('chat', 'run');
    expect(f.list).toHaveBeenCalledWith(expect.objectContaining({ ...scope, remotePeerId: 'executor' }));
    expect(Object.keys(tool).sort()).toEqual(['description', 'execute', 'name', 'parameters']);
    const { signal } = new AbortController();
    const child = { ...invocation, parentCallId: 'parent', signal };
    const receipts = new Map<string, unknown>();
    const write = vi.fn(() => ({ saved: true }));
    f.execute.mockImplementation(async ({ callId }) => {
      if (!receipts.has(callId)) receipts.set(callId, write());
      return receipts.get(callId);
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(tool.execute(call.args, child)).resolves.toEqual({ saved: true });
      expect(f.execute).toHaveBeenLastCalledWith({ ...call, remotePeerId: 'executor', parentCallId: 'parent', signal });
    }
    expect(write).toHaveBeenCalledOnce();
    expect(f.authorize).toHaveBeenCalledTimes(3);
    expect(f.getTrustedDevice.mock.calls.every(([id]) => id === owner)).toBe(true);
    expect(f.sendRpc.mock.calls.map(([, method]) => method)).toEqual([methods.list, methods.execute, methods.execute]);
  });

  it('does not discover from local, missing, unrelated, cancelled or non-running runs', async () => {
    const f = fixture();
    expect(await f.resolve('chat')).toEqual([]);
    expect(f.get).not.toHaveBeenCalled();
    expect(await f.resolve('chat', 'missing')).toEqual([]);
    expect(await f.resolve('other', 'run')).toEqual([]);
    for (const state of ['accepted', 'queued', 'completed', 'cancelled', 'failed'] as const) {
      f.run.state = state;
      expect(await f.resolve('chat', 'run')).toEqual([]);
    }
    f.run.state = 'running';
    f.run.cancelRequestedAt = 3;
    expect(await f.resolve('chat', 'run')).toEqual([]);
    delete f.run.cancelRequestedAt;
    f.run.requestPeerId = 'executor';
    expect(await f.resolve('chat', 'run')).toEqual([]);
    expect(f.getTrustedDevice).not.toHaveBeenCalled();
    expect(f.sendRpc).not.toHaveBeenCalled();
  });

  it('rejects cloud-only, missing, mismatched and revoked trust before dialing', async () => {
    const f = fixture();
    const records: Array<TrustedDeviceRecord | undefined> = [
      undefined,
      { ...f.trust, trustMode: 'cloud-account' },
      { ...f.trust, peerId: 'another' },
      { ...f.trust, revokedAt: 0 },
      { ...f.trust, locallyUnpaired: true },
    ];
    for (const record of records) {
      f.getTrustedDevice.mockReturnValueOnce(record);
      expect(await f.resolve('chat', 'run')).toEqual([]);
    }
    expect(f.sendRpc).not.toHaveBeenCalled();
  });

  it('discards stale discovery and fences cross-run execution, owner changes and revocation', async () => {
    const f = fixture();
    f.list.mockImplementationOnce(async () => {
      f.run.state = 'completed';
      return [descriptor];
    });
    expect(await f.resolve('chat', 'run')).toEqual([]);
    f.run.state = 'running';
    const [tool] = await f.resolve('chat', 'run');
    for (const wrong of [{ ...invocation, conversationId: 'other' }, { ...invocation, runId: 'other' }]) {
      await expect(tool.execute({}, wrong)).rejects.toThrow('conversation_tool_owner_unavailable');
    }
    f.run.requestPeerId = 'another';
    f.getTrustedDevice.mockReturnValueOnce({ ...f.trust, peerId: 'another' });
    await expect(tool.execute({}, invocation)).rejects.toThrow('conversation_tool_owner_unavailable');
    f.run.requestPeerId = owner;
    f.trust.revokedAt = 3;
    await expect(tool.execute({}, invocation)).rejects.toThrow('conversation_tool_owner_unavailable');
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.sendRpc).toHaveBeenCalledTimes(2);
  });

  it('only treats a missing list method as an old peer', async () => {
    const f = fixture();
    for (const message of ['rpc_method_not_found', `rpc_method_not_found:${methods.list}`]) {
      f.sendRpc.mockRejectedValueOnce(new Error(message));
      expect(await f.resolve('chat', 'run')).toEqual([]);
    }
    for (const message of ['rpc_permission_denied', 'rpc_handler_failed', 'rpc_method_not_found:other', 'offline']) {
      f.sendRpc.mockRejectedValueOnce(new Error(message));
      await expect(f.resolve('chat', 'run')).rejects.toThrow(message);
    }
  });

  it('propagates cancellation before and during execution without retrying', async () => {
    const f = fixture();
    const [tool] = await f.resolve('chat', 'run');
    const cancel = new AbortController();
    const context = { ...invocation, signal: cancel.signal };
    f.execute.mockImplementationOnce(async ({ signal }) => {
      expect(signal).toBe(cancel.signal);
      cancel.abort(new Error('stopped'));
      return 'late reply';
    });
    await expect(tool.execute({}, context)).rejects.toThrow('stopped');
    await expect(tool.execute({}, context)).rejects.toThrow('stopped');
    expect(f.execute).toHaveBeenCalledOnce();
  });

  it('reports uncertain effects after loss or a mismatched receipt and never replays automatically', async () => {
    const f = fixture();
    const [tool] = await f.resolve('chat', 'run');
    const send = f.sendRpc.getMockImplementation()!;
    f.sendRpc.mockImplementationOnce(async (...input) => {
      await send(...input);
      throw new Error('rpc_stream_closed');
    });
    await expect(tool.execute(call.args, invocation)).rejects.toThrow('conversation_tool_outcome_unknown:call-1');
    expect(f.execute).toHaveBeenCalledOnce();
    const receipt = { version: 1, ...scope, name: call.name, expectedRevision: call.expectedRevision, callId: call.callId, result: 'wrong' };
    for (const key of ['conversationId', 'runId', 'expectedRevision', 'name', 'callId']) {
      f.sendRpc.mockResolvedValueOnce({ ...receipt, [key]: 'different' });
      await expect(tool.execute(call.args, invocation)).rejects.toThrow('conversation_tool_outcome_unknown');
    }
    expect(f.sendRpc).toHaveBeenCalledTimes(7);
  });

  it('generates distinct fallback IDs for separate invocations without a persisted ID', async () => {
    const f = fixture();
    const [tool] = await f.resolve('chat', 'run');
    await tool.execute(call.args, scope);
    await tool.execute(call.args, scope);
    const ids = f.execute.mock.calls.map(([request]) => request.callId);
    expect(new Set(ids).size).toBe(2);
    expect(ids.every(id => id.length > 0)).toBe(true);
  });
});

describe('portable conversation tool host boundary', () => {
  it('requires explicit registration, transport identity, local authorization and the exact wire shape', async () => {
    const f = fixture();
    const input = { remotePeerId: 'executor', method: methods.execute, parameters: { ...call, version: 1 } };
    expect(isConversationToolsRpcMethod(methods.list)).toBe(true);
    expect(isConversationToolsRpcMethod('other')).toBe(false);
    expect(() => {
      assertDeviceRpcRequest(methods.execute, input.parameters);
    }).toThrow('rpc_method_not_found');
    for (const patch of [{ version: 2 }, { remotePeerId: owner }, { callId: '' }, { args: [] }, { name: '' }, { expectedRevision: '' }]) {
      const parameters = { ...input.parameters, ...patch };
      expect(() => {
        assertDeviceRpcRequest(methods.execute, parameters, registrations);
      }).toThrow();
      await expect(f.handler({ ...input, parameters })).rejects.toThrow();
    }
    await expect(f.handler({ ...input, presentedGrant: {} as DeviceConnectionGrant })).rejects.toThrow('rpc_permission_denied');
    await expect(f.handler({ ...input, remotePeerId: 'other' })).rejects.toThrow('rpc_permission_denied');
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('rejects duplicate, executable, unversioned and cross-conversation catalogs', async () => {
    const f = fixture();
    const client = createConversationToolsRpcClient({ peerId: owner, sendRpc: f.sendRpc });
    const invalid = [
      [descriptor, descriptor],
      [{ ...descriptor, source: 'export default () => 1' }],
      [{ ...descriptor, revision: '' }],
      [{ ...descriptor, parameters: [] }],
      [{ ...descriptor, execute: vi.fn() }],
    ];
    for (const tools of invalid) {
      f.sendRpc.mockResolvedValueOnce({ ...scope, version: 1, tools });
      await expect(client.list(scope)).rejects.toThrow();
    }
    f.sendRpc.mockResolvedValueOnce({ ...scope, version: 1, conversationId: 'other', tools: [descriptor] });
    await expect(client.list(scope)).rejects.toThrow('invalid_conversation_tool_response');
    expect(f.execute).not.toHaveBeenCalled();
  });
});
