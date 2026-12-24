import type { Libp2p } from '@libp2p/interface';
import { multiaddr } from '@multiformats/multiaddr';
import { buffer } from 'node:stream/consumers';
import { expect, it, vi } from 'vitest';
import { createBrowserLibp2p } from '../browserLibp2pFactory.js';
import { createDeviceIdentity, PortableLibp2pDeviceNetworkService, readWikiGit, WIKI_GIT_PROTOCOL, type WikiGitAccess, type WikiGitHost } from '../index.js';
import { resolveRelayTransportManager } from '../network/relayTransport.js';
import { createNodeLibp2p } from '../nodeLibp2pFactory.js';
import { gitFixture } from './wikiGitFixture.js';

async function device(name: string, wikiGit?: WikiGitHost, dialOnly = false) {
  const mobile = name === 'phone';
  const identity = await createDeviceIdentity(mobile ? 'mobile' : 'desktop', name);
  let node: Libp2p;
  const service = new PortableLibp2pDeviceNetworkService({
    identity,
    wikiGit,
    nodeFactory: async options => {
      node = await (mobile ? createBrowserLibp2p : createNodeLibp2p)(options);
      return node;
    },
    enableMdns: false,
    listen: { addresses: mobile || dialOnly ? [] : ['/ip4/127.0.0.1/tcp/0/ws'] },
    // Even a permissive account authorizer must not bypass pairing.
    authorizer: { canOpenProtocol: async () => true },
  });
  return {
    service,
    identity,
    get node() {
      return node;
    },
  };
}
type Device = Awaited<ReturnType<typeof device>>;

async function pair(source: Device, target: Device) {
  const session = await source.service.requestLocalPairing(target.identity.peerId, { multiaddrs: target.service.getMultiaddrs() });
  await target.service.acceptPairing(session.sessionId);
  await source.service.acceptPairing(session.sessionId);
}

async function peers(host: WikiGitHost | undefined, relay: boolean) {
  const phone = await device('phone');
  const owner = await device('owner', host, relay);
  const via = relay ? await device('relay') : undefined;
  const devices = via ? [phone, owner, via] : [phone, owner];
  const close = () => Promise.allSettled(devices.map(peer => peer.service.stop()));
  try {
    await Promise.all(devices.map(peer => peer.service.start()));
    if (via) {
      await pair(owner, via);
      await pair(phone, via);
      const route = `/p2p/${via.identity.peerId}/p2p-circuit/p2p/${owner.identity.peerId}`;
      await vi.waitFor(async () => {
        const target = (await phone.service.listDevices()).find(item => item.peerId === owner.identity.peerId);
        expect(target?.multiaddrs).toContain(route);
      }, { timeout: 10_000 });
      expect((await phone.service.requestLocalPairing(owner.identity.peerId)).status).toBe('accepted');
    } else {
      await pair(phone, owner);
    }
    return { phone, owner, via, close };
  } catch (error) {
    await close();
    throw error;
  }
}

const advertise = { operation: 'advertise-upload-pack', workspaceId: 'wiki-1' } as const;

it('moves actual Git streams from a Cloud-directory circuit to a paired relay and then direct WS', async () => {
  const cloud = await device('directory relay');
  const { phone, owner, via, close } = await peers({
    authorize: () => true,
    async *read() {
      // Inspect the live stream, not the order of addresses or open connections.
      const carriers = phone.node.getConnections(owner.node.peerId).filter(connection => connection.streams.some(stream => stream.protocol === WIKI_GIT_PROTOCOL));
      if (carriers.length !== 1) throw new Error('expected_one_git_carrier');
      yield Buffer.from(carriers[0].remoteAddr.toString());
    },
  }, true);
  try {
    await cloud.service.start();
    await pair(owner, cloud);
    await pair(phone, cloud);
    const circuit = `/p2p/${cloud.identity.peerId}/p2p-circuit`;
    await vi.waitFor(() => {
      expect(owner.service.getMultiaddrs().some(address => address.includes(circuit))).toBe(true);
    }, { timeout: 10_000 });
    // A second real local HOP stands in for the directory relay. It is not
    // classified as a paired intermediary on the dialing end.
    phone.service.upsertTrustedDevice({ ...cloud.identity, trustMode: 'cloud-account' });
    const destination = owner.identity.peerId;
    const route = `${circuit}/p2p/${destination}`;
    phone.service.setCloudDeviceAddresses(destination, [route]);
    await phone.node.hangUp(owner.node.peerId);
    const existing = await phone.node.dial(multiaddr(route), { force: true });
    expect(existing.remoteAddr.toString()).toContain(circuit);
    const read = async () => (await buffer(readWikiGit(phone.service, destination, advertise))).toString();
    const privateRoute = `/p2p/${via!.identity.peerId}/p2p-circuit`;
    for (const carrier of await Promise.all([read(), read()])) expect(carrier).toContain(privateRoute);
    expect(existing.status).toBe('open');
    await resolveRelayTransportManager(owner.node)!.listen([multiaddr('/ip4/127.0.0.1/tcp/0/ws')]);
    const direct = owner.service.getMultiaddrs().find(address => !address.includes('/p2p-circuit') && address.includes('/ws/'));
    expect(direct).toBeDefined();
    phone.service.setCloudDeviceAddresses(destination, [route, direct!]);
    expect(await read()).toBe(direct);
    expect(existing.status).toBe('open');
  } finally {
    await Promise.allSettled([close(), cloud.service.stop()]);
  }
}, 30_000);

it('does not expose a Git protocol unless the owner opts in', async () => {
  const { phone, owner, close } = await peers(undefined, false);
  try {
    expect(owner.node.getProtocols()).not.toContain(WIKI_GIT_PROTOCOL);
    await expect(buffer(readWikiGit(phone.service, owner.identity.peerId, advertise))).rejects.toThrow();
  } finally {
    await close();
  }
}, 15_000);

it.each(['direct', 'private relay'])('clones and fetches binary Git objects over %s', async route => {
  const fixture = await gitFixture();
  try {
    const authorize = vi.fn(({ workspaceId }: WikiGitAccess) => workspaceId === 'wiki-1');
    const { phone, owner, via, close } = await peers({ authorize, read: fixture.read, bundle: fixture.bundle }, route === 'private relay');
    try {
      await fixture.exercise(phone.service, owner.identity.peerId);
      const addresses = phone.node.getConnections(owner.node.peerId).map(connection => connection.remoteAddr.toString());
      expect(addresses).toHaveLength(1);
      if (via) expect(addresses[0]).toContain(`/p2p/${via.identity.peerId}/p2p-circuit`);
      else expect(addresses[0]).not.toContain('/p2p-circuit');
      expect(authorize.mock.calls.map(([request]) => request.operation)).toEqual([
        'advertise-upload-pack',
        'upload-pack',
        'fetch-bundle',
        'advertise-upload-pack',
        'upload-pack',
      ]);
      for (const [access] of authorize.mock.calls) expect(access.remotePeerId).toBe(phone.identity.peerId);
    } finally {
      await close();
    }
  } finally {
    await fixture.dispose();
  }
}, 30_000);

it('denies missing workspace grants, malformed operations and paths before host access', async () => {
  const authorize = vi.fn(() => false);
  const read = vi.fn(async function*() {
    yield Uint8Array.of(1);
  });
  const { phone, owner, close } = await peers({ authorize, read }, false);
  try {
    const target = owner.identity.peerId;
    await expect(buffer(readWikiGit(phone.service, target, advertise))).rejects.toThrow();
    expect(authorize).toHaveBeenCalledOnce();
    for (const bytes of [Buffer.from([3, 1, 65]), Buffer.from('\x01\x04../x'), Buffer.from([1, 1, 65, 0]), Buffer.from([2, 8, 65])]) {
      const stream = await phone.service.openStream(target, WIKI_GIT_PROTOCOL);
      await stream.sink((async function*() {
        yield bytes;
      })());
      await expect(buffer(stream.source)).rejects.toThrow();
    }
    expect(authorize).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
  } finally {
    await close();
  }
}, 15_000);

it.each(['inbound', 'outbound'])('denies cloud-only trust %s', async direction => {
  const authorize = vi.fn(() => true);
  const { phone, owner, close } = await peers({
    authorize,
    async *read() {
      yield Uint8Array.of(1);
    },
  }, false);
  try {
    const [service, peer] = direction === 'inbound' ? [owner.service, phone.identity] as const : [phone.service, owner.identity] as const;
    const { peerId, publicKeyMultibase, platform, deviceName } = peer;
    service.upsertTrustedDevice({ peerId, publicKeyMultibase, platform, deviceName, trustMode: 'cloud-account', createdAt: Date.now() });
    await expect(buffer(readWikiGit(phone.service, owner.identity.peerId, advertise))).rejects.toThrow();
    expect(authorize).not.toHaveBeenCalled();
  } finally {
    await close();
  }
}, 15_000);

it.each(['caller abort', 'workspace revocation', 'unpair', 'host failure'])('does not accept a partial response on %s', async reason => {
  let hostSignal: AbortSignal | undefined;
  let fail!: () => void;
  const { phone, owner, close } = await peers({
    authorize: () => true,
    async *read({ signal }) {
      hostSignal = signal;
      const wait = new Promise<void>(resolve => {
        fail = resolve;
        signal.addEventListener('abort', () => {
          resolve();
        }, { once: true });
      });
      yield Uint8Array.of(0, 255, 128);
      await wait;
      if (!signal.aborted) throw new Error('private repository diagnostic');
    },
  }, false);
  try {
    const controller = new AbortController();
    const response = readWikiGit(phone.service, owner.identity.peerId, advertise, controller.signal);
    expect((await response.next()).value).toEqual(Uint8Array.of(0, 255, 128));
    owner.service.revokeWikiGit(phone.identity.peerId, 'unrelated');
    expect(hostSignal?.aborted).toBe(false);
    const pending = expect(response.next()).rejects.toThrow();
    if (reason === 'caller abort') controller.abort();
    else if (reason === 'workspace revocation') owner.service.revokeWikiGit(phone.identity.peerId, advertise.workspaceId);
    else if (reason === 'unpair') await owner.service.removeTrustedDevice(phone.identity.peerId);
    else fail();
    await pending;
    await vi.waitFor(() => {
      expect(hostSignal?.aborted).toBe(true);
    });
  } finally {
    await close();
  }
}, 15_000);

it('does not start a read after revocation during async authorization', async () => {
  let approve!: (allowed: boolean) => void;
  const read = vi.fn(async function*() {
    yield Uint8Array.of(1);
  });
  const { phone, owner, close } = await peers({
    authorize: () =>
      new Promise<boolean>(resolve => {
        approve = resolve;
      }),
    read,
  }, false);
  try {
    const pending = expect(buffer(readWikiGit(phone.service, owner.identity.peerId, advertise))).rejects.toThrow();
    await vi.waitFor(() => {
      expect(approve).toBeDefined();
    });
    owner.service.revokeWikiGit(phone.identity.peerId, advertise.workspaceId);
    approve(true);
    await pending;
    expect(read).not.toHaveBeenCalled();
  } finally {
    await close();
  }
}, 15_000);
