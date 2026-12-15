import type { CircuitRelayService } from '@libp2p/circuit-relay-v2';
import type { Libp2p } from '@libp2p/interface';
import { multiaddr } from '@multiformats/multiaddr';
import { assertAgentDeviceRpcRequest, type DevicePlatform, type DeviceTrustStore, type LocalDeviceIdentity, type TrustedDeviceRecord } from 'memeloop';
import { expect, it, vi } from 'vitest';
import { createBrowserLibp2p } from '../browserLibp2pFactory.js';
import { createDeviceIdentity, PortableLibp2pDeviceNetworkService } from '../libp2pDeviceNetworkService.js';
import { createNodeLibp2p } from '../nodeLibp2pFactory.js';

async function device(platform: DevicePlatform, name: string, agentLoop = false, options: {
  dialOnly?: boolean;
  beforeSave?: (record: TrustedDeviceRecord) => void;
  restored?: { identity: LocalDeviceIdentity; records: Map<string, TrustedDeviceRecord> };
} = {}) {
  const identity = options.restored?.identity ?? await createDeviceIdentity(platform, name);
  const records = options.restored?.records ?? new Map<string, TrustedDeviceRecord>();
  const turns: Array<{ conversationId: string; turnId: string; caller: string; message: string }> = [];
  const trustStore: DeviceTrustStore = {
    loadTrustedDevices: async () => [...records.values()],
    saveTrustedDevice: async record => {
      options.beforeSave?.(record);
      records.set(record.peerId, record);
    },
    removeTrustedDevice: async peerId => {
      records.delete(peerId);
    },
  };
  let node: Libp2p;
  const service = new PortableLibp2pDeviceNetworkService({
    nodeFactory: async options => {
      node = await (platform === 'mobile' ? createBrowserLibp2p : createNodeLibp2p)(options);
      return node;
    },
    identity,
    trustStore,
    capabilities: { tools: [], mcpServers: [], hasWiki: false, agentLoop, imChannels: [], wikis: [] },
    listen: { addresses: platform === 'mobile' || options.dialOnly ? [] : ['/ip4/127.0.0.1/tcp/0', '/ip4/127.0.0.1/tcp/0/ws'] },
    enableMdns: false,
    rpcHandler: async ({ method, parameters, remotePeerId }) => {
      if (method !== 'memeloop.agent.runTurn') return { conversationId: name };
      assertAgentDeviceRpcRequest(method, parameters);
      const { conversationId, requestId, turnId, message } = parameters;
      turns.push({ conversationId, turnId, caller: remotePeerId, message });
      return { ok: true, state: 'accepted', conversationId, requestId, turnId, runId: `${name}:${turnId}` };
    },
  });
  return {
    identity,
    records,
    turns,
    service,
    get node() {
      return node;
    },
  };
}

type TestDevice = Awaited<ReturnType<typeof device>>;

it('retries a partially committed introduction without replacing the headless target’s existing approval', async () => {
  const target = await device('cli', 'MWC', true);
  const via = await device('desktop', 'Relay');
  let fail = true;
  const source = await device('mobile', 'Phone', false, {
    beforeSave: record => {
      if (record.peerId !== target.identity.peerId || !fail) return;
      fail = false;
      throw new Error('local_write_failed');
    },
  });
  const nodes = [source, via, target];
  try {
    await Promise.all(nodes.map(node => node.service.start()));
    await pair(source, via);
    await pair(via, target);
    await vi.waitFor(async () => {
      expect((await source.service.listDevices()).find(item => item.peerId === target.identity.peerId)?.introducedBy?.peerId).toBe(via.identity.peerId);
    });
    const request = () => source.service.requestLocalPairing(target.identity.peerId);
    await expect(request()).rejects.toThrow('local_write_failed');
    const approved = target.records.get(source.identity.peerId);
    expect(approved?.publicKeyMultibase).toBe(source.identity.publicKeyMultibase);
    expect(source.records.has(target.identity.peerId)).toBe(false);
    const retry = await request();
    expect(retry.status).toBe('accepted');
    expect(target.records.get(source.identity.peerId)).toBe(approved);
    expect((await target.service.listPairingSessions()).find(session => session.sessionId === retry.sessionId)?.status).toBe('accepted');
    await expect(source.service.sendRpc(target.identity.peerId, 'memeloop.chat.getMainConversation', {})).resolves.toEqual({ conversationId: 'MWC' });
    fail = true;
    await expect(source.service.removeTrustedDevice(target.identity.peerId)).rejects.toThrow('local_write_failed');
    expect((await source.service.listDevices()).find(item => item.peerId === target.identity.peerId)?.trusted).toBe(true);
    await source.service.removeTrustedDevice(target.identity.peerId);
    expect(source.records.get(target.identity.peerId)?.revokedAt).toEqual(expect.any(Number));
  } finally {
    await Promise.allSettled(nodes.map(node => node.service.stop()));
  }
}, 20_000);

it('keeps a Mac-to-phone conversation on MWC through a paired desktop relay after a cold phone restart', async () => {
  const relay = await device('desktop', 'Desktop relay', true);
  const mac = await device('desktop', 'Mac', false, { dialOnly: true });
  const phone = await device('mobile', 'Phone');
  const mwc = await device('cli', 'MWC', true, { dialOnly: true });
  const nodes = [relay, mac, phone, mwc];
  const route = `/p2p/${relay.identity.peerId}/p2p-circuit`;
  const conversationId = 'handoff';
  const submit = async (source: TestDevice, turnId: string, message: string) => {
    const requestId = `request:${turnId}`;
    await expect(source.service.sendRpc(mwc.identity.peerId, 'memeloop.agent.runTurn', {
      definitionId: 'memeloop:general-assistant',
      conversationId,
      turnId,
      message,
      requestId,
      userMessage: { content: message },
    }, { signal: AbortSignal.timeout(5_000) })).resolves.toEqual({
      ok: true,
      state: 'accepted',
      conversationId,
      requestId,
      turnId,
      runId: `MWC:${turnId}`,
    });
    expect(source.node.getConnections(mwc.node.peerId).map(connection => connection.remoteAddr.toString())).toEqual([expect.stringContaining(route)]);
  };
  try {
    await Promise.all(nodes.map(node => node.service.start()));
    await pair(mwc, relay);
    await pair(mac, relay);
    await pair(phone, relay);
    await vi.waitFor(() => {
      expect(mwc.service.getMultiaddrs().some(address => address.includes(route))).toBe(true);
    }, { timeout: 10_000 });
    for (const source of [mac, phone]) {
      await vi.waitFor(async () => {
        expect((await source.service.listDevices()).find(item => item.peerId === mwc.identity.peerId)).toMatchObject({
          trusted: false,
          capabilities: { agentLoop: true },
          introducedBy: { peerId: relay.identity.peerId },
        });
      }, { timeout: 10_000 });
      expect((await source.service.requestLocalPairing(mwc.identity.peerId)).status).toBe('accepted');
    }
    await submit(mac, 'turn-1', 'first');
    await mac.service.stop();
    await phone.service.stop();
    await vi.waitFor(() => {
      expect(relay.node.getConnections(mac.node.peerId)).toHaveLength(0);
      expect(relay.node.getConnections(phone.node.peerId)).toHaveLength(0);
      expect(mwc.node.getConnections(phone.node.peerId)).toHaveLength(0);
    }, { timeout: 5_000 });
    // No in-memory discovery state and no target address survive this restart.
    const reopened = await device('mobile', 'Phone', false, { restored: phone });
    nodes.push(reopened);
    await reopened.service.start();
    await reopened.service.connectLocalPairedDevice(relay.identity.peerId, { multiaddrs: relay.service.getMultiaddrs().filter(address => address.includes('/ws/')) });
    await vi.waitFor(async () => {
      expect((await reopened.service.listDevices()).find(item => item.peerId === mwc.identity.peerId)).toMatchObject({
        trusted: true,
        capabilities: { agentLoop: true },
        reachability: { state: 'nearby', paths: ['relay'] },
      });
    }, { timeout: 10_000 });
    await submit(reopened, 'turn-2', 'continue');
    expect(mwc.turns).toEqual([
      { conversationId, turnId: 'turn-1', caller: mac.identity.peerId, message: 'first' },
      { conversationId, turnId: 'turn-2', caller: phone.identity.peerId, message: 'continue' },
    ]);
    expect(relay.turns).toEqual([]);
  } finally {
    await Promise.allSettled(nodes.map(node => node.service.stop()));
  }
}, 45_000);

async function pair(source: TestDevice, target: TestDevice): Promise<void> {
  const session = await source.service.requestLocalPairing(target.identity.peerId, { multiaddrs: target.service.getMultiaddrs() });
  expect(session.status).toBe('pending');
  await target.service.acceptPairing(session.sessionId);
  await source.service.acceptPairing(session.sessionId);
}

it('requires fresh manual approval at both ends after both users unpair and restart', async () => {
  const a = await device('mobile', 'Phone');
  const b = await device('desktop', 'Desktop');
  const nodes = [a, b];
  try {
    await Promise.all(nodes.map(node => node.service.start()));
    await pair(a, b);
    await Promise.all([a.service.removeTrustedDevice(b.identity.peerId), b.service.removeTrustedDevice(a.identity.peerId)]);
    await Promise.all(nodes.map(node => node.service.stop()));
    const phone = await device('mobile', 'Phone', false, { restored: a });
    const desktop = await device('desktop', 'Desktop', false, { restored: b });
    nodes.push(phone, desktop);
    await Promise.all([phone.service.start(), desktop.service.start()]);
    const rpc = () => phone.service.sendRpc(b.identity.peerId, 'memeloop.chat.getMainConversation', {});
    await expect(rpc()).rejects.toThrow('device_not_trusted');
    const session = await phone.service.requestLocalPairing(b.identity.peerId, { multiaddrs: desktop.service.getMultiaddrs() });
    expect(session.status).toBe('pending');
    expect(await desktop.service.listPairingSessions()).toContainEqual(expect.objectContaining({ status: 'pending', confirmCode: session.confirmCode }));
    await desktop.service.acceptPairing(session.sessionId);
    await expect(rpc()).rejects.toThrow('device_not_trusted');
    await phone.service.acceptPairing(session.sessionId);
    await expect(rpc()).resolves.toEqual({ conversationId: 'Desktop' });
  } finally {
    await Promise.allSettled(nodes.map(node => node.service.stop()));
  }
}, 20_000);

it('discovers agent capabilities through a mutual peer and pairs once before bidirectional RPC', async () => {
  const a = await device('desktop', 'A');
  const b = await device('cli', 'B');
  const c = await device('desktop', 'C', true);
  const nodes = [a, b, c];
  try {
    await Promise.all(nodes.map(node => node.service.start()));
    await pair(a, b);
    await pair(b, c);
    await vi.waitFor(async () => {
      const candidate = (await a.service.listDevices()).find(item => item.peerId === c.identity.peerId);
      expect(candidate).toMatchObject({ trusted: false, displayName: 'C', capabilities: { agentLoop: true } });
    }, { timeout: 10_000 });
    expect(a.records.has(c.identity.peerId)).toBe(false);
    expect(c.records.has(a.identity.peerId)).toBe(false);

    // Neither a manual target address nor a second confirmation is supplied.
    const introduction = await a.service.requestLocalPairing(c.identity.peerId);
    expect(introduction.status).toBe('accepted');
    for (const [source, target] of [[a, c], [c, a]] as const) {
      expect(source.records.get(target.identity.peerId)).toMatchObject({
        peerId: target.identity.peerId,
        publicKeyMultibase: target.identity.publicKeyMultibase,
        trustMode: 'local-pairing',
      });
      await expect(source.service.sendRpc(target.identity.peerId, 'memeloop.chat.getMainConversation', {}))
        .resolves.toEqual({ conversationId: target.identity.deviceName });
    }
    await a.service.removeTrustedDevice(c.identity.peerId);
    await a.service.stop();
    const reopened = await device('desktop', 'A', false, { restored: a });
    nodes.push(reopened);
    await reopened.service.start();
    await reopened.service.connectLocalPairedDevice(b.identity.peerId, { multiaddrs: b.service.getMultiaddrs() });
    await expect(reopened.service.sendRpc(c.identity.peerId, 'memeloop.chat.getMainConversation', {})).rejects.toThrow('device_not_trusted');
    // Only an explicit pairing on the device that removed C can restore trust.
    await pair(reopened, c);
    await expect(reopened.service.sendRpc(c.identity.peerId, 'memeloop.chat.getMainConversation', {})).resolves.toEqual({ conversationId: 'C' });
  } finally {
    await Promise.allSettled(nodes.map(node => node.service.stop()));
  }
}, 30_000);

it('tears down an active circuit and only the revoked phone reservation when the relay unpairs it', async () => {
  const a = await device('mobile', 'Phone A');
  const b = await device('cli', 'Relay');
  const c = await device('mobile', 'Phone C', true);
  const nodes = [a, b, c];
  try {
    await Promise.all(nodes.map(node => node.service.start()));
    await pair(a, b);
    await pair(c, b);
    const route = `/p2p/${b.identity.peerId}/p2p-circuit`;
    await vi.waitFor(async () => {
      expect(c.service.getMultiaddrs().some(address => address.includes(route))).toBe(true);
      expect((await a.service.listDevices()).find(item => item.peerId === c.identity.peerId)).toMatchObject({ trusted: false });
    }, { timeout: 10_000 });
    expect((await a.service.requestLocalPairing(c.identity.peerId)).status).toBe('accepted');
    const rpc = () => a.service.sendRpc(c.identity.peerId, 'memeloop.chat.getMainConversation', {}, { signal: AbortSignal.timeout(5_000) });
    await expect(rpc()).resolves.toEqual({ conversationId: c.identity.deviceName });
    expect(a.node.getConnections(c.node.peerId).map(connection => connection.remoteAddr.toString()))
      .toEqual([expect.stringContaining(route)]);
    await a.node.hangUp(c.node.peerId);
    await expect(rpc()).resolves.toEqual({ conversationId: c.identity.deviceName });
    const reservations = (b.node.services.circuitRelay as CircuitRelayService).reservations;
    const unrelated = reservations.get(a.node.peerId);
    expect(unrelated).toBeDefined();
    expect(reservations.has(c.node.peerId)).toBe(true);
    await b.service.removeTrustedDevice(c.identity.peerId);
    expect(a.records.has(c.identity.peerId)).toBe(true);
    await expect(rpc()).rejects.toThrow();
    expect(reservations.get(a.node.peerId)).toBe(unrelated);
    expect(reservations.has(c.node.peerId)).toBe(false);
    await vi.waitFor(() => {
      expect(a.node.getConnections(c.node.peerId)).toHaveLength(0);
    });
  } finally {
    await Promise.allSettled(nodes.map(node => node.service.stop()));
  }
}, 30_000);

it('does not advertise a browser introducer as a relay but keeps the real direct address', async () => {
  const a = await device('desktop', 'A');
  const phone = await device('mobile', 'Browser');
  const c = await device('cli', 'C');
  const nodes = [a, phone, c];
  try {
    await Promise.all(nodes.map(node => node.service.start()));
    await pair(phone, a);
    await pair(phone, c);
    await vi.waitFor(async () => {
      const candidate = (await a.service.listDevices()).find(item => item.peerId === c.identity.peerId);
      expect(candidate?.multiaddrs).toContain(c.service.getMultiaddrs().find(address => !address.includes('/p2p-circuit')));
      expect(candidate?.multiaddrs?.some(address => address.includes(`/p2p/${phone.identity.peerId}/p2p-circuit`))).toBe(false);
      expect(candidate?.reachability.paths).toEqual(['direct']);
    });
    expect((await a.service.requestLocalPairing(c.identity.peerId)).status).toBe('accepted');
  } finally {
    await Promise.allSettled(nodes.map(node => node.service.stop()));
  }
}, 20_000);

it.each(['mobile', 'cli'] as const)('rejects retained circuits via a removed relay on %s even after restart, until manual re-pairing', async platform => {
  const a = await device(platform, 'A', false, { dialOnly: true });
  const b = await device('cli', 'Relay');
  const c = await device('mobile', 'C');
  const nodes = [a, b, c];
  try {
    await Promise.all(nodes.map(node => node.service.start()));
    await pair(a, b);
    await pair(c, b);
    const route = `/p2p/${b.identity.peerId}/p2p-circuit/p2p/${c.identity.peerId}`;
    await vi.waitFor(async () => {
      expect((await a.service.listDevices()).find(item => item.peerId === c.identity.peerId)?.multiaddrs).toContain(route);
    }, { timeout: 5_000 });
    expect((await a.service.requestLocalPairing(c.identity.peerId)).status).toBe('accepted');
    const rpc = (source: TestDevice) => source.service.sendRpc(c.identity.peerId, 'memeloop.chat.getMainConversation', {}, { signal: AbortSignal.timeout(5_000) });
    await expect(rpc(a)).resolves.toEqual({ conversationId: 'C' });
    await a.service.removeTrustedDevice(b.identity.peerId);
    await expect(rpc(a)).rejects.toThrow();
    await a.service.stop();
    const reopened = await device(platform, 'A', false, { dialOnly: true, restored: a });
    nodes.push(reopened);
    await reopened.service.start();
    // Seed the transport independently. The stale circuit must still be
    // denied by the underlying gater, not merely absent from the UI directory.
    const direct = b.service.getMultiaddrs().find(address => address.includes('/ws/') && !address.includes('/p2p-circuit'))!;
    const fullRoute = multiaddr(`${direct}/p2p-circuit/p2p/${c.identity.peerId}`);
    await reopened.node.peerStore.merge(c.node.peerId, { multiaddrs: [fullRoute] });
    await expect(reopened.node.dial(multiaddr(route))).rejects.toMatchObject({ name: 'DialDeniedError' });
    await expect(reopened.node.dial(c.node.peerId)).rejects.toMatchObject({ name: 'DialDeniedError' });
    await expect(rpc(reopened)).rejects.toThrow();
    await pair(reopened, b);
    await expect(rpc(reopened)).resolves.toEqual({ conversationId: 'C' });
  } finally {
    await Promise.allSettled(nodes.map(node => node.service.stop()));
  }
}, 30_000);
