import { describe, expect, it, vi } from 'vitest';
import { assertDeviceRpcRequest } from '../../../device-network/registeredDeviceRpc.js';
import { createPairedScriptDevices, createScriptToolsRpcHandler, SCRIPT_TOOLS_RPC_METHODS, SCRIPT_TOOLS_RPC_REGISTRATIONS } from '../../../device-network/scriptToolsRpc.js';
import type { TrustedDeviceRecord } from '../../../device-network/types.js';
import { createScriptToolApi, runScript, type ScriptTools } from '../../../scripts.js';

function fixture() {
  const peers = new Map<string, TrustedDeviceRecord>();
  for (const peerId of ['caller', 'target', 'cloud', 'removed']) {
    peers.set(peerId, {
      peerId,
      deviceName: peerId,
      platform: 'cli',
      publicKeyMultibase: 'private-to-host',
      createdAt: 1,
      trustMode: peerId === 'cloud' ? 'cloud-account' : 'local-pairing',
      ...(peerId === 'removed' && { locallyUnpaired: true }),
    });
  }
  const getTrustedDevice = (id: string) => peers.get(id);
  const tool = { name: 'file-read', parameters: { type: 'object' }, searchContext: 'host-only' };
  const call = vi.fn<ScriptTools['call']>(async (_name, args) => args.path);
  const remote = { list: vi.fn(() => [tool, { name: 'run-tool-script' }, { name: 'blocked' }]), call };
  const resolveTools = vi.fn(async () => remote);
  const handler = createScriptToolsRpcHandler({ getTrustedDevice, resolveTools });
  const sendRpc = vi.fn(async (id: string, method: string, parameters: unknown, options?: { signal?: AbortSignal }) => {
    expect(id).toBe('target');
    assertDeviceRpcRequest(method, parameters, SCRIPT_TOOLS_RPC_REGISTRATIONS);
    return handler({ method, parameters, remotePeerId: 'caller', signal: options?.signal });
  });
  const scriptDevices = createPairedScriptDevices({
    localNodeId: 'caller',
    getTrustedDevice,
    sendRpc,
    listDevices: () => [...peers.values()].map(peer => ({ ...peer, displayName: peer.deviceName })),
  });
  const tools = {
    list: () => [{ name: 'local-only' }],
    call: vi.fn(async () => 'local result'),
    scriptDevices,
    deviceScope: { conversationId: 'chat', allows: (name: string) => name !== 'blocked' },
  };
  return { peers, call, remote, resolveTools, handler, sendRpc, tools };
}

describe('script device selection', () => {
  it('keeps local discovery and invocation available without a network in both script modes', async () => {
    const tools = { list: () => [{ name: 'local-only' }], call: vi.fn(async () => 'ok') };
    const result = await runScript({
      tools,
      script: `export default async ({tools}) => {
      const devices = await tools.devices();
      return [devices, await tools.on(devices[0].nodeId).call("local-only")];
    }`,
    });
    expect(result).toEqual([[{ nodeId: 'local', local: true }], 'ok']);
    await expect(runScript({ tools, script: ({ tools }) => tools.on('local').call('local-only') })).resolves.toBe('ok');
    await expect(runScript({ tools, script: 'export default ({tools}) => tools.on().call("local-only")' })).rejects.toThrow('nodeId');
    await expect(runScript({ tools, script: ({ tools }) => tools.on('unknown').call('local-only') })).rejects.toThrow('unavailable');
    expect(tools.call).toHaveBeenCalledTimes(2);
  });

  it('routes real worker requests and limits discovery to the public, allowed catalog', async () => {
    const { tools, call, sendRpc } = fixture();
    const result = await runScript({
      tools,
      script: `export default async ({tools}) => {
      const devices = await tools.devices();
      const target = tools.on(devices[1].nodeId);
      return [devices, await target.tree(), await target.tree("file"), (await target.search("读取")).items,
        await target.describe("file-read"), await target.call("file-read", {path:"test"}), await tools.on("caller").call("local-only")];
    }`,
    });
    expect(result).toEqual([
      [{ nodeId: 'caller', local: true }, { nodeId: 'target', local: false, displayName: 'target', platform: 'cli' }],
      [{ root: 'file', count: 1 }],
      [{ name: 'file-read' }],
      [{ name: 'file-read' }],
      { name: 'file-read', parameters: { type: 'object' } },
      'test',
      'local result',
    ]);
    expect(call).toHaveBeenCalledOnce();
    expect(sendRpc).toHaveBeenCalledTimes(5);
  });

  it('rechecks the initiating run before listing peers and after approval, without forwarding its credentials', async () => {
    const { tools, sendRpc, call } = fixture();
    const authorize = vi.fn(async () => {});
    const api = createScriptToolApi({
      ...tools,
      deviceScope: {
        ...tools.deviceScope,
        authorize,
        async prepareCall(_name, parameters) {
          authorize.mockRejectedValue(new Error('requester revoked'));
          return parameters;
        },
      },
    }, new AbortController().signal);
    await api.devices();
    expect(authorize).toHaveBeenCalledOnce();
    const target = api.on('target');
    await target.tree();
    expect(sendRpc.mock.calls[0][2]).toEqual({ version: 1, requestId: expect.any(String), conversationId: 'chat' });
    await expect(target.call('file-read')).rejects.toThrow('requester revoked');
    await expect(api.devices()).rejects.toThrow('requester revoked');
    expect(sendRpc).toHaveBeenCalledOnce();
    expect(call).not.toHaveBeenCalled();
  });

  it('cannot reuse discovery after revocation, invoke hidden tools, or present a cloud grant', async () => {
    const { tools, peers, call, handler, sendRpc, remote } = fixture();
    const api = createScriptToolApi(tools, new AbortController().signal);
    const target = api.on('target');
    for (const id of ['unknown', 'cloud', 'removed']) await expect(api.on(id).tree()).rejects.toThrow('rpc_permission_denied');
    for (const name of ['blocked', 'run-tool-script', 'runToolScript']) await expect(target.call(name)).rejects.toThrow('rpc_permission_denied');
    expect(sendRpc).not.toHaveBeenCalled();
    await target.describe('file-read');
    remote.list.mockReturnValueOnce([]);
    await expect(target.call('file-read')).rejects.toThrow('rpc_permission_denied');
    const request = { method: SCRIPT_TOOLS_RPC_METHODS.call, remotePeerId: 'caller', parameters: { version: 1, requestId: 'id', name: 'file-read', args: {} } };
    await expect(handler({ ...request, presentedGrant: {} as never })).rejects.toThrow('rpc_permission_denied');
    await expect(handler({ ...request, parameters: { ...request.parameters, remotePeerId: 'caller' } })).rejects.toThrow('invalid_script_tools_request');
    peers.get('caller')!.revokedAt = 0;
    await expect(target.call('file-read')).rejects.toThrow('rpc_permission_denied');
    peers.delete('target');
    await expect(target.call('file-read')).rejects.toThrow('rpc_permission_denied');
    expect(call).not.toHaveBeenCalled();
    expect(tools.call).not.toHaveBeenCalled();
  });

  it('cancels the remote operation when the script is stopped and never retries it', async () => {
    const { tools, call } = fixture();
    const controller = new AbortController();
    let started!: (signal: AbortSignal) => void;
    const ready = new Promise<AbortSignal>(resolve => {
      started = resolve;
    });
    call.mockImplementationOnce((_name, _args, signal) =>
      new Promise((_resolve, reject) => {
        started(signal);
        signal.addEventListener('abort', () => {
          reject(signal.reason instanceof Error ? signal.reason : new Error('stopped'));
        }, { once: true });
      })
    );
    const pending = runScript({ tools, signal: controller.signal, script: 'export default ({tools}) => tools.on("target").call("file-read")' });
    const remote = await ready;
    controller.abort(new Error('stop'));
    await expect(pending).rejects.toThrow('stop');
    expect(remote.aborted).toBe(true);
    expect(call).toHaveBeenCalledOnce();
  });
});
