import { describe, expect, it, vi } from 'vitest';
import { runScript, type ScriptTools } from '../../scripts.js';
import { CONVERSATION_TOOLS_RPC_METHODS as methods, createConversationToolChildBridge, createConversationToolsRpcHandler } from '../conversationToolsRpc.js';

const scope = { conversationId: 'conversation', runId: 'run' };
const parent = { ...scope, peerId: 'owner', callId: 'parent' };
const execute = { version: 1, ...scope, name: 'workflow', callId: parent.callId, expectedRevision: 'v1', args: {} };
const parameters = { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] };

describe('paired script schema lookup', () => {
  it('grants only summaries, reads one schema on demand and calls another tool directly', async () => {
    const bridge = createConversationToolChildBridge();
    const description = 'Read a page. '.repeat(40);
    const source = { type: 'ai-tool', origin: 'shadow', pluginTitle: '$:/plugins/author/calendar', tiddlerTitle: 'Lookup.js', language: 'fr' } as const;
    const readSchema = vi.fn(() => parameters);
    const call = vi.fn(async () => 'ok');
    const tools: ScriptTools = {
      list: () => [
        {
          name: 'read',
          description,
          source,
          get parameters() {
            return readSchema();
          },
        },
        {
          name: 'write',
          get parameters() {
            throw new Error('unexpected schema access');
          },
        },
        { name: 'run-tool-script' },
        { name: 'run-tool-script' },
      ],
      call,
    };
    const childRpc = vi.fn(bridge.childRpc);
    const handler = createConversationToolsRpcHandler({
      authorize: () => true,
      list: async () => [],
      sendRpc: async (_peer, method, body, options) => childRpc({ remotePeerId: parent.peerId, method, parameters: body, signal: options?.signal }),
      execute: async ({ tools }) =>
        runScript({
          tools,
          script: `export default async ({tools}) => {
            const matches = await tools.search('calendar');
            const details = await tools.describe('read');
            return [matches, details, await tools.call('write')];
          }`,
        }),
    });
    const response = await bridge.withChildScope({ ...parent, tools }, async () => true, async children => {
      expect(children.catalog).toEqual([{ name: 'read', description: expect.any(String), source }, { name: 'write' }]);
      expect(children.catalog[0].description!.length).toBeLessThanOrEqual(160);
      expect(readSchema).not.toHaveBeenCalled();
      return handler({ remotePeerId: 'executor', method: methods.execute, parameters: { ...execute, children } });
    });
    expect(response).toMatchObject({
      result: [{ items: [{ name: 'read', source }], total: 1, missed: 1, missedByLanguage: { und: 1 } }, { name: 'read', description, parameters, source }, 'ok'],
    });
    expect(readSchema).toHaveBeenCalledOnce();
    expect(childRpc.mock.calls.map(([request]) => request.parameters)).toMatchObject([{ operation: 'lookup', name: 'read' }, { name: 'write', args: {} }]);
    expect(call).toHaveBeenCalledOnce();
    expect(call).toHaveBeenCalledWith('write', {}, expect.any(AbortSignal));
  });

  it('binds lookup to the same peer, live grant, replay guard and current permissions as execution', async () => {
    const bridge = createConversationToolChildBridge();
    const get = vi.fn((name: string) => name === 'read' ? { name, parameters } : undefined);
    const call = vi.fn();
    const tools = { list: () => [{ name: 'read' }], get, call };
    const authorized = vi.fn(async () => true);
    const request = (body: Record<string, unknown>, remotePeerId = parent.peerId) => bridge.childRpc({ method: methods.child, parameters: body, remotePeerId });
    const base = { version: 1, ...scope, parentCallId: parent.callId, callId: 'request', name: 'read', operation: 'lookup' };
    let expired: Record<string, unknown> = {};
    await bridge.withChildScope({ ...parent, tools }, authorized, async ({ capabilityId }) => {
      const lookup = { ...base, capabilityId };
      expired = { ...lookup, callId: 'late' };
      await expect(request(lookup, 'other')).rejects.toThrow('rpc_permission_denied');
      for (const patch of [{ runId: 'other' }, { conversationId: 'other' }, { parentCallId: 'other' }, { capabilityId: 'other' }, { name: 'disabled' }]) {
        await expect(request({ ...lookup, ...patch })).rejects.toThrow('rpc_permission_denied');
      }
      await expect(request({ ...lookup, args: {} })).rejects.toThrow('invalid_rpc_params');
      await expect(request({ ...lookup, operation: 'unknown', args: {} })).rejects.toThrow('invalid_rpc_params');
      authorized.mockResolvedValueOnce(false);
      await expect(request(lookup)).rejects.toThrow('rpc_permission_denied');
      expect(get).not.toHaveBeenCalled();
      await expect(request(lookup)).resolves.toMatchObject({ definition: { name: 'read', parameters } });
      await expect(request(lookup)).rejects.toThrow('rpc_permission_denied');
      const invocation = { ...scope, version: 1, parentCallId: parent.callId, capabilityId, callId: lookup.callId, name: 'read', args: {} };
      await expect(request(invocation)).rejects.toThrow('rpc_permission_denied');
      get.mockReturnValue(undefined);
      await expect(request({ ...lookup, callId: 'revoked' })).rejects.toThrow('rpc_permission_denied');
      await expect(request({ ...invocation, callId: 'revoked-call' })).rejects.toThrow('rpc_permission_denied');
    });
    await expect(request(expired)).rejects.toThrow('rpc_permission_denied');
    expect(call).not.toHaveBeenCalled();
  });

  it('discards a lookup if the parent is cancelled while the schema is being resolved', async () => {
    const bridge = createConversationToolChildBridge();
    const stop = new AbortController();
    const tools: ScriptTools = {
      list: () => [{ name: 'read' }],
      async describe(name, signal) {
        stop.abort();
        expect(signal.aborted).toBe(true);
        return { name, parameters };
      },
      call: vi.fn(),
    };
    await bridge.withChildScope({ ...parent, tools, signal: stop.signal }, async () => true, async ({ capabilityId }) => {
      const lookup = { version: 1, ...scope, parentCallId: parent.callId, capabilityId, callId: 'lookup', name: 'read', operation: 'lookup' };
      await expect(bridge.childRpc({ method: methods.child, remotePeerId: parent.peerId, parameters: lookup })).rejects.toMatchObject({ name: 'AbortError' });
    });
    expect(tools.call).not.toHaveBeenCalled();
  });

  it('accepts legacy inline definitions but rejects a substituted lookup response without ever retrying as a call', async () => {
    const sendRpc = vi.fn(async (_peer: string, _method: string, body: unknown) => {
      const { name, parentCallId, callId } = body as Record<string, string>;
      return { version: 1, ...scope, name, parentCallId, callId, definition: { name: 'other', parameters } };
    });
    const handler = createConversationToolsRpcHandler({
      authorize: () => true,
      list: async () => [],
      sendRpc,
      execute: async ({ tools }) => runScript({ tools, script: `export default ({tools}) => tools.describe('read')` }),
    });
    const request = (entry: { name: string; parameters?: unknown; source?: unknown }) =>
      handler({
        remotePeerId: 'executor',
        method: methods.execute,
        parameters: { ...execute, children: { capabilityId: 'grant', catalog: [entry] } },
      });
    for (const language of [42, '  ', null]) {
      const source = { type: 'ai-tool', origin: 'local', tiddlerTitle: 'Read.js', language };
      await expect(request({ name: 'read', source })).rejects.toThrow('invalid_rpc_params');
    }
    await expect(request({ name: 'read', parameters })).resolves.toMatchObject({ result: { name: 'read', parameters } });
    expect(sendRpc).not.toHaveBeenCalled();
    await expect(request({ name: 'read' })).rejects.toThrow('rpc_handler_failed');
    expect(sendRpc).toHaveBeenCalledOnce();
    expect(sendRpc.mock.calls[0][2]).toMatchObject({ operation: 'lookup', name: 'read' });
  });
});
