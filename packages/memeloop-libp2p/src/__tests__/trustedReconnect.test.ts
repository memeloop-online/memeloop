import type { Connection, Libp2p, Stream } from '@libp2p/interface';
import { peerIdFromString } from '@libp2p/peer-id';
import { type Multiaddr, multiaddr } from '@multiformats/multiaddr';
import { expect, it, vi } from 'vitest';
import { createBrowserLibp2p } from '../browserLibp2pFactory.js';
import { dialPeerRoutes } from '../network/dialPeerRoutes.js';
import { createDeviceIdentity, type Libp2pNodeFactoryOptions, PortableLibp2pDeviceNetworkService } from '../portableLibp2pDeviceNetworkService.js';

async function routes() {
  const target = peerIdFromString((await createDeviceIdentity('desktop', 'target')).peerId);
  const helper = await createDeviceIdentity('cli', 'helper');
  const relay = await createDeviceIdentity('cli', 'directory relay');
  const trusted = new Map([[helper.peerId, { ...helper, trustMode: 'local-pairing' as const }]]);
  const connection = (prefix: string) => ({
    status: 'open',
    remotePeer: target,
    remoteAddr: multiaddr(`${prefix}/p2p/${target.toString()}`),
    newStream: vi.fn(async () => ({}) as Stream),
  });
  const direct = connection('/ip4/127.0.0.1/tcp/43210/ws');
  const paired = connection(`/p2p/${helper.peerId}/p2p-circuit`);
  const cloud = connection(`/p2p/${relay.peerId}/p2p-circuit`);
  const connected = [cloud];
  const dial = vi.fn(async (_addresses: Multiaddr[]) => direct);
  const node = { getConnections: () => connected, peerStore: { get: async () => ({ addresses: [] }) }, dial } as unknown as Libp2p;
  const open = (addresses = [cloud, paired, direct]) => dialPeerRoutes(node, target, '/memeloop/rpc/2.0.0', addresses.map(c => c.remoteAddr.toString()), trusted);
  return { open, connected, dial, direct, paired, cloud };
}

it('backs off only failed upgrades on a live fallback and retries a new direct route immediately', async () => {
  const { open, dial, direct, paired, cloud } = await routes();
  dial.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
  await open();
  await open();
  expect(dial.mock.calls.map(([addresses]) => addresses.map(String))).toEqual([[String(direct.remoteAddr)], [String(paired.remoteAddr)]]);
  expect(cloud.newStream).toHaveBeenCalledTimes(2);
  direct.remoteAddr = multiaddr(`/ip4/127.0.0.1/tcp/43211/ws/p2p/${direct.remotePeer.toString()}`);
  await open();
  expect(direct.newStream).toHaveBeenCalledOnce();
});

it('reuses the best live circuit and falls back if opening its stream fails', async () => {
  const { open, connected, dial, paired, cloud } = await routes();
  connected.push(paired);
  await open([]);
  expect(paired.newStream).toHaveBeenCalledOnce();
  expect(cloud.newStream).not.toHaveBeenCalled();
  paired.newStream.mockRejectedValueOnce(new Error('closing'));
  await open([]);
  expect(cloud.newStream).toHaveBeenCalledOnce();
  expect(dial).not.toHaveBeenCalled();
});

it('retries higher routes after the cooldown without extending it on every read', async () => {
  const { open, dial, direct, cloud } = await routes();
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    dial.mockRejectedValueOnce(new Error('offline'));
    await open([direct]);
    vi.setSystemTime(Date.now() + 20_000);
    await open([direct]);
    expect(dial).toHaveBeenCalledOnce();
    expect(cloud.newStream).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + 10_001);
    await open([direct]);
    expect(direct.newStream).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('does not create a stream on a different tier returned by a concurrent PeerId dial', async () => {
  const { open, dial, direct, paired, cloud } = await routes();
  dial.mockResolvedValueOnce(cloud).mockResolvedValueOnce(direct);
  await open();
  expect(dial).toHaveBeenCalledTimes(2);
  expect(direct.newStream).toHaveBeenCalledOnce();
  expect(paired.newStream).not.toHaveBeenCalled();
  expect(cloud.newStream).not.toHaveBeenCalled();
});

it('permits paired browser WS routes, stops on cancellation and releases permission on unpair', async () => {
  const local = await createDeviceIdentity('mobile', 'phone');
  const remote = await createDeviceIdentity('desktop', 'desktop');
  const helper = await createDeviceIdentity('cli', 'helper');
  const ws = `/ip4/100.64.1.5/tcp/41001/ws/p2p/${remote.peerId}`;
  const circuit = `/p2p/${helper.peerId}/p2p-circuit/p2p/${remote.peerId}`;
  let node!: Libp2p;
  let options!: Libp2pNodeFactoryOptions;
  const service = new PortableLibp2pDeviceNetworkService({
    identity: local,
    trustedDevices: [{ ...remote, trustMode: 'local-pairing', multiaddrs: [ws, circuit] }, { ...helper, trustMode: 'local-pairing' }],
    nodeFactory: async input => {
      options = input;
      node = await createBrowserLibp2p(input);
      return node;
    },
  });
  try {
    await service.start();
    const controller = new AbortController();
    const dial = vi.spyOn(node, 'dial').mockImplementation(async (target, dialOptions) => {
      expect(Array.isArray(target) && target.map(address => address.toString())).toEqual([ws]);
      expect(options.isExplicitDialAddress!(ws)).toBe(true);
      controller.abort(new Error('cancelled_route'));
      dialOptions?.signal?.throwIfAborted();
      throw new Error('expected_cancellation');
    });
    await expect(service.openStream(remote.peerId, '/memeloop/rpc/2.0.0', { signal: controller.signal })).rejects.toThrow('cancelled_route');
    expect(dial).toHaveBeenCalledOnce();
    expect(options.denyRelayAddress!(circuit)).toBe(false);
    const cloud = await createDeviceIdentity('cli', 'cloud relay');
    const cloudCircuit = `/p2p/${cloud.peerId}/p2p-circuit/p2p/${remote.peerId}`;
    expect(options.denyRelayAddress!(cloudCircuit)).toBe(true);
    service.setCloudDeviceAddresses(remote.peerId, [cloudCircuit]);
    expect(options.denyRelayAddress!(cloudCircuit)).toBe(false);
    service.removeCloudDeviceAddresses(remote.peerId);
    expect(options.denyRelayAddress!(cloudCircuit)).toBe(true);
    await service.removeTrustedDevice(helper.peerId);
    expect(options.denyRelayAddress!(circuit)).toBe(true);
    await service.removeTrustedDevice(remote.peerId);
    expect(options.isExplicitDialAddress!(ws)).toBe(false);
  } finally {
    vi.restoreAllMocks();
    await service.stop();
  }
});

it('restores trusted invite addresses into the real peer store before the first RPC, without authorizing unrelated bootstrap peers', async () => {
  const local = await createDeviceIdentity('mobile', 'phone');
  const desktop = await createDeviceIdentity('desktop', 'desktop');
  const unrelated = await createDeviceIdentity('desktop', 'unrelated');
  const address = `/ip4/127.0.0.1/tcp/41001/ws/p2p/${desktop.peerId}`;
  const other = `/ip4/127.0.0.1/tcp/41002/ws/p2p/${unrelated.peerId}`;
  let node: Libp2p | undefined;
  let options: Libp2pNodeFactoryOptions | undefined;
  const service = new PortableLibp2pDeviceNetworkService({
    identity: local,
    bootstrapMultiaddrs: [address, other],
    trustedDevices: [{
      peerId: desktop.peerId,
      publicKeyMultibase: desktop.publicKeyMultibase,
      deviceName: 'desktop',
      platform: 'desktop',
      trustMode: 'local-pairing',
      createdAt: Date.now(),
      lastSeen: Date.now(),
    }],
    enableCircuitRelay: false,
    listen: { addresses: [], announce: [] },
    nodeFactory: async input => {
      options = input;
      // Remove asynchronous discovery so this proves restoration, not bootstrap timing.
      node = await createBrowserLibp2p({ ...input, bootstrapMultiaddrs: [] });
      return node;
    },
  });
  try {
    await service.start();
    const peer = await node!.peerStore.get(peerIdFromString(desktop.peerId));
    expect(peer.addresses.map(item => item.multiaddr.toString())).toContain('/ip4/127.0.0.1/tcp/41001/ws');
    expect(options!.isExplicitDialAddress!(address)).toBe(true);
    expect(options!.isExplicitDialAddress!(other)).toBe(false);
    await expect(node!.peerStore.get(peerIdFromString(unrelated.peerId))).rejects.toThrow();
    await service.removeTrustedDevice(desktop.peerId);
    expect(options!.isExplicitDialAddress!(address)).toBe(false);
  } finally {
    await service.stop();
  }
});

it('dials retained identity-bound routes even when real peer-store addresses expire despite being merged again', async () => {
  const local = await createDeviceIdentity('mobile', 'phone');
  const desktop = await createDeviceIdentity('desktop', 'desktop');
  const address = `/ip4/127.0.0.1/tcp/41001/ws/p2p/${desktop.peerId}`;
  let node: Libp2p | undefined;
  const service = new PortableLibp2pDeviceNetworkService({
    identity: local,
    bootstrapMultiaddrs: [address],
    trustedDevices: [{
      peerId: desktop.peerId,
      publicKeyMultibase: desktop.publicKeyMultibase,
      deviceName: 'desktop',
      platform: 'desktop',
      trustMode: 'local-pairing',
      createdAt: Date.now(),
      lastSeen: Date.now(),
    }],
    enableCircuitRelay: false,
    listen: { addresses: [], announce: [] },
    nodeFactory: async input => {
      node = await createBrowserLibp2p({ ...input, bootstrapMultiaddrs: [] });
      return node;
    },
  });
  try {
    await service.start();
    const target = peerIdFromString(desktop.peerId);
    expect((await node!.peerStore.get(target)).addresses).toHaveLength(1);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 3_600_001);
    expect((await node!.peerStore.get(target)).addresses).toHaveLength(0);
    const stream = { close: vi.fn().mockResolvedValue(undefined) } as unknown as Stream;
    const newStream = vi.fn(async () => stream);
    const dial = vi.spyOn(node!, 'dial').mockImplementation(async peer => {
      if (!Array.isArray(peer)) throw new Error('expected_retained_address');
      return { remoteAddr: peer[0], remotePeer: target, newStream } as unknown as Connection;
    });
    const controller = new AbortController();
    const result = await service.openStream(desktop.peerId, '/memeloop/rpc/2.0.0', { signal: controller.signal });
    expect(dial).toHaveBeenCalledOnce();
    const [routes, options] = dial.mock.calls[0];
    expect(Array.isArray(routes) && routes.map(item => item.toString())).toEqual([address]);
    expect(options).toMatchObject({ signal: controller.signal, force: true });
    expect(newStream).toHaveBeenCalledWith('/memeloop/rpc/2.0.0', { signal: controller.signal, runOnLimitedConnection: true });
    await result.close();
    expect(stream.close).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await service.stop();
  }
});
