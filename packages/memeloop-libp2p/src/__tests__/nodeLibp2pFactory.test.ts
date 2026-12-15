import { type CircuitRelayService, RELAY_V2_HOP_CODEC } from '@libp2p/circuit-relay-v2';
import { generateKeyPair } from '@libp2p/crypto/keys';
import type { Libp2p } from '@libp2p/interface';
import { type Multiaddr, multiaddr } from '@multiformats/multiaddr';
import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';

import { createBrowserLibp2p } from '../browserLibp2pFactory.js';
import { preferredDialAddressSorter } from '../dialAddressSorter.js';
import { refreshPairedRelays } from '../network/pairedRelay.js';
import { createNodeLibp2p } from '../nodeLibp2pFactory.js';
import { resolveRelayTransportManager } from '../portableLibp2pDeviceNetworkService.js';

interface RelayTransportManager {
  listen(addresses: Multiaddr[]): Promise<void>;
}

async function unusedTcpPort(): Promise<number> {
  const server = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('tcp_port_unavailable');
    return address.port;
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
}

async function waitFor<T>(probe: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = probe();
    if (value !== undefined) return value;
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('condition_timeout');
}

function transportManager(node: Libp2p): RelayTransportManager {
  const manager = resolveRelayTransportManager(node);
  if (manager === undefined) throw new Error('transport_manager_unavailable');
  return manager;
}

describe('Node libp2p factory', () => {
  it('lets an outbound-only browser reserve a paired WebSocket relay without serving HOP', async () => {
    const common = { enableCircuitRelay: true, enableMdns: false, bootstrapMultiaddrs: [] };
    const trusted = new Set<string>();
    const relay = await createNodeLibp2p({
      ...common,
      privateKey: await generateKeyPair('Ed25519'),
      listen: { addresses: ['/ip4/127.0.0.1/tcp/0/ws'] },
      isPairedRelayPeer: id => trusted.has(id),
    });
    const phone = await createBrowserLibp2p({
      ...common,
      privateKey: await generateKeyPair('Ed25519'),
      listen: { addresses: [] },
      isPairedRelayPeer: id => id === relay.peerId.toString(),
      isExplicitDialAddress: address => relay.getMultiaddrs().some(item => item.toString() === address),
    });
    try {
      trusted.add(phone.peerId.toString());
      await Promise.all([relay.start(), phone.start()]);
      expect(phone.getProtocols()).not.toContain(RELAY_V2_HOP_CODEC);
      await phone.dial(relay.getMultiaddrs());
      const circuit = `/p2p/${relay.peerId.toString()}/p2p-circuit`;
      await waitFor(() => phone.getMultiaddrs().find(addr => addr.toString().includes(circuit)));
    } finally {
      await Promise.allSettled([phone.stop(), relay.stop()]);
    }
  }, 15_000);

  it('registers DCUtR whenever private circuit relay support is enabled', async () => {
    const node = await createNodeLibp2p({
      privateKey: await generateKeyPair('Ed25519'),
      listen: { addresses: ['/ip4/127.0.0.1/tcp/0'] },
      bootstrapMultiaddrs: [],
      enableCircuitRelay: true,
      enableMdns: false,
    });
    try {
      await node.start();
      expect(node.getProtocols()).not.toContain(RELAY_V2_HOP_CODEC);
      expect(node.getProtocols()).toEqual(
        expect.arrayContaining([expect.stringMatching(/^\/libp2p\/dcutr(?:\/|$)/u)]),
      );
    } finally {
      await node.stop();
    }
  });

  it('does not advertise DCUtR when circuit relay support is disabled', async () => {
    const node = await createNodeLibp2p({
      privateKey: await generateKeyPair('Ed25519'),
      listen: { addresses: ['/ip4/127.0.0.1/tcp/0'] },
      bootstrapMultiaddrs: [],
      enableCircuitRelay: false,
      enableMdns: false,
    });
    try {
      await node.start();
      expect(node.getProtocols().some((protocol) => protocol.startsWith('/libp2p/dcutr'))).toBe(false);
    } finally {
      await node.stop();
    }
  });

  it('sorts direct, paired circuit, then Cloud circuit even with a retained Cloud route', async () => {
    const direct = multiaddr('/ip4/127.0.0.1/tcp/1234');
    const paired = multiaddr('/ip4/192.168.1.1/tcp/1234/p2p-circuit');
    const cloud = multiaddr('/ip4/8.8.8.8/tcp/1234/p2p-circuit');
    const sorter = preferredDialAddressSorter(a => a === cloud.toString(), a => a === paired.toString());
    expect(
      [cloud, paired, direct].map(address => ({ multiaddr: address, isCertified: false }))
        .sort(sorter).map(item => item.multiaddr),
    ).toEqual([direct, paired, cloud]);
  });

  it('restricts automatic three-node reservations and HOP to paired peers, then upgrades to direct TCP', async () => {
    const [firstPort, secondPort] = await Promise.all([unusedTcpPort(), unusedTcpPort()]);
    const trusted = new Set<string>();
    const relay = await createNodeLibp2p({
      privateKey: await generateKeyPair('Ed25519'),
      listen: { addresses: ['/ip4/127.0.0.1/tcp/0'] },
      bootstrapMultiaddrs: [],
      enableCircuitRelay: true,
      enableMdns: false,
      isPairedRelayPeer: async id => trusted.has(id),
    });
    const first = await createNodeLibp2p({
      isPairedRelayPeer: id => id === relay.peerId.toString(),
      privateKey: await generateKeyPair('Ed25519'),
      listen: {
        addresses: [`/ip4/127.0.0.1/tcp/${firstPort}`],
        announce: [`/dns4/localhost/tcp/${firstPort}`],
      },
      bootstrapMultiaddrs: [],
      enableCircuitRelay: true,
      enableMdns: false,
    });
    const second = await createNodeLibp2p({
      isPairedRelayPeer: id => id === relay.peerId.toString(),
      privateKey: await generateKeyPair('Ed25519'),
      listen: {
        addresses: [`/ip4/127.0.0.1/tcp/${secondPort}`],
        announce: [`/dns4/localhost/tcp/${secondPort}`],
      },
      bootstrapMultiaddrs: [],
      enableCircuitRelay: true,
      enableMdns: false,
    });

    try {
      await relay.start();
      await Promise.all([first.start(), second.start()]);
      const relayAddress = relay.getMultiaddrs()[0];
      if (relayAddress === undefined) throw new Error('relay_address_unavailable');
      const relayListener = relayAddress.encapsulate('/p2p-circuit');
      const service = relay.services.circuitRelay as CircuitRelayService;
      await expect(transportManager(first).listen([relayListener])).rejects.toThrow();
      expect(service.reservations.has(first.peerId)).toBe(false);
      trusted.add(second.peerId.toString());
      await second.dial(relayAddress);
      await waitFor(() => service.reservations.has(second.peerId) || undefined);
      const relayedDialAddress = relayListener.encapsulate(`/p2p/${second.peerId.toString()}`);
      await expect(first.dial(relayedDialAddress)).rejects.toThrow();
      trusted.add(first.peerId.toString());
      trusted.delete(second.peerId.toString());
      await expect(first.dial(relayedDialAddress)).rejects.toThrow();
      trusted.add(second.peerId.toString());
      refreshPairedRelays(first);
      await waitFor(() => service.reservations.has(first.peerId) || undefined);

      const relayedConnection = await first.dial(relayedDialAddress);
      expect(relayedConnection.remotePeer.toString()).toBe(second.peerId.toString());
      expect(relayedConnection.remoteAddr.toString()).toContain('/p2p-circuit');

      const directConnection = await waitFor(() =>
        first.getConnections(second.peerId).find((connection) => connection.limits == null && !connection.remoteAddr.toString().includes('/p2p-circuit'))
      );
      expect(directConnection.remoteAddr.toString()).toContain('/tcp/');
      await waitFor(() =>
        first.getConnections(second.peerId).every((connection) => !connection.remoteAddr.toString().includes('/p2p-circuit'))
          ? true
          : undefined
      );
    } finally {
      await Promise.allSettled([first.stop(), second.stop(), relay.stop()]);
    }
  }, 20_000);
});
