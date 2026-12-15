import type { Libp2pDeviceNetworkService } from '@memeloop/libp2p';
import type { PairingSession, TrustedDeviceRecord } from 'memeloop';
import { createInterface } from 'node:readline';

type Network = Pick<
  Libp2pDeviceNetworkService,
  'observePairingSessions' | 'acceptPairing' | 'rejectPairing' | 'connectLocalPairedDevice' | 'listDevices' | 'removeTrustedDevice' | 'requestLocalPairing'
>;

export function pairingRoutes(record: TrustedDeviceRecord): string[] {
  if (record.trustMode !== 'local-pairing' || record.revokedAt !== undefined || !Array.isArray(record.multiaddrs)) return [];
  return record.multiaddrs.filter(address => typeof address === 'string' && address.endsWith(`/p2p/${record.peerId}`));
}

export async function confirmInbound(network: Network, sessions: PairingSession[], line: string): Promise<void> {
  const [decision, peer, code, extra] = line.trim().split(/\s+/u);
  const matching = sessions.filter(session =>
    session.direction === 'inbound' && session.status === 'pending' && session.expiresAt > Date.now() &&
    session.remotePeerId === peer && session.confirmCode === code
  );
  if (extra || matching.length !== 1 || (decision !== 'accept' && decision !== 'reject')) {
    throw new Error('Expected accept|reject <PeerId> <matching confirmation code> for one pending request');
  }
  if (decision === 'accept') await network.acceptPairing(matching[0].sessionId);
  else await network.rejectPairing(matching[0].sessionId);
}

interface ModelSharing {
  enabled(peerId: string): boolean;
  set(peerId: string, enabled: boolean): void;
}

export async function pairingCommand(network: Network, sessions: PairingSession[], line: string, sharing?: ModelSharing): Promise<string> {
  const [command, peerId, extra] = line.trim().split(/\s+/u);
  const toggle = command === 'share-models' || command === 'unshare-models';
  if (command === 'list' || command === 'unpair' || command === 'pair' || toggle) {
    if (extra || (command === 'list' ? peerId : !peerId)) throw new Error('Expected list or pair|unpair <PeerId>');
    const devices = (await network.listDevices()).filter(device => device.trustMode === 'local-pairing');
    const paired = devices.filter(device => device.trusted);
    const candidates = devices.filter(device => !device.trusted && device.introducedBy && device.reachability.state !== 'offline');
    if (command === 'list') {
      return [
        ...paired.map(device =>
          `${device.peerId} ${JSON.stringify(device.displayName)} (${device.reachability.state})${sharing?.enabled(device.peerId) ? ' [sharing models]' : ''}`
        ),
        ...candidates.map(device => `${device.peerId} ${JSON.stringify(device.displayName)} (introduced by ${JSON.stringify(device.introducedBy?.displayName)})`),
      ].join('\n') || 'No locally paired or introduced devices.';
    }
    if (command === 'pair') {
      const candidate = candidates.find(device => device.peerId === peerId);
      if (!candidate) throw new Error('Not an available introduced PeerId');
      const session = await network.requestLocalPairing(peerId, { multiaddrs: candidate.multiaddrs });
      if (session.status === 'accepted') return `Paired ${peerId}.`;
      if (session.status === 'pending') await network.rejectPairing(session.sessionId);
      throw new Error('Introduction did not complete. Use a signed pairing invite for manual confirmation.');
    }
    if (!paired.some(device => device.peerId === peerId)) throw new Error('Not a locally paired PeerId');
    if (toggle) {
      if (!sharing) throw new Error('Model sharing unavailable');
      sharing.set(peerId, command === 'share-models');
      return `Model sharing ${sharing.enabled(peerId) ? 'enabled' : 'disabled'} for ${peerId}.`;
    }
    await network.removeTrustedDevice(peerId);
    return `Unpaired ${peerId}.`;
  }
  await confirmInbound(network, sessions, line);
  return 'Pairing decision recorded.';
}

export function startDaemonPairing(network: Network, records: () => TrustedDeviceRecord[], interactive: boolean, sharing?: ModelSharing): () => void {
  const shutdown = new AbortController();
  const input = interactive ? createInterface({ input: process.stdin }) : undefined;
  let pending: PairingSession[] = [];
  const unsubscribe = network.observePairingSessions(sessions => {
    if (!input || shutdown.signal.aborted) return;
    const next = sessions.filter(s => s.direction === 'inbound' && s.status === 'pending');
    for (const session of next) {
      if (pending.some(previous => previous.sessionId === session.sessionId)) continue;
      console.log(`Compare codes on both devices, then type accept or reject followed by: ${session.remotePeerId} ${session.confirmCode}`);
    }
    pending = next;
  });
  if (input) console.log('Pairing commands: list | pair|unpair <PeerId> | accept|reject <PeerId> <code>');
  if (input && sharing) console.log('Model sharing: share-models|unshare-models <PeerId>');
  input?.on('line', line => {
    void pairingCommand(network, pending, line, sharing).then(result => {
      console.log(result);
    }, (error: unknown) => {
      console.warn(error instanceof Error ? error.message : error);
    });
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reconnect = async (): Promise<void> => {
    try {
      const devices = await network.listDevices();
      for (const record of records()) {
        if (shutdown.signal.aborted) break;
        const multiaddrs = pairingRoutes(record);
        if (!multiaddrs.length || devices.some(device => device.peerId === record.peerId && device.reachability.state === 'online')) continue;
        // The transport rechecks current local trust before and after the authenticated dial.
        await network.connectLocalPairedDevice(record.peerId, {
          multiaddrs,
          retainedMultiaddrs: multiaddrs,
          signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(10_000)]),
        }).catch(() => undefined);
      }
    } catch (error) {
      console.warn('[memeloop-cli] reconnect failed:', error);
    } finally {
      if (!shutdown.signal.aborted) timer = setTimeout(() => void reconnect(), 30_000);
    }
  };
  void reconnect();
  return () => {
    shutdown.abort();
    clearTimeout(timer);
    unsubscribe();
    input?.close();
  };
}
