import { type Libp2p, UnsupportedProtocolError } from '@libp2p/interface';
import { ARTIFACT_STREAM_PROTOCOL, type ArtifactStreamProvider, readArtifactStream } from 'memeloop/device-network/portable';
import { buffer } from 'node:stream/consumers';
import { expect, it, vi } from 'vitest';
import { createBrowserLibp2p } from '../browserLibp2pFactory.js';
import { createDeviceIdentity, PortableLibp2pDeviceNetworkService } from '../index.js';
import { createNodeLibp2p } from '../nodeLibp2pFactory.js';

async function device(name: string, artifactStream?: ArtifactStreamProvider, dialOnly = false) {
  const mobile = name === 'phone';
  const identity = await createDeviceIdentity(mobile ? 'mobile' : 'desktop', name);
  let node: Libp2p;
  const service = new PortableLibp2pDeviceNetworkService({
    identity,
    artifactStream,
    nodeFactory: async options => {
      node = await (mobile ? createBrowserLibp2p : createNodeLibp2p)(options);
      return node;
    },
    enableMdns: false,
    listen: { addresses: mobile || dialOnly ? [] : ['/ip4/127.0.0.1/tcp/0/ws'] },
    // A permissive host policy must not replace the pairing check.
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

async function peers(provider?: ArtifactStreamProvider, relayed = false) {
  const phone = await device('phone');
  const owner = await device('owner', provider, relayed);
  const relay = relayed ? await device('relay') : undefined;
  const devices = relay ? [phone, owner, relay] : [phone, owner];
  const close = () => Promise.allSettled(devices.map(peer => peer.service.stop()));
  try {
    await Promise.all(devices.map(peer => peer.service.start()));
    if (relay) {
      await pair(owner, relay);
      await pair(phone, relay);
      const route = `/p2p/${relay.identity.peerId}/p2p-circuit/p2p/${owner.identity.peerId}`;
      await vi.waitFor(async () => {
        const target = (await phone.service.listDevices()).find(item => item.peerId === owner.identity.peerId);
        expect(target?.multiaddrs).toContain(route);
      }, { timeout: 10_000 });
      expect((await phone.service.requestLocalPairing(owner.identity.peerId)).status).toBe('accepted');
    } else {
      await pair(phone, owner);
    }
    return { phone, owner, relay, close };
  } catch (error) {
    await close();
    throw error;
  }
}

const request = { sessionId: '会话/设备:测试 1', artifactId: `sha256:${'a'.repeat(64)}`, byteLength: 3 };
async function* bytes() {
  yield Uint8Array.of(0, 255, 128);
}

it.each(['direct', 'paired relay'])('streams a resumed binary artifact over the existing mobile %s route', async route => {
  const payload = Buffer.alloc(1024 * 1024 + 71);
  for (let index = 0; index < payload.length; index++) payload[index] = index % 251;
  const { phone, owner, relay, close } = await peers(access => {
    if (access.remotePeerId !== phone.identity.peerId || access.sessionId !== request.sessionId || access.artifactId !== request.artifactId) return;
    return {
      byteLength: payload.length,
      source: (async function*() {
        const carriers = phone.node.getConnections(owner.node.peerId).filter(connection => connection.streams.some(s => s.protocol === ARTIFACT_STREAM_PROTOCOL));
        expect(carriers).toHaveLength(1);
        if (relay) expect(carriers[0].remoteAddr.toString()).toContain(`/p2p/${relay.identity.peerId}/p2p-circuit`);
        else expect(carriers[0].remoteAddr.toString()).not.toContain('/p2p-circuit');
        for (let position = access.offset; position < payload.length; position += 100_000) yield payload.subarray(position, position + 100_000);
      })(),
    };
  }, route === 'paired relay');
  try {
    const target = owner.identity.peerId;
    const options = { ...request, byteLength: payload.length, offset: 13 };
    const fallback = vi.fn(bytes);
    await expect(buffer(readArtifactStream(phone.service, target, { ...options, sessionId: 'wrong', fallback }))).rejects.toThrow();
    await expect(buffer(readArtifactStream(phone.service, target, { ...options, artifactId: 'wrong', fallback }))).rejects.toThrow();
    const received = await buffer(readArtifactStream(phone.service, target, { ...options, fallback }));
    expect(received.equals(payload.subarray(options.offset))).toBe(true);
    expect(fallback).not.toHaveBeenCalled();
  } finally {
    await close();
  }
}, 30_000);

it('only uses the old reader when negotiation finds a peer with no stream handler', async () => {
  const { phone, owner, close } = await peers();
  try {
    expect(owner.node.getProtocols()).not.toContain(ARTIFACT_STREAM_PROTOCOL);
    const dial = vi.spyOn(phone.node, 'dial');
    await expect(phone.service.openStream(owner.identity.peerId, ARTIFACT_STREAM_PROTOCOL)).rejects.toBeInstanceOf(UnsupportedProtocolError);
    await expect(buffer(readArtifactStream(phone.service, owner.identity.peerId, request))).rejects.toBeInstanceOf(UnsupportedProtocolError);
    const fallback = vi.fn(bytes);
    const response = readArtifactStream(phone.service, owner.identity.peerId, { ...request, fallback });
    expect(await buffer(response)).toEqual(Buffer.from([0, 255, 128]));
    expect(fallback).toHaveBeenCalledOnce();
    expect(dial).not.toHaveBeenCalled();
  } finally {
    await close();
  }
}, 15_000);

it('does not pull the next host chunk while the libp2p stream is waiting for drain', async () => {
  let release!: () => void;
  const blocked = new Promise<void>(resolve => {
    release = resolve;
  });
  const onDrain = vi.fn(() => blocked);
  const nextRead = vi.fn();
  const { phone, owner, close } = await peers(() => ({
    byteLength: 3,
    source: (async function*() {
      const stream = owner.node.getConnections(phone.node.peerId).flatMap(connection => connection.streams)
        .find(candidate => candidate.protocol === ARTIFACT_STREAM_PROTOCOL);
      if (!stream) throw new Error('missing_artifact_stream');
      // Preserve real delivery, but deterministically hold the first data write at the high-water mark.
      const send = stream.send.bind(stream);
      vi.spyOn(stream, 'send').mockImplementationOnce(chunk => {
        send(chunk);
        return false;
      });
      vi.spyOn(stream, 'onDrain').mockImplementationOnce(onDrain);
      yield Uint8Array.of(1);
      nextRead();
      yield Uint8Array.of(2, 3);
    })(),
  }));
  try {
    const response = readArtifactStream(phone.service, owner.identity.peerId, request);
    expect((await response.next()).value).toEqual(Uint8Array.of(1));
    expect(onDrain).toHaveBeenCalledOnce();
    expect(nextRead).not.toHaveBeenCalled();
    release();
    expect(await buffer(response)).toEqual(Buffer.from([2, 3]));
    expect(nextRead).toHaveBeenCalledOnce();
  } finally {
    release();
    await close();
  }
}, 15_000);

it.each(['inbound', 'outbound'])('requires a live pairing %s even with a permissive authorizer', async direction => {
  const provider = vi.fn(() => ({ byteLength: 3, source: bytes() }));
  const { phone, owner, close } = await peers(provider);
  try {
    const [service, peer] = direction === 'inbound' ? [owner.service, phone.identity] as const : [phone.service, owner.identity] as const;
    const { peerId, publicKeyMultibase, platform, deviceName } = peer;
    service.upsertTrustedDevice({ peerId, publicKeyMultibase, platform, deviceName, trustMode: 'cloud-account', createdAt: Date.now() });
    const fallback = vi.fn(bytes);
    await expect(buffer(readArtifactStream(phone.service, owner.identity.peerId, { ...request, fallback }))).rejects.toThrow();
    expect(fallback).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
  } finally {
    await close();
  }
}, 15_000);

it.each(['abort', 'break', 'revoke', 'unpair', 'stop', 'source error'])('interrupts a pending read on %s without falling back', async reason => {
  let hostSignal!: AbortSignal;
  let fail!: () => void;
  const { phone, owner, close } = await peers(({ signal }) => ({
    byteLength: 3,
    source: (async function*() {
      hostSignal = signal;
      const pending = new Promise<void>(resolve => {
        fail = resolve;
        signal.addEventListener('abort', () => {
          resolve();
        }, { once: true });
      });
      yield Uint8Array.of(200);
      await pending;
      if (!signal.aborted) throw new Error('private host error');
    })(),
  }));
  try {
    const controller = new AbortController();
    const fallback = vi.fn(bytes);
    const reader = readArtifactStream(phone.service, owner.identity.peerId, { ...request, signal: controller.signal, fallback });
    expect((await reader.next()).value).toEqual(Uint8Array.of(200));
    owner.service.revokeArtifactStream(phone.identity.peerId, 'another-session');
    expect(hostSignal.aborted).toBe(false);
    if (reason === 'break') {
      await reader.return(undefined);
    } else {
      const rejected = expect(reader.next()).rejects.toThrow();
      if (reason === 'abort') controller.abort();
      else if (reason === 'revoke') owner.service.revokeArtifactStream(phone.identity.peerId, request.sessionId);
      else if (reason === 'unpair') await owner.service.removeTrustedDevice(phone.identity.peerId);
      else if (reason === 'stop') await owner.service.stop();
      else fail();
      await rejected;
    }
    await vi.waitFor(() => {
      expect(hostSignal.aborted).toBe(true);
    });
    expect(fallback).not.toHaveBeenCalled();
  } finally {
    await close();
  }
}, 15_000);
