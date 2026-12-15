import type { Connection, Libp2p } from '@libp2p/interface';
import { peerIdFromString } from '@libp2p/peer-id';
import type { Device, LocalPairingRequestOptions, PairingSession, TrustedDeviceRecord } from 'memeloop/device-network/portable';
import { emptyCapabilities } from './deviceDefaults.js';
import { strictPairingMultiaddrs } from './networkAddresses.js';
import { pairedRelayReservation } from './pairedRelay.js';
import type { PairingCoordinator } from './pairingCoordinator.js';
import { normalizePairingDevice, type PairingDeviceEnvelope } from './pairingMessages.js';
import { INTRODUCTION_PROTOCOL, PAIRING_MAX_MULTIADDRS, PAIRING_TOTAL_TIMEOUT_MS } from './protocolConstants.js';
import { abortLibp2pStreamOnce, readJsonMessage, writeJsonMessage } from './streamIO.js';

type Request =
  | { action: 'exchange'; peers: PairingDeviceEnvelope[] }
  | { action: 'verify'; peerId: string }
  | { action: 'accept'; via: string; sessionId: string };

/** Each directory is a snapshot from one live, paired connection. Only advertise
 * our own authenticated peers; referrals themselves are never re-advertised. */
export class PeerIntroductions {
  private readonly directories = new Map<string, Map<string, PairingDeviceEnvelope>>();
  private readonly updating = new Set<string>();
  private readonly dirty = new Set<string>();

  constructor(
    private readonly node: Libp2p,
    private readonly records: Map<string, TrustedDeviceRecord>,
    private readonly devices: Map<string, Device>,
    private readonly pairing: PairingCoordinator,
    private readonly denyRelayAddress: (address: string) => boolean,
    private readonly onChange: () => void,
  ) {}

  async register(): Promise<void> {
    // The first exchange can precede a successful RESERVE. Publish the new
    // addresses once the relay listener is actually ready.
    this.node.addEventListener('transport:listening', ({ detail }) => {
      if (detail.getAddrs().some(address => address.toString().includes('/p2p-circuit'))) {
        this.changed(this.node.peerId.toString());
      }
    });
    await this.node.handle(INTRODUCTION_PROTOCOL, async (stream, connection) => {
      try {
        const request = await readJsonMessage<Request>(stream);
        const result = await this.handle(connection.remotePeer.toString(), request);
        await writeJsonMessage(stream, result);
        await stream.close();
      } catch (error) {
        abortLibp2pStreamOnce(stream, error instanceof Error ? error : new Error('introduction_failed'));
      }
    }, { runOnLimitedConnection: true });
  }

  private paired(peerId: string): boolean {
    const record = this.records.get(peerId);
    return record?.trustMode === 'local-pairing' && record.revokedAt === undefined;
  }

  private connection(peerId: string): Connection | undefined {
    return this.node.getConnections(peerIdFromString(peerId)).find(connection => connection.status === 'open');
  }

  private directory(recipient: string): PairingDeviceEnvelope[] {
    const peers: PairingDeviceEnvelope[] = [this.pairing.localPairingDevice()];
    for (const peer of this.node.getPeers()) {
      const peerId = peer.toString();
      if (peerId === recipient || !this.paired(peerId)) continue;
      const record = this.records.get(peerId)!;
      const device = this.devices.get(peerId);
      // Share routing information, not wiki paths, tool lists or conversation data.
      const viaSelf = `/p2p/${this.node.peerId.toString()}/p2p-circuit`;
      const multiaddrs = (device?.multiaddrs ?? record.multiaddrs ?? [])
        .filter(address => address.endsWith(`/p2p/${peerId}`) && !address.includes(viaSelf))
        .slice(0, PAIRING_MAX_MULTIADDRS - 1);
      if (
        pairedRelayReservation(this.node, peer) &&
        this.node.getConnections(peer).some(connection => connection.status === 'open' && !connection.remoteAddr.toString().includes('/p2p-circuit'))
      ) multiaddrs.push(`${viaSelf}/p2p/${peerId}`);
      peers.push({
        peerId,
        deviceName: record.deviceName,
        platform: record.platform,
        publicKeyMultibase: record.publicKeyMultibase,
        capabilities: { ...emptyCapabilities, agentLoop: device?.capabilities.agentLoop === true },
        multiaddrs,
      });
    }
    return peers;
  }

  private async handle(sender: string, request: Request): Promise<unknown> {
    if (request.action === 'accept') {
      const session = (await this.pairing.listPairingSessions()).find(value =>
        value.sessionId === request.sessionId && value.direction === 'inbound' && value.remotePeerId === sender
      );
      if (!session || session.status !== 'pending' || !this.paired(request.via)) return false;
      const existing = this.records.get(sender);
      if (existing && (!this.paired(sender) || existing.publicKeyMultibase !== session.remotePublicKeyMultibase)) return false;
      // Check the introducer on its authenticated connection, not a key or claim
      // carried by the applicant. The ordinary pairing handshake verified sender.
      const confirmed = await this.request(request.via, { action: 'verify', peerId: sender });
      if (confirmed !== true || !this.paired(request.via) || this.records.get(sender) !== existing) return false;
      if (existing) return this.pairing.confirmExistingIntroduction(session.sessionId);
      await this.pairing.acceptPairing(session.sessionId);
      return true;
    }
    if (!this.paired(sender)) throw new Error('device_not_trusted');
    if (request.action === 'verify') return this.paired(request.peerId) && !!this.connection(request.peerId);
    if (request.action !== 'exchange') throw new Error('unknown_introduction_request');
    this.receive(sender, request.peers);
    return this.directory(sender);
  }

  private canIntroduce(id: string): boolean {
    return !this.records.has(id);
  }

  private async request(id: string, message: Request, signal?: AbortSignal): Promise<unknown> {
    const connection = this.connection(id);
    if (!connection) throw new Error('introduction_peer_disconnected');
    const stream = await connection.newStream(INTRODUCTION_PROTOCOL, {
      runOnLimitedConnection: true,
      signal: signal ?? AbortSignal.timeout(PAIRING_TOTAL_TIMEOUT_MS),
    });
    try {
      await writeJsonMessage(stream, message);
      return await readJsonMessage<unknown>(stream, undefined, undefined, undefined, signal);
    } finally {
      await stream.close();
    }
  }

  private receive(sender: string, peers: unknown): void {
    if (!Array.isArray(peers) || !this.paired(sender) || !this.connection(sender)) return;
    const directory = new Map<string, PairingDeviceEnvelope>();
    let changed = false;
    for (const raw of peers) {
      const peer = normalizePairingDevice(raw);
      if (!peer || peer.peerId === this.node.peerId.toString()) continue;
      if (peer.peerId === sender) {
        const device = this.devices.get(sender);
        if (device && this.records.get(sender)?.publicKeyMultibase === peer.publicKeyMultibase) {
          changed = device.capabilities.agentLoop !== peer.capabilities.agentLoop ||
            device.multiaddrs?.join('\n') !== peer.multiaddrs.join('\n');
          device.capabilities = peer.capabilities;
          device.multiaddrs = peer.multiaddrs;
          device.reachability = { state: 'online', paths: [this.connection(sender)?.remoteAddr.toString().includes('/p2p-circuit') ? 'relay' : 'direct'] };
        }
        continue;
      }
      directory.set(peer.peerId, peer);
    }
    this.directories.set(sender, directory);
    this.onChange();
    if (changed) this.changed(sender);
  }

  changed(peerId: string): void {
    if (!this.paired(peerId) || !this.connection(peerId)) this.directories.delete(peerId);
    for (const id of this.node.getPeers().map(peer => peer.toString())) {
      if (!this.paired(id)) continue;
      if (this.updating.has(id)) this.dirty.add(id);
      else void this.exchange(id);
    }
  }

  private async exchange(id: string): Promise<void> {
    this.updating.add(id);
    try {
      const peers = await this.request(id, { action: 'exchange', peers: this.directory(id) });
      this.receive(id, peers);
    } catch {
      // Older peers support normal local pairing only.
    } finally {
      this.updating.delete(id);
      if (this.dirty.delete(id) && this.paired(id)) void this.exchange(id);
    }
  }

  routes(id: string): string[] {
    const routes = new Set<string>();
    for (const [via, directory] of this.directories) {
      const peer = directory.get(id);
      if (!peer || !this.paired(via)) continue;
      for (const address of peer.multiaddrs) {
        if (!this.denyRelayAddress(address)) routes.add(address);
      }
    }
    return [...routes].slice(0, PAIRING_MAX_MULTIADDRS);
  }

  addCandidates(visible: Map<string, Device>): void {
    for (const [via, directory] of this.directories) {
      if (!this.paired(via)) continue;
      for (const peer of directory.values()) {
        const id = peer.peerId;
        const current = visible.get(id);
        if (current?.introducedBy) continue;
        const multiaddrs = this.routes(id);
        if (!multiaddrs.length && !this.connection(id)) continue;
        const paths: Device['reachability']['paths'] = [];
        if (multiaddrs.some(address => !address.includes('/p2p-circuit'))) paths.push('direct');
        if (multiaddrs.some(address => address.includes('/p2p-circuit'))) paths.push('relay');
        // A cold client has the pairing key, but no live capability snapshot
        // until its first RPC. Show the execution host before that first call.
        if (current && this.paired(id)) {
          if (current.reachability.state !== 'online' && peer.capabilities.agentLoop) {
            visible.set(id, {
              ...current,
              capabilities: { ...current.capabilities, agentLoop: true },
              reachability: { state: 'nearby', paths },
              multiaddrs,
            });
          }
          continue;
        }
        if (!this.canIntroduce(id)) continue;
        visible.set(id, {
          peerId: id,
          displayName: peer.deviceName,
          platform: peer.platform,
          introducedBy: { peerId: via, displayName: this.records.get(via)!.deviceName },
          trustMode: 'local-pairing',
          trusted: false,
          capabilities: peer.capabilities,
          reachability: current?.reachability.state === 'online' ? current.reachability : { state: 'nearby', paths },
          multiaddrs,
        });
      }
    }
  }

  async pair(peerId: string, options: LocalPairingRequestOptions): Promise<PairingSession> {
    const via = this.canIntroduce(peerId) && [...this.directories].find(([id, peers]) => this.paired(id) && peers.has(peerId))?.[0];
    if (!via) return this.pairing.requestLocalPairing(peerId, options);
    const routes = new Set([...(options.multiaddrs ?? []), ...this.routes(peerId)]);
    const multiaddrs = strictPairingMultiaddrs(peerId, [...routes].slice(0, PAIRING_MAX_MULTIADDRS));
    const session = await this.pairing.requestLocalPairing(peerId, { ...options, multiaddrs });
    if (!this.paired(via) || !this.canIntroduce(peerId)) return session;
    try {
      const accepted = await this.request(peerId, { action: 'accept', via, sessionId: session.sessionId }, options.signal);
      if (accepted === true && this.paired(via) && this.canIntroduce(peerId)) await this.pairing.acceptPairing(session.sessionId);
    } catch (error) {
      if (session.status === 'pending') await this.pairing.rejectPairing(session.sessionId);
      throw error;
    }
    return session;
  }
}
