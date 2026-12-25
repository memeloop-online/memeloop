import type { Connection, Libp2p, PeerId, Stream } from '@libp2p/interface';
import { type Multiaddr, multiaddr } from '@multiformats/multiaddr';
import { ARTIFACT_STREAM_PROTOCOL, type TrustedDeviceRecord } from 'memeloop/device-network/portable';
import { ROUTE_DIAL_TIMEOUT_MS } from './protocolConstants.js';
import { linkedTimeoutController } from './streamIO.js';

type Trust = ReadonlyMap<string, TrustedDeviceRecord>;
type Tier = { rank: number; addresses: Multiaddr[]; connections: Connection[] };

// Only suppress failed upgrades while the same fallback connection is alive.
// A newly discovered route or an already open better connection wins immediately.
const upgrades = new WeakMap<Connection, { failed: Set<string>; retryAt: number }>();
const RETRY_UPGRADE_MS = 30_000;

function rank(address: Multiaddr, trusted: Trust): number {
  const value = address.toString();
  if (!value.includes('/p2p-circuit')) return 0;
  const relay = value.match(/\/p2p\/([^/]+)\/p2p-circuit/u)?.[1];
  if (!relay) return -1;
  const record = trusted.get(relay);
  if (record?.revokedAt !== undefined) return -1;
  return record?.trustMode === 'local-pairing' ? 1 : 2;
}

export async function dialPeerRoutes(
  node: Libp2p,
  target: PeerId,
  protocol: string,
  addresses: string[],
  trusted: Trust,
  signal?: AbortSignal,
  denyRelay?: (address: string) => boolean,
): Promise<Stream> {
  signal?.throwIfAborted();
  const connected = node.getConnections(target).filter(connection => connection.status === 'open' && !denyRelay?.(connection.remoteAddr.toString()));
  const suffix = `/p2p/${target.toString()}`;
  const routes = new Set(addresses.filter(address => address.endsWith(suffix)));
  // Don't write the peer store on every stream. A live direct link already
  // has the highest priority; otherwise include routes learned by Identify.
  const peer = connected.length === 0
    ? await node.peerStore.merge(target, { multiaddrs: [...routes].map(address => multiaddr(address)) })
    : connected.some(connection => connection.direct)
    ? undefined
    : await node.peerStore.get(target).catch(() => undefined);
  for (const { multiaddr: address } of peer?.addresses ?? []) {
    const last = address.getComponents().at(-1);
    if (last?.name !== 'p2p') routes.add(address.encapsulate(suffix).toString());
    else if (last.value === target.toString()) routes.add(address.toString());
  }
  signal?.throwIfAborted();
  const candidates = [...routes].filter(address => !denyRelay?.(address)).map(address => multiaddr(address));
  const result = await dialRoutes(
    node,
    target,
    candidates,
    trusted,
    signal,
    async (connection, budget) => {
      if (denyRelay?.(connection.remoteAddr.toString())) throw new Error('device_route_revoked');
      try {
        return await connection.newStream(protocol, { runOnLimitedConnection: true, signal: budget });
      } catch (error) {
        // The authenticated destination was reached. A redial cannot add a
        // missing protocol and may mask the old peer's answer with a route error.
        if (protocol === ARTIFACT_STREAM_PROTOCOL && error instanceof Error && error.name === 'UnsupportedProtocolError') return { unsupported: error };
        throw error;
      }
    },
    connected,
  );
  if ('unsupported' in result) throw result.unsupported;
  return result;
}

async function dialTier(node: Libp2p, target: PeerId, tier: Tier, trusted: Trust, signal?: AbortSignal): Promise<Connection> {
  // force bypasses libp2p's reuse of an unrelated open circuit. Its queue can
  // still join concurrent dials by PeerId; retry a mismatched join once.
  for (let attempt = 0; attempt < 2; attempt++) {
    signal?.throwIfAborted();
    const connection = await node.dial(tier.addresses, { force: true, signal });
    signal?.throwIfAborted();
    if (!connection.remotePeer.equals(target)) throw new Error('pairing_address_peer_id_mismatch');
    if (rank(connection.remoteAddr, trusted) === tier.rank) return connection;
  }
  throw new Error('unexpected_device_route');
}

/** Explicit pairing/reconnect only tries the supplied addresses. Normal streams
 * also reuse live connections within their tier, including limited circuits. */
export async function dialRoutes<T>(
  node: Libp2p,
  target: PeerId,
  addresses: Multiaddr[],
  trusted: Trust,
  signal: AbortSignal | undefined,
  use: (connection: Connection, signal?: AbortSignal) => Promise<T>,
  connected: Connection[] = [],
): Promise<T> {
  const groups: Tier[] = Array.from({ length: 3 }, (_, rank) => ({ rank, addresses: [], connections: [] }));
  for (const address of addresses) groups[rank(address, trusted)]?.addresses.push(address);
  for (const connection of connected) groups[rank(connection.remoteAddr, trusted)]?.connections.push(connection);
  const best = groups.find(group => group.connections.length)?.connections[0];
  const recent = best && upgrades.get(best);
  const failed = new Set<string>();
  const useConnection = async (connection: Connection, attempt?: AbortSignal) => {
    const result = await use(connection, attempt);
    if (failed.size) {
      const previous = upgrades.get(connection);
      if (previous && previous.retryAt > Date.now()) {
        for (const address of failed) previous.failed.add(address);
      } else {
        upgrades.set(connection, { failed, retryAt: Date.now() + RETRY_UPGRADE_MS });
      }
    }
    return result;
  };
  let failure: unknown = new Error('no_available_device_route');
  const stages = groups.filter(group => group.connections.length || group.addresses.length);
  for (const stage of stages) {
    if (!stage.connections.length && recent && recent.retryAt > Date.now() && best?.status === 'open' && stage.rank < rank(best.remoteAddr, trusted)) {
      stage.addresses = stage.addresses.filter(address => !recent.failed.has(address.toString()));
      if (!stage.addresses.length) continue;
    }
    const budget = stage !== stages.at(-1) ? linkedTimeoutController(signal ?? new AbortController().signal, ROUTE_DIAL_TIMEOUT_MS, 'route_dial_timeout') : undefined;
    const attempt = budget?.signal ?? signal;
    try {
      for (const connection of stage.connections) {
        attempt?.throwIfAborted();
        try {
          return await useConnection(connection, attempt);
        } catch (error) {
          failure = error;
        }
      }
      signal?.throwIfAborted();
      if (!stage.addresses.length) continue;
      const connection = await dialTier(node, target, stage, trusted, attempt);
      return await useConnection(connection, attempt);
    } catch (error) {
      signal?.throwIfAborted();
      failure = error;
      for (const address of stage.addresses) failed.add(address.toString());
    } finally {
      budget?.dispose();
    }
  }
  throw failure;
}
