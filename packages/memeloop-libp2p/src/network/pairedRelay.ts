import { RELAY_V2_HOP_CODEC } from '@libp2p/circuit-relay-v2';
import type { ConnectionGater, Libp2p, Listener, PeerId } from '@libp2p/interface';
import { multiaddr } from '@multiformats/multiaddr';
import type { Libp2pNodeFactoryOptions } from './networkTypes.js';
import { resolveRelayTransportManager } from './relayTransport.js';

type CheckPairing = NonNullable<Libp2pNodeFactoryOptions['isPairedRelayPeer']>;

async function paired(check: CheckPairing, peer: PeerId): Promise<boolean> {
  try {
    return await check(peer.toString());
  } catch {
    return false;
  }
}

export function pairedRelayGater(check: CheckPairing): ConnectionGater {
  return {
    denyInboundRelayReservation: async source => !await paired(check, source),
    // A reservation can outlive the pairing. Check both identities on every HOP.
    denyOutboundRelayedConnection: async (source, target) => !await paired(check, source) || !await paired(check, target),
  };
}

const refreshers = new WeakMap<Libp2p, (reservationsCleared: boolean) => void>();

/** Pairing can complete after Identify has already advertised the HOP protocol. */
export function refreshPairedRelays(node: Libp2p, reservationsCleared = false): void {
  refreshers.get(node)?.(reservationsCleared);
}

export function installPairedRelayClient(node: Libp2p, check: CheckPairing): void {
  const manager = resolveRelayTransportManager(node);
  if (!manager) return;
  const listeners = new Map<string, Listener>();
  const pending = new Set<string>();
  const invalidated = new Set<string>();
  const retries = new Map<string, ReturnType<typeof setTimeout>>();
  const reserve = async (peer: PeerId, attempt = 0): Promise<void> => {
    const id = peer.toString();
    if (pending.has(id)) return;
    const renew = invalidated.delete(id);
    clearTimeout(retries.get(id));
    retries.delete(id);
    pending.add(id);
    try {
      if (!await paired(check, peer)) return;
      if (!(await node.peerStore.get(peer)).protocols.includes(RELAY_V2_HOP_CODEC)) return;
      if (!node.getConnections(peer).some(c => c.status === 'open' && !c.remoteAddr.toString().includes('/p2p-circuit'))) return;
      const address = multiaddr(`/p2p/${id}/p2p-circuit`);
      const listener = listeners.get(id);
      if (listener && manager.getListeners().includes(listener)) {
        // close() on a different circuit listener clears the shared reservation
        // store without withdrawing this listener's advertised addresses.
        if (renew || attempt > 0 || listener.getAddrs().length === 0) await listener.listen(address);
        return;
      }
      // The transport manager registers a listener synchronously, even when
      // negotiation fails. Reuse it on reconnect: closing one circuit listener
      // cancels *all* reservations, including the separately admitted Cloud one.
      const before = new Set(manager.getListeners());
      const listening = manager.listen([address]);
      const created = manager.getListeners().find(item => !before.has(item));
      if (created) listeners.set(id, created);
      await listening;
    } catch {
      // Pairing is committed independently at each endpoint. A first RESERVE
      // can arrive just before the other device has persisted its approval.
      if (attempt < 2 && node.status === 'started') {
        retries.set(id, setTimeout(() => void reserve(peer, attempt + 1), attempt === 0 ? 500 : 2_000));
      }
    } finally {
      pending.delete(id);
      if (invalidated.has(id)) void reserve(peer);
    }
  };
  node.addEventListener('stop', () => {
    for (const timer of retries.values()) clearTimeout(timer);
    retries.clear();
    invalidated.clear();
    listeners.clear();
  });
  node.addEventListener('peer:identify', ({ detail }) => {
    if (detail.protocols.includes(RELAY_V2_HOP_CODEC)) void reserve(detail.peerId);
  });
  refreshers.set(node, reservationsCleared => {
    if (reservationsCleared) {
      for (const id of listeners.keys()) invalidated.add(id);
    }
    for (const peer of node.getPeers()) void reserve(peer);
  });
}
