import type { Libp2p } from '@libp2p/interface';
import { assertAgentDeviceRpcRequest, type DevicePlatform, type DeviceTrustStore, type LocalDeviceIdentity, type TrustedDeviceRecord } from 'memeloop';
import { expect, it, vi } from 'vitest';
import { createBrowserLibp2p } from '../browserLibp2pFactory.js';
import { createDeviceIdentity, PortableLibp2pDeviceNetworkService } from '../libp2pDeviceNetworkService.js';
import { createNodeLibp2p } from '../nodeLibp2pFactory.js';

async function device(platform: DevicePlatform, name: string, agentLoop = false, options: {
  dialOnly?: boolean;
  restored?: { identity: LocalDeviceIdentity; records: Map<string, TrustedDeviceRecord> };
} = {}) {
  const identity = options.restored?.identity ?? await createDeviceIdentity(platform, name);
  const records = options.restored?.records ?? new Map<string, TrustedDeviceRecord>();
  const turns: Array<{ conversationId: string; turnId: string; caller: string; message: string }> = [];
  const trustStore: DeviceTrustStore = {
    loadTrustedDevices: async () => [...records.values()],
    saveTrustedDevice: async record => {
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

it('carries RPC between two dial-only phones and blocks a new circuit after the relay unpairs the destination', async () => {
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
    await a.node.hangUp(c.node.peerId);
    await b.service.removeTrustedDevice(c.identity.peerId);
    expect(a.records.has(c.identity.peerId)).toBe(true);
    expect(b.node.getConnections(c.node.peerId)).not.toHaveLength(0);
    await expect(rpc()).rejects.toThrow();
    expect(a.node.getConnections(c.node.peerId)).toHaveLength(0);
  } finally {
    await Promise.allSettled(nodes.map(node => node.service.stop()));
  }
}, 30_000);
