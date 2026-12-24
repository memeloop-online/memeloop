import type { ILLMProvider } from 'memeloop';
import { createDeviceModelProvider, createDeviceModelStreamHandler, listDeviceModelAccounts } from 'memeloop/device-network/portable';
import { expect, it, vi } from 'vitest';
import { createBrowserLibp2p } from '../browserLibp2pFactory.js';
import { createDeviceIdentity, PortableLibp2pDeviceNetworkService } from '../libp2pDeviceNetworkService.js';
import { createNodeLibp2p } from '../nodeLibp2pFactory.js';

const model = { modelId: 'alias', wireModelId: 'upstream', apiMode: 'responses' } as const;
const delta = { type: 'text-delta', id: 'a', text: 'hello' } as const;
const finish = { type: 'finish', finishReason: 'stop' } as const;

async function fixture(chat: ILLMProvider['chat'], options: { mobileOwner?: boolean; permissive?: boolean } = {}) {
  const mobile = await createDeviceIdentity('mobile', 'Phone');
  const desktop = await createDeviceIdentity('desktop', 'Desktop');
  const [caller, owner] = options.mobileOwner ? [desktop, mobile] : [mobile, desktop];
  const transport = (identity: typeof mobile) => ({
    identity,
    nodeFactory: identity === mobile ? createBrowserLibp2p : createNodeLibp2p,
    listen: { addresses: identity === mobile ? [] : ['/ip4/127.0.0.1/tcp/0/ws'] },
    enableMdns: false,
    authorizer: options.permissive ? { canOpenProtocol: async () => true } : undefined,
  });
  const isSharedWith = vi.fn((peerId: string) => peerId === caller.peerId);
  const listAccounts = vi.fn(async () => [{
    providerId: 'local',
    providerType: 'openai',
    enabled: true,
    baseUrl: 'https://private.invalid',
    secretRef: 'private-ref',
    models: [model],
  }]);
  const handler = createDeviceModelStreamHandler({
    isSharedWith,
    listAccounts,
    resolveLocal: async () => ({ ...model, providerId: 'local', parameters: {}, provider: { name: 'local', chat } }),
  });
  const server = new PortableLibp2pDeviceNetworkService({ ...transport(owner), modelHandler: handler });
  const client = new PortableLibp2pDeviceNetworkService(transport(caller));
  const close = () => Promise.allSettled([client.stop(), server.stop()]);
  try {
    await Promise.all([client.start(), server.start()]);
    const [phone, host] = options.mobileOwner ? [server, client] : [client, server];
    const session = await phone.requestLocalPairing(desktop.peerId, { multiaddrs: host.getMultiaddrs() });
    await host.acceptPairing(session.sessionId);
    await phone.acceptPairing(session.sessionId);
  } catch (error) {
    await close();
    throw error;
  }
  const provider = createDeviceModelProvider(client, owner.peerId, 'local');
  async function stream(signal?: AbortSignal) {
    const response = await provider.chat({
      providerId: 'local',
      logicalModelId: model.modelId,
      wireModelId: model.wireModelId,
      apiMode: model.apiMode,
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      signal,
    });
    if (typeof response !== 'object' || !(Symbol.asyncIterator in response)) throw new Error('expected a stream');
    return response[Symbol.asyncIterator]();
  }
  const list = () => listDeviceModelAccounts(client, owner.peerId);
  return { caller, owner, server, client, handler, listAccounts, isSharedWith, list, stream, close };
}

it.each([true, false])('requires explicit owner permission and streams only public model data (mobile owner: %s)', async mobileOwner => {
  const f = await fixture(async function*(request) {
    expect(request.messages).toEqual([{ role: 'user', content: 'hi' }]);
    yield delta;
    yield finish;
  }, { mobileOwner });
  try {
    f.isSharedWith.mockReturnValue(false);
    await expect(f.list()).rejects.toThrow();
    expect(f.listAccounts).not.toHaveBeenCalled();
    expect(f.isSharedWith).toHaveBeenCalledWith(f.caller.peerId);
    f.isSharedWith.mockReturnValue(true);
    const accounts = await f.list();
    expect(accounts).toMatchObject([{ providerId: 'local', models: [{ modelId: 'alias' }] }]);
    expect(JSON.stringify(accounts)).not.toContain('private');
    const iterator = await f.stream();
    expect((await iterator.next()).value).toEqual(delta);
    expect((await iterator.next()).value).toEqual(finish);
    expect((await iterator.next()).done).toBe(true);
  } finally {
    await f.close();
  }
});

it.each(['caller cancellation', 'owner revocation', 'unpairing', 'caller shutdown', 'owner shutdown'])('interrupts the provider on %s', async action => {
  let providerSignal: AbortSignal | undefined;
  const f = await fixture(async function*(request) {
    providerSignal = request.signal;
    yield delta;
    await new Promise<void>(resolve => {
      if (request.signal?.aborted) resolve();
      else {request.signal?.addEventListener('abort', () => {
          resolve();
        }, { once: true });}
    });
    yield finish;
  });
  try {
    const controller = new AbortController();
    const iterator = await f.stream(controller.signal);
    expect((await iterator.next()).value).toEqual(delta);
    expect(providerSignal?.aborted).toBe(false);
    const pending = expect(iterator.next()).rejects.toThrow();
    if (action === 'caller cancellation') controller.abort();
    else if (action === 'owner revocation') f.handler.revoke(f.caller.peerId);
    else if (action === 'caller shutdown') await f.client.stop();
    else if (action === 'owner shutdown') await f.server.stop();
    else await f.server.removeTrustedDevice(f.caller.peerId);
    await pending;
    await vi.waitFor(() => {
      expect(providerSignal?.aborted).toBe(true);
    });
  } finally {
    await f.close();
  }
});

it.each(['inbound', 'outbound'])('rejects cloud-only trust %s even with permissive authorization', async direction => {
  const f = await fixture(async () => 'unused', { permissive: true });
  try {
    const [network, peer] = direction === 'inbound' ? [f.server, f.caller] as const : [f.client, f.owner] as const;
    network.upsertTrustedDevice({
      peerId: peer.peerId,
      publicKeyMultibase: peer.publicKeyMultibase,
      platform: peer.platform,
      deviceName: peer.deviceName,
      trustMode: 'cloud-account',
      createdAt: Date.now(),
    });
    await expect(f.list()).rejects.toThrow();
    expect(f.isSharedWith).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});
