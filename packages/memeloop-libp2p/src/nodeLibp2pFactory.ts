import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import { bootstrap } from '@libp2p/bootstrap';
import { circuitRelayServer, circuitRelayTransport } from '@libp2p/circuit-relay-v2';
import { dcutr } from '@libp2p/dcutr';
import { identify } from '@libp2p/identify';
import { mdns } from '@libp2p/mdns';
import { ping } from '@libp2p/ping';
import { tcp } from '@libp2p/tcp';
import { webSockets } from '@libp2p/websockets';
import { createLibp2p } from 'libp2p';

import { preferredDialAddressSorter } from './dialAddressSorter.js';
import { installPairedRelayClient, pairedRelayGater } from './network/pairedRelay.js';
import type { Libp2pNodeFactory } from './portableLibp2pDeviceNetworkService.js';

function relayListenAddresses(addresses: string[]): string[] {
  return addresses.includes('/p2p-circuit') ? addresses : [...addresses, '/p2p-circuit'];
}

export const createNodeLibp2p: Libp2pNodeFactory = async (options) => {
  const peerDiscovery = [
    ...(options.bootstrapMultiaddrs.length === 0
      ? []
      : [bootstrap({
        list: options.bootstrapMultiaddrs,
        tagName: 'memeloop-bootstrap',
      })]),
    ...(options.enableMdns ? [mdns({ serviceTag: 'memeloop' })] : []),
  ];
  const check = options.enableCircuitRelay ? options.isPairedRelayPeer : undefined;
  const node = await createLibp2p({
    nodeInfo: { userAgent: options.agentVersion },
    connectionManager: { addressSorter: preferredDialAddressSorter(options.isPreferredDialAddress, options.isPairedRelayAddress) },
    ...(check ? { connectionGater: pairedRelayGater(check, options.denyRelayAddress) } : {}),
    privateKey: options.privateKey,
    addresses: {
      listen: options.enableCircuitRelay && !check
        ? relayListenAddresses(options.listen.addresses)
        : options.listen.addresses,
      announce: options.listen.announce,
    },
    transports: options.enableCircuitRelay
      ? [tcp(), webSockets(), circuitRelayTransport()]
      : [tcp(), webSockets()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    peerDiscovery,
    services: {
      identify: identify(),
      ping: ping(),
      ...(options.enableCircuitRelay ? { dcutr: dcutr() } : {}),
      // A single sync page can exceed libp2p's public relay allowance (128 KiB).
      // Both endpoints of these private circuits must be paired with this node.
      ...(check ? { circuitRelay: circuitRelayServer({ reservations: { applyDefaultLimit: false } }) } : {}),
    },
    start: false,
  });
  if (check) installPairedRelayClient(node, check);
  return node;
};
