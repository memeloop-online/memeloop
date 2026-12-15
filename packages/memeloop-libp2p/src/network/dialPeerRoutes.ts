import type { Libp2p, PeerId, Stream } from '@libp2p/interface';
import { type Multiaddr, multiaddr } from '@multiformats/multiaddr';
import type { TrustedDeviceRecord } from 'memeloop/device-network/portable';
import { ROUTE_DIAL_TIMEOUT_MS } from './protocolConstants.js';
import { linkedTimeoutController } from './streamIO.js';

/** libp2p tries addresses serially. Two unreachable direct addresses can
 * consume its whole dial budget before it reaches a working circuit. */
export async function dialPeerRoutes(
  node: Libp2p,
  target: PeerId,
  protocol: string,
  addresses: string[],
  trusted: ReadonlyMap<string, TrustedDeviceRecord>,
  signal?: AbortSignal,
): Promise<Stream> {
  const options = { runOnLimitedConnection: true, signal };
  if (!addresses.length || node.getConnections(target).some(connection => connection.status === 'open')) {
    return node.dialProtocol(target, protocol, options);
  }
  const suffix = `/p2p/${target.toString()}`;
  const routes = new Set(addresses.filter(address => address.endsWith(suffix)));
  // Peer-store addresses omit the destination; retain routes learned by Identify.
  const peer = await node.peerStore.merge(target, { multiaddrs: addresses.map(address => multiaddr(address)) });
  for (const { multiaddr: address } of peer.addresses) {
    const last = address.getComponents().at(-1);
    if (last?.name !== 'p2p') routes.add(address.encapsulate(suffix).toString());
    else if (last.value === target.toString()) routes.add(address.toString());
  }
  signal?.throwIfAborted();
  const stages = groupRoutes([...routes].map(address => multiaddr(address)), trusted);
  if (stages.length > 1) return dialStages(node, stages, protocol, signal);
  try {
    return await node.dialProtocol(target, protocol, options);
  } catch (error) {
    // Merging expired addresses does not refresh their observed timestamp.
    signal?.throwIfAborted();
    if (!(error instanceof Error) || error.name !== 'NoValidAddressesError' || !stages.length) throw error;
    return node.dialProtocol(stages[0], protocol, options);
  }
}

export function groupRoutes(addresses: Multiaddr[], trusted: ReadonlyMap<string, TrustedDeviceRecord>): Multiaddr[][] {
  const groups: Multiaddr[][] = [[], [], []];
  for (const route of addresses) {
    const address = route.toString();
    const relay = address.match(/\/p2p\/([^/]+)\/p2p-circuit/u)?.[1];
    const via = relay && trusted.get(relay);
    if (via && via.revokedAt !== undefined) continue;
    const paired = via && via.trustMode === 'local-pairing';
    groups[!relay ? 0 : paired ? 1 : 2].push(route);
  }
  return groups.filter(group => group.length);
}

export async function dialStages(node: Libp2p, stages: Multiaddr[][], protocol: string, signal?: AbortSignal): Promise<Stream> {
  if (!stages.length) throw new Error('no_available_device_route');
  const options = { runOnLimitedConnection: true, signal };
  for (const stage of stages.slice(0, -1)) {
    const budget = linkedTimeoutController(signal ?? new AbortController().signal, ROUTE_DIAL_TIMEOUT_MS, 'route_dial_timeout');
    try {
      return await node.dialProtocol(stage, protocol, { ...options, signal: budget.signal });
    } catch {
      signal?.throwIfAborted();
    } finally {
      budget.dispose();
    }
  }
  return node.dialProtocol(stages[stages.length - 1], protocol, options);
}
