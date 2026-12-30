import type { Libp2p, PeerId, Stream } from '@libp2p/interface';
import { peerIdFromString } from '@libp2p/peer-id';
import { multiaddr } from '@multiformats/multiaddr';
import type {
  Device,
  DeviceAuthorizer,
  DeviceCapabilities,
  DeviceCloudCommitFence,
  DeviceConnectionGrant,
  DeviceNetworkService,
  DeviceRelayReservationToken,
  DeviceStreamOptions,
  DeviceSyncOptions,
  LocalPairedDeviceConnection,
  LocalPairedDeviceConnectionOptions,
  LocalPairingRequestOptions,
  MemeLoopDuplexStream,
  MemeLoopProtocol,
  PairingSession,
  SyncResult,
  TrustedDeviceRecord,
} from 'memeloop/device-network/portable';
import {
  ARTIFACT_STREAM_PROTOCOL,
  ChatSyncEngine,
  type ChatSyncStorage,
  createArtifactStreamHandler,
  Libp2pDeviceSyncTransport,
  LocalTrustDeviceAuthorizer,
  mainConversationSyncStorage,
  PeerNodeSyncAdapter,
} from 'memeloop/device-network/portable';
import { assertDeviceRpcRequest, DEVICE_MODEL_PROTOCOL } from 'memeloop/device-network/portable';
import { defaultListen, emptyCapabilities } from './network/deviceDefaults.js';
import { privateKeyFromIdentity } from './network/deviceIdentity.js';
import { dialPeerRoutes, dialRoutes } from './network/dialPeerRoutes.js';
import { deviceAgentVersion, isPrivateLanIPv4, lanDisplayName, lanWebSocketAddresses, parseDeviceAgentVersion } from './network/lanDiscovery.js';
import { strictPairingMultiaddrs, strictPeerBoundMultiaddrs } from './network/networkAddresses.js';
import type { Libp2pDeviceNetworkServiceOptions } from './network/networkTypes.js';
import { refreshPairedRelays, revokePairedRelay } from './network/pairedRelay.js';
import { PairingCoordinator } from './network/pairingCoordinator.js';
import { PeerIntroductions } from './network/peerIntroductions.js';
import { sendRpc, syncWithDevice } from './network/peerRequests.js';
import { ORCHESTRATION_PROTOCOL, PAIRING_MAX_MULTIADDRS, PAIRING_PROTOCOL, RPC_PROTOCOL, SYNC_PROTOCOL } from './network/protocolConstants.js';
import { RelayReservationManager } from './network/relayReservationManager.js';
import type { VerifiedRelayReservation } from './network/relayTypes.js';
import { validateRelayReservationVerificationOptions } from './network/relayValidation.js';
import { handleRpcStream } from './network/rpcStreamHandler.js';
import { abortLibp2pStreamOnce, abortSignalError, raceWithAbortSignal, wrapStream } from './network/streamIO.js';
import { handleSyncStream } from './network/syncStreamHandler.js';
import { createWikiGitHandler, WIKI_GIT_PROTOCOL } from './network/wikiGit.js';

export {
  buildDeviceBindingMessage,
  buildDeviceConnectionGrantMessage,
  buildDeviceRelayReservationTokenMessage,
  DEVICE_BINDING_SIGNATURE_DOMAIN,
  DEVICE_CONNECTION_GRANT_MAX_TTL_MS,
  DEVICE_CONNECTION_GRANT_SIGNATURE_DOMAIN,
  DEVICE_GRANT_MAX_CLOCK_SKEW_MS,
  DEVICE_RELAY_ADMISSION_SIGNATURE_DOMAIN,
  DEVICE_RELAY_RESERVATION_TOKEN_MAX_TTL_MS,
} from 'memeloop/device-network/portable';
export {
  createDeviceIdentity,
  createSignedDevicePairingInvite,
  decodePublicKeyMultibase,
  encodePublicKeyMultibase,
  parseVerifiedDevicePairingInvite,
  signDeviceBinding,
  signDeviceIdentityPayload,
  verifyDeviceBinding,
  verifyDeviceConnectionGrant,
  verifyDevicePairingInviteIdentity,
  verifyDeviceRelayReservationToken,
} from './network/deviceIdentity.js';
export type { RawSeedDeviceIdentity } from './network/deviceIdentity.js';
export { pairedBootstrapAddresses } from './network/networkAddresses.js';
export type {
  DeviceRpcRunGrantResources,
  Libp2pDeviceNetworkServiceOptions,
  Libp2pNodeFactory,
  Libp2pNodeFactoryOptions,
  RelayReservationVerificationOptions,
} from './network/networkTypes.js';
export { LOCAL_PAIRING_CONFIRMATION_DOMAIN } from './network/pairingMessages.js';
export {
  DEFAULT_RELAY_RESERVATION_SAFETY_MARGIN_MS,
  DEFAULT_RELAY_RESERVATION_TTL_MS,
  DEVICE_SYNC_MAX_PASSES,
  LIBP2P_DEVICE_NETWORK_FRAME_LIMITS,
} from './network/protocolConstants.js';
export { resolveRelayTransportManager } from './network/relayTransport.js';
export type { Libp2pRelayTransportManager } from './network/relayTransport.js';

export class PortableLibp2pDeviceNetworkService implements DeviceNetworkService {
  private readonly pairing: PairingCoordinator;
  private introductions?: PeerIntroductions;
  private readonly relay: RelayReservationManager;
  private libp2p?: Libp2p;
  private shutdown = new AbortController();

  private readonly capabilities: DeviceCapabilities;

  private readonly discoveredDevices = new Map<string, Device>();

  private readonly trustedDevices = new Map<string, TrustedDeviceRecord>();

  private readonly lanDialAddresses = new Map<string, string[]>();
  private readonly lanDialAttempts = new Map<string, number>();

  private readonly explicitPairingAddresses = new Map<string, string[]>();
  private readonly pendingPairedDialAddresses = new Set<string[]>();

  private readonly bootstrapMultiaddrs = new Set<string>();

  private readonly authorizer: DeviceAuthorizer;
  private readonly artifactHandler?: ReturnType<typeof createArtifactStreamHandler>;
  private readonly wikiGitHandler?: ReturnType<typeof createWikiGitHandler>;

  private readonly listeners = new Set<(devices: Device[]) => void>();

  private readonly cloudDirectoryAddresses = new Map<string, string[]>();
  private readonly syncStorage?: ChatSyncStorage;
  private readonly syncScope: 'main' | 'full';

  constructor(private readonly options: Libp2pDeviceNetworkServiceOptions) {
    if (options.artifactStream) this.artifactHandler = createArtifactStreamHandler(options.artifactStream);
    if (options.wikiGit) this.wikiGitHandler = createWikiGitHandler(options.wikiGit);
    this.syncScope = options.syncScope ?? 'main';
    this.syncStorage = options.syncStorage && (this.syncScope === 'main' ? mainConversationSyncStorage(options.syncStorage) : options.syncStorage);
    validateRelayReservationVerificationOptions(options.relayReservationVerification);
    this.capabilities = options.capabilities ?? emptyCapabilities;
    for (const record of options.trustedDevices ?? []) {
      this.trustedDevices.set(record.peerId, record);
    }
    for (const address of options.bootstrapMultiaddrs ?? []) {
      const trimmed = address.trim();
      if (trimmed) this.bootstrapMultiaddrs.add(trimmed);
    }
    this.authorizer = options.authorizer ??
      new LocalTrustDeviceAuthorizer({
        getTrustedDevice: (peerId) => this.trustedDevices.get(peerId),
      });
    this.pairing = new PairingCoordinator({
      options,
      capabilities: this.capabilities,
      trustedDevices: this.trustedDevices,
      discoveredDevices: this.discoveredDevices,
      explicitPairingAddresses: this.explicitPairingAddresses,
      requireNode: () => this.requireNode(),
      getMultiaddrs: () => this.getMultiaddrs(),
      rememberConnectedPairingAddress: peerId => {
        this.rememberConnectedPairingAddress(peerId);
      },
      updateDeviceTrust: (peerId, mode, trusted) => {
        this.updateDeviceTrust(peerId, mode, trusted);
        if (trusted) this.refreshPairedPeers(peerId);
      },
      emitDevices: () => {
        this.emitDevices();
      },
    });
    this.relay = new RelayReservationManager({ options, getNode: () => this.libp2p, requireNode: () => this.requireNode() });
  }

  public async start(): Promise<void> {
    if (this.libp2p) return;
    if (this.shutdown.signal.aborted) this.shutdown = new AbortController();
    await this.loadTrustedDevicesFromStore();
    const relayReservation = this.relay.currentVerifiedRelayReservation();
    this.libp2p = await this.createNode(relayReservation);
    try {
      this.introductions = new PeerIntroductions(this.libp2p, this.trustedDevices, this.discoveredDevices, this.pairing, this.denyRelayAddress, () => {
        this.emitDevices();
      });
      await this.introductions.register();
      this.registerDiscoveryListeners(this.libp2p);
      await this.registerProtocolHandlers(this.libp2p);
      await this.libp2p.start();
      // Restored invitations are already peer-bound trusted destinations.
      // Bootstrap discovery is asynchronous; the first RPC must not depend on it.
      const restoredAddresses = new Map<string, string[]>();
      for (const address of this.bootstrapMultiaddrs) {
        const parsed = multiaddr(address);
        const destination = parsed.getComponents().at(-1);
        if (destination?.name !== 'p2p' || !destination.value) continue;
        const trusted = this.trustedDevices.get(destination.value);
        if (!trusted || trusted.revokedAt !== undefined) continue;
        const addresses = restoredAddresses.get(destination.value) ?? [];
        addresses.push(parsed.toString());
        restoredAddresses.set(destination.value, addresses);
      }
      for (const [peerId, addresses] of restoredAddresses) {
        await this.libp2p.peerStore.merge(peerIdFromString(peerId), { multiaddrs: addresses.map(address => multiaddr(address)) });
        this.explicitPairingAddresses.set(peerId, addresses);
      }
      if (relayReservation) {
        const effects = await this.relay.applyRelayReservation(
          relayReservation,
          relayReservation.fence.signal,
          relayReservation.fence,
        );
        relayReservation.fence.commitSynchronous(() => {
          this.relay.retainEffects(effects);
        });
      }
    } catch (error) {
      this.shutdown.abort(new Error('device_network_stopped'));
      await Promise.resolve(this.libp2p.stop()).catch(() => undefined);
      this.libp2p = undefined;
      this.introductions = undefined;
      throw error;
    }
    this.emitDevices();
  }

  public async stop(): Promise<void> {
    const node = this.libp2p;
    this.libp2p = undefined;
    this.shutdown.abort(new Error('device_network_stopped'));
    this.introductions = undefined;
    this.lanDialAddresses.clear();
    this.lanDialAttempts.clear();
    for (const peerId of this.trustedDevices.keys()) {
      this.options.modelHandler?.revoke(peerId);
      this.wikiGitHandler?.revoke(peerId);
    }
    try {
      if (node) await node.stop();
    } finally {
      this.relay.resetEffects();
      this.pairing.reset();
      this.emitDevices();
    }
  }

  public async getLocalDevice(): Promise<Device> {
    const node = this.requireNode();
    return {
      peerId: node.peerId.toString(),
      displayName: this.options.identity.deviceName,
      platform: this.options.identity.platform,
      trustMode: 'local-pairing',
      reachability: {
        state: node.status === 'started' ? 'online' : 'offline',
        paths: node.status === 'started' ? ['lan'] : [],
      },
      capabilities: this.capabilities,
      multiaddrs: this.getMultiaddrs(),
      lastSeen: Date.now(),
    };
  }

  public async listDevices(): Promise<Device[]> {
    return this.toVisibleDevices();
  }

  public observeDevices(listener: (devices: Device[]) => void): () => void {
    this.listeners.add(listener);
    void this.listDevices().then(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public listPairingSessions(): Promise<PairingSession[]> {
    return this.pairing.listPairingSessions();
  }

  public observePairingSessions(listener: (sessions: PairingSession[]) => void): () => void {
    return this.pairing.observePairingSessions(listener);
  }

  public requestLocalPairing(peerId: string, options: LocalPairingRequestOptions = {}): Promise<PairingSession> {
    const record = this.trustedDevices.get(peerId);
    if (record?.revokedAt !== undefined && !(record.trustMode === 'local-pairing' && record.locallyUnpaired)) {
      return Promise.reject(new Error('device_not_trusted'));
    }
    return this.introductions?.pair(peerId, options) ?? this.pairing.requestLocalPairing(peerId, options);
  }

  /** Verify a user-selected route for an existing local pairing without sending pairing frames. */
  public async connectLocalPairedDevice(peerId: string, options: LocalPairedDeviceConnectionOptions): Promise<LocalPairedDeviceConnection> {
    const { signal } = options;
    const checkTrust = async () => {
      signal?.throwIfAborted();
      const record = this.trustedDevices.get(peerId);
      if (record?.trustMode !== 'local-pairing' || record.revokedAt !== undefined) throw new Error('device_not_locally_paired');
      if (!await this.authorizer.canOpenProtocol({ remotePeerId: peerId, protocol: RPC_PROTOCOL, direction: 'outbound' })) throw new Error('device_not_trusted');
      signal?.throwIfAborted();
      // Authorization may await a host policy while the pairing is removed.
      const current = this.trustedDevices.get(peerId);
      if (current?.trustMode !== 'local-pairing' || current.revokedAt !== undefined || current.publicKeyMultibase !== record.publicKeyMultibase) {
        throw new Error('device_not_locally_paired');
      }
    };
    await checkTrust();
    const addresses = strictPairingMultiaddrs(peerId, options.multiaddrs);
    const savedAddresses = strictPairingMultiaddrs(peerId, options.retainedMultiaddrs ?? []);
    if (addresses.length === 0) throw new Error('invalid_pairing_address');
    this.pendingPairedDialAddresses.add(addresses);
    try {
      // Explicit addresses plus force prevent an old LAN connection from making a new Tailnet route appear successful.
      const connection = await dialRoutes(
        this.requireNode(),
        peerIdFromString(peerId),
        addresses.map(address => multiaddr(address)),
        this.trustedDevices,
        signal,
        async connection => connection,
      );
      try {
        await checkTrust();
        if (connection.remotePeer.toString() !== peerId) throw new Error('pairing_address_peer_id_mismatch');
        const observed = connection.remoteAddr.toString();
        const address = strictPairingMultiaddrs(peerId, [/\/p2p\/[^/]+$/u.test(observed) ? observed : observed + '/p2p/' + peerId])[0];
        const retained = [...new Set([address, ...(this.explicitPairingAddresses.get(peerId) ?? []), ...savedAddresses])].slice(0, PAIRING_MAX_MULTIADDRS);
        this.explicitPairingAddresses.set(peerId, retained);
        const device = this.discoveredDevices.get(peerId);
        if (device) device.multiaddrs = [...new Set([...retained, ...(device.multiaddrs ?? [])])];
        this.emitDevices();
        return { peerId, multiaddrs: retained };
      } catch (error) {
        await connection.close().catch(() => undefined);
        throw error;
      }
    } finally {
      this.pendingPairedDialAddresses.delete(addresses);
    }
  }

  public acceptPairing(sessionId: string): Promise<void> {
    return this.pairing.acceptPairing(sessionId);
  }

  public rejectPairing(sessionId: string): Promise<void> {
    return this.pairing.rejectPairing(sessionId);
  }

  /** After removing the host grant, interrupt matching in-flight Git reads. */
  public revokeWikiGit(peerId: string, workspaceId?: string): void {
    this.wikiGitHandler?.revoke(peerId, workspaceId);
  }

  /** Remove the session from the host's allowlist first, then interrupt active reads. */
  public revokeArtifactStream(peerId: string, sessionId?: string): void {
    this.artifactHandler?.revoke(peerId, sessionId);
  }

  public async removeTrustedDevice(peerId: string): Promise<void> {
    const record = this.trustedDevices.get(peerId);
    if (record?.trustMode === 'local-pairing') {
      // A mutual peer must not silently re-introduce a removed device after a
      // restart. An explicit pairing from this device replaces the revocation.
      if (record.revokedAt !== undefined) return;
      const revoked: TrustedDeviceRecord = { ...record, revokedAt: Date.now(), locallyUnpaired: true, multiaddrs: [] };
      await this.options.trustStore?.saveTrustedDevice(revoked);
      this.trustedDevices.set(peerId, revoked);
      this.artifactHandler?.revoke(peerId);
      this.options.modelHandler?.revoke(peerId);
      this.wikiGitHandler?.revoke(peerId);
      if (this.libp2p) await revokePairedRelay(this.libp2p, peerIdFromString(peerId));
    } else {
      await this.options.trustStore?.removeTrustedDevice(peerId);
      this.trustedDevices.delete(peerId);
    }
    this.explicitPairingAddresses.delete(peerId);
    this.updateDeviceTrust(peerId, 'local-pairing', false);
    this.introductions?.changed(peerId);
    this.emitDevices();
  }

  private executionSignal(caller?: AbortSignal): AbortSignal {
    return caller ? AbortSignal.any([caller, this.shutdown.signal]) : this.shutdown.signal;
  }

  public async openStream(
    peerId: string,
    protocol: MemeLoopProtocol,
    options: DeviceStreamOptions = {},
  ): Promise<MemeLoopDuplexStream> {
    const { presentedGrant } = options;
    const signal = protocol === DEVICE_MODEL_PROTOCOL || protocol === ARTIFACT_STREAM_PROTOCOL ? this.executionSignal(options.signal) : options.signal;
    signal?.throwIfAborted();
    const authorization = this.authorizer.canOpenProtocol({
      remotePeerId: peerId,
      protocol,
      direction: 'outbound',
      presentedGrant,
    });
    const authorized = await (signal ? raceWithAbortSignal(authorization, signal) : authorization);
    signal?.throwIfAborted();
    if (!authorized) throw new Error('device_not_trusted');
    const node = this.requireNode();
    const targetPeer = peerIdFromString(peerId);
    const record = this.trustedDevices.get(peerId);
    const pairedOnly = protocol === DEVICE_MODEL_PROTOCOL || protocol === WIKI_GIT_PROTOCOL || protocol === ARTIFACT_STREAM_PROTOCOL;
    if (pairedOnly && (record?.trustMode !== 'local-pairing' || record.revokedAt !== undefined)) {
      throw new Error('device_not_trusted');
    }
    const pairedRoutes = record?.trustMode === 'local-pairing' && record.revokedAt === undefined
      ? [...(record.multiaddrs ?? []), ...(this.introductions?.routes(peerId) ?? [])].filter(address => address.endsWith(`/p2p/${peerId}`))
      : [];
    const cloudRoutes = this.cloudDirectoryAddresses.get(peerId) ?? [];
    const addresses = [
      ...new Set([
        ...(this.explicitPairingAddresses.get(peerId) ?? []),
        ...(this.discoveredDevices.get(peerId)?.multiaddrs ?? []),
        ...pairedRoutes,
        ...cloudRoutes,
      ]),
    ];
    signal?.throwIfAborted();
    // Browser WS permits only explicit destinations. Newly introduced and
    // Cloud routes may not appear in the current discovery snapshot.
    const pending = [...pairedRoutes, ...cloudRoutes];
    this.pendingPairedDialAddresses.add(pending);
    let stream: Stream;
    try {
      stream = await dialPeerRoutes(node, targetPeer, protocol, addresses, this.trustedDevices, signal, this.denyRelayAddress);
    } finally {
      this.pendingPairedDialAddresses.delete(pending);
    }
    if (record?.trustMode === 'local-pairing' && this.trustedDevices.get(peerId) !== record) {
      const error = new Error('device_not_trusted');
      abortLibp2pStreamOnce(stream, error);
      throw error;
    }
    this.rememberConnectedPairingAddress(peerId);
    if (signal?.aborted) {
      abortLibp2pStreamOnce(stream, abortSignalError(signal));
      signal.throwIfAborted();
    }
    return wrapStream(stream, signal);
  }

  public async sendRpc<T>(
    peerId: string,
    method: string,
    parameters: unknown,
    options: DeviceStreamOptions = {},
  ): Promise<T> {
    assertDeviceRpcRequest(method, parameters, this.options.rpcMethods);
    return sendRpc<T>(this, peerId, method, parameters, { ...options, signal: this.executionSignal(options.signal) });
  }

  public async syncWithDevice(
    peerId: string,
    options: DeviceSyncOptions = {},
  ): Promise<SyncResult> {
    return syncWithDevice(
      {
        authorizer: this.authorizer,
        storage: this.options.syncStorage,
        createDeviceSyncEngine: (id, grant, ids) => this.createDeviceSyncEngine(id, grant, ids),
      },
      peerId,
      options,
    );
  }

  protected createDeviceSyncEngine(
    peerId: string,
    presentedGrant: DeviceConnectionGrant | undefined,
    conversationIds: string[] | undefined,
  ): ChatSyncEngine {
    if (!this.syncStorage) throw new Error('sync_storage_not_configured');
    const transport = new Libp2pDeviceSyncTransport({
      syncScope: this.syncScope,
      nodeId: this.options.identity.peerId,
      deviceNetwork: this,
      grantProvider: async (remotePeerId) => remotePeerId === peerId ? presentedGrant : undefined,
    });
    const peer = new PeerNodeSyncAdapter(peerId, transport);
    return new ChatSyncEngine({
      nodeId: this.options.identity.peerId,
      storage: this.syncStorage,
      peers: () => [peer],
      failOnMessageSyncError: true,
      conversationIds,
    });
  }

  public getTrustedDevice(peerId: string): TrustedDeviceRecord | undefined {
    return this.trustedDevices.get(peerId);
  }

  public upsertTrustedDevice(record: TrustedDeviceRecord): void {
    const previous = this.trustedDevices.get(record.peerId);
    this.trustedDevices.set(record.peerId, record);
    if (
      previous?.trustMode === 'local-pairing' &&
      (record.trustMode !== 'local-pairing' || record.revokedAt !== undefined || record.publicKeyMultibase !== previous.publicKeyMultibase)
    ) {
      this.options.modelHandler?.revoke(record.peerId);
      this.wikiGitHandler?.revoke(record.peerId);
    }
    this.updateDeviceTrust(record.peerId, record.trustMode, record.revokedAt === undefined);
    this.emitDevices();
  }

  public upsertDiscoveredDevice(device: Device): void {
    const multiaddrs = strictPeerBoundMultiaddrs(device.peerId, device.multiaddrs ?? []);
    const trustedRecord = this.trustedDevices.get(device.peerId);
    this.discoveredDevices.set(device.peerId, {
      ...device,
      multiaddrs,
      displayName: trustedRecord?.deviceName ?? device.displayName,
      platform: trustedRecord?.platform ?? device.platform,
      trustMode: trustedRecord?.trustMode ?? device.trustMode,
      trusted: device.trusted ?? trustedRecord !== undefined,
      lastSeen: device.lastSeen ?? trustedRecord?.lastSeen,
    });
    this.emitDevices();
  }

  /** Portable Cloud live-directory capability consumed by the shared Core adapter. */
  public listCloudDeviceAddressPeerIds(): string[] {
    return [...this.cloudDirectoryAddresses.keys()];
  }

  /**
   * Store only addresses cryptographically attributable to the advertised
   * target PeerId. openStream merges these into the peer store before dialing
   * that identity, so browser hosts do not depend on mDNS or a DHT.
   */
  public setCloudDeviceAddresses(peerId: string, addresses: readonly string[]): void {
    const multiaddrs = strictPeerBoundMultiaddrs(peerId, addresses);
    this.cloudDirectoryAddresses.set(peerId, multiaddrs);
    const current = this.discoveredDevices.get(peerId);
    if (current) this.discoveredDevices.set(peerId, { ...current, multiaddrs });
  }

  public removeCloudDeviceAddresses(peerId: string): void {
    this.cloudDirectoryAddresses.delete(peerId);
    const current = this.discoveredDevices.get(peerId);
    if (current?.trustMode === 'cloud-account') {
      this.discoveredDevices.set(peerId, { ...current, multiaddrs: [] });
    }
  }

  public upsertCloudDiscoveredDevice(device: Device): void {
    const multiaddrs = this.cloudDirectoryAddresses.get(device.peerId) ??
      strictPeerBoundMultiaddrs(device.peerId, device.multiaddrs ?? []);
    this.upsertDiscoveredDevice({ ...device, multiaddrs });
  }

  public removeCloudDiscoveredDevice(peerId: string): void {
    if (this.discoveredDevices.get(peerId)?.trustMode === 'cloud-account') {
      this.discoveredDevices.delete(peerId);
      this.emitDevices();
    }
  }

  public upsertCloudTrustedDevice(record: TrustedDeviceRecord): void {
    if (record.trustMode !== 'cloud-account') throw new Error('invalid_cloud_trust_record');
    this.upsertTrustedDevice(record);
  }

  public async removeCloudTrustedDevice(peerId: string): Promise<void> {
    if (this.trustedDevices.get(peerId)?.trustMode !== 'cloud-account') return;
    this.trustedDevices.delete(peerId);
    await this.options.trustStore?.removeTrustedDevice(peerId);
    this.updateDeviceTrust(peerId, 'cloud-account', false);
    this.emitDevices();
  }

  public configureRelayReservation(token: DeviceRelayReservationToken, signal: AbortSignal, fence: DeviceCloudCommitFence): Promise<void> {
    return this.relay.configureRelayReservation(token, signal, fence);
  }

  public clearRelayReservation(signal?: AbortSignal): Promise<void> {
    return this.relay.clearRelayReservation(signal);
  }

  /** Connect a native DNS-SD result as an untrusted peer. Noise verifies the TXT peer ID. */
  public async discoverLanPeer(peerId: string, addresses: readonly string[], displayName = 'TidGi Desktop'): Promise<boolean> {
    const node = this.requireNode();
    const validated = lanWebSocketAddresses(peerId, addresses);
    if (peerId === node.peerId.toString()) return false;
    const current = this.discoveredDevices.get(peerId);
    const record = this.trustedDevices.get(peerId);
    const online = node.getConnections(peerIdFromString(peerId)).length > 0;
    if (!current && this.discoveredDevices.size >= 128) return false;
    this.discoveredDevices.set(peerId, {
      peerId,
      displayName: record?.deviceName ?? (online ? current?.displayName : undefined) ?? lanDisplayName(displayName),
      platform: record?.platform ?? current?.platform ?? 'desktop',
      trustMode: record?.trustMode ?? 'local-pairing',
      trusted: record !== undefined && record.revokedAt === undefined,
      reachability: { state: online ? 'online' : 'nearby', paths: ['lan'] },
      capabilities: current?.capabilities ?? emptyCapabilities,
      multiaddrs: validated,
      lastSeen: Date.now(),
    });
    this.emitDevices();
    if (online) return true;
    if (this.lanDialAddresses.size >= 4 || this.lanDialAddresses.has(peerId)) return false;
    const now = Date.now();
    if (now - (this.lanDialAttempts.get(peerId) ?? 0) < 30_000) return false;
    for (const [id, attemptedAt] of this.lanDialAttempts) {
      if (now - attemptedAt >= 30_000) this.lanDialAttempts.delete(id);
    }
    if (this.lanDialAttempts.size >= 64 && !this.lanDialAttempts.has(peerId)) return false;
    this.lanDialAttempts.set(peerId, now);
    this.lanDialAddresses.set(peerId, validated);
    try {
      await node.dial(validated.map(address => multiaddr(address)), { signal: AbortSignal.timeout(8_000) });
      return true;
    } finally {
      this.lanDialAddresses.delete(peerId);
    }
  }

  /** Native DNS-SD removal must not leave stale unpaired devices in Nearby. */
  public forgetLanPeer(peerId: string): void {
    if (!this.discoveredDevices.has(peerId)) return;
    if (this.trustedDevices.has(peerId) || this.libp2p?.getConnections(peerIdFromString(peerId)).length) return;
    this.discoveredDevices.delete(peerId);
    this.emitDevices();
  }

  public getMultiaddrs(): string[] {
    return this.libp2p?.getMultiaddrs().map((address) => address.toString()) ?? [];
  }

  private readonly isPairedRelayPeer = (peerId: string): boolean => {
    const record = this.trustedDevices.get(peerId);
    return record?.trustMode === 'local-pairing' && record.revokedAt === undefined;
  };

  /** Discovery and the peer store can retain circuits beyond a pairing or Cloud login. */
  private readonly denyRelayAddress = (address: string): boolean => {
    for (const [, relayId] of address.matchAll(/\/p2p\/([^/]+)\/p2p-circuit/gu)) {
      if (this.isPairedRelayPeer(relayId)) continue;
      if (this.trustedDevices.get(relayId)?.revokedAt !== undefined) return true;
      const configured = this.relay.currentVerifiedRelayReservation()?.relayMultiaddrs;
      if (configured?.some(route => route.endsWith(`/p2p/${relayId}`))) continue;
      const target = address.match(/\/p2p-circuit\/p2p\/([^/]+)$/u)?.[1];
      if (!target || !this.cloudDirectoryAddresses.get(target)?.includes(address)) return true;
    }
    return false;
  };

  private async createNode(
    relayReservation?: VerifiedRelayReservation,
  ): Promise<Libp2p> {
    const privateKey = await privateKeyFromIdentity(this.options.identity);
    const listen = this.options.listen ?? defaultListen;
    return await this.options.nodeFactory({
      isPairedRelayPeer: this.isPairedRelayPeer,
      denyRelayAddress: this.denyRelayAddress,
      isPairedRelayAddress: address => this.isPairedRelayPeer(address.match(/\/p2p\/([^/]+)\/p2p-circuit/u)?.[1] ?? ''),
      agentVersion: deviceAgentVersion(this.options.identity),
      isPreferredDialAddress: address => {
        const peerId = multiaddr(address).getComponents().at(-1)?.value;
        if (!peerId) return false;
        const preferred = this.explicitPairingAddresses.get(peerId)?.[0];
        return preferred !== undefined &&
          preferred.replace(/\/p2p\/[^/]+$/u, '') === address.replace(/\/p2p\/[^/]+$/u, '');
      },
      isExplicitDialAddress: address => {
        const transportAddress = (value: string) => value.replace(/\/p2p\/[^/]+$/u, '');
        const target = transportAddress(address);
        for (const addresses of this.lanDialAddresses.values()) {
          if (addresses.some(value => transportAddress(value) === target)) return true;
        }
        for (const addresses of [...this.explicitPairingAddresses.values(), ...this.pendingPairedDialAddresses]) {
          if (addresses.some(value => transportAddress(value) === target)) return true;
        }
        for (const { peerId, revokedAt } of this.trustedDevices.values()) {
          if (revokedAt !== undefined) continue;
          if (this.discoveredDevices.get(peerId)?.multiaddrs?.some(value => transportAddress(value) === target)) return true;
        }
        return false;
      },
      privateKey,
      listen,
      bootstrapMultiaddrs: [
        ...new Set([
          ...this.bootstrapMultiaddrs,
          ...(relayReservation?.bootstrapMultiaddrs ?? []),
          ...(relayReservation?.relayMultiaddrs ?? []),
        ]),
      ],
      enableCircuitRelay: this.options.enableCircuitRelay !== false,
      enableMdns: this.options.enableMdns !== false,
    });
  }

  private async loadTrustedDevicesFromStore(): Promise<void> {
    const records = await this.options.trustStore?.loadTrustedDevices();
    for (const record of records ?? []) {
      this.trustedDevices.set(record.peerId, record);
    }
  }

  private registerDiscoveryListeners(node: Libp2p): void {
    node.addEventListener('peer:discovery', (event) => {
      const detail = event.detail;
      const peerId = detail.id.toString();
      const trustedRecord = this.trustedDevices.get(peerId);
      const current = this.discoveredDevices.get(peerId);
      this.discoveredDevices.set(peerId, {
        peerId,
        displayName: trustedRecord?.deviceName ?? current?.displayName ?? peerId,
        platform: trustedRecord?.platform ?? current?.platform ?? 'cli',
        trustMode: trustedRecord?.trustMode ?? 'local-pairing',
        trusted: trustedRecord !== undefined && trustedRecord.revokedAt === undefined,
        reachability: {
          state: current?.reachability.state === 'online' ? 'online' : 'nearby',
          paths: ['lan'],
        },
        capabilities: current?.capabilities ?? emptyCapabilities,
        multiaddrs: current?.multiaddrs?.length ? current.multiaddrs : detail.multiaddrs.map((address) => address.toString()),
        lastSeen: Date.now(),
      });
      this.emitDevices();
      if (this.options.autoDialDiscoveredPeers === true && detail.multiaddrs.length > 0) {
        void node.dial(detail.multiaddrs).catch(() => undefined);
      }
    });
    node.addEventListener('peer:identify', (event) => {
      if (this.libp2p !== node) return;
      const detail = event.detail;
      const metadata = parseDeviceAgentVersion(detail.agentVersion);
      const components = detail.connection.remoteAddr.getComponents();
      const host = components[0];
      // Inbound mobile connections have no advertised listening address. Identify
      // on this authenticated LAN connection lets the desktop offer pairing back.
      if (!metadata || host?.name !== 'ip4' || !isPrivateLanIPv4(host.value ?? '') || components.some(component => component.name === 'p2p-circuit')) return;
      const peerId = detail.peerId.toString();
      if (!this.discoveredDevices.has(peerId) && this.discoveredDevices.size >= 128) return;
      const record = this.trustedDevices.get(peerId);
      const current = this.discoveredDevices.get(peerId);
      const multiaddrs = detail.listenAddrs.slice(0, 8).flatMap(address => {
        if (address.getComponents()[0]?.value !== host.value) return [];
        const bound = address.toString().replace(/\/p2p\/[^/]+$/u, '') + '/p2p/' + peerId;
        try {
          return lanWebSocketAddresses(peerId, [bound]);
        } catch {
          return [];
        }
      });
      this.discoveredDevices.set(peerId, {
        peerId,
        ...metadata,
        trustMode: record?.trustMode ?? 'local-pairing',
        trusted: record !== undefined && record.revokedAt === undefined,
        reachability: { state: 'online', paths: ['lan'] },
        capabilities: current?.capabilities ?? emptyCapabilities,
        multiaddrs,
        lastSeen: Date.now(),
      });
      this.emitDevices();
    });
    node.addEventListener('peer:connect', (event) => {
      this.markPeerOnline(event.detail);
    });
    node.addEventListener('peer:disconnect', (event) => {
      this.markPeerOffline(event.detail);
    });
  }

  private async registerProtocolHandlers(node: Libp2p): Promise<void> {
    // A handler registered on an older node must never inherit a restarted node's lifetime.
    const stopSignal = this.shutdown.signal;
    const pairedHandlers = [
      [ARTIFACT_STREAM_PROTOCOL, this.artifactHandler, 'artifact_stream_failed'],
      [DEVICE_MODEL_PROTOCOL, this.options.modelHandler, 'model_stream_failed'],
      [WIKI_GIT_PROTOCOL, this.wikiGitHandler, 'wiki_git_failed'],
    ] as const;
    for (const [protocol, handler, failure] of pairedHandlers) {
      if (!handler) continue;
      await node.handle(protocol, async (stream, connection) => {
        const remotePeerId = connection.remotePeer.toString();
        const record = this.trustedDevices.get(remotePeerId);
        try {
          if (
            record?.trustMode !== 'local-pairing' || record.revokedAt !== undefined ||
            !await this.authorizer.canOpenProtocol({ remotePeerId, protocol, direction: 'inbound' }) ||
            this.trustedDevices.get(remotePeerId) !== record || this.libp2p !== node || stream.status !== 'open'
          ) {
            abortLibp2pStreamOnce(stream, new Error('device_not_trusted'));
            return;
          }
          await handler({ remotePeerId, stream: wrapStream(stream, protocol === WIKI_GIT_PROTOCOL ? undefined : stopSignal) });
        } catch {
          abortLibp2pStreamOnce(stream, new Error(failure));
        }
      }, { runOnLimitedConnection: true, ...(protocol !== DEVICE_MODEL_PROTOCOL ? { maxInboundStreams: 4 } : {}) });
    }
    const protocols: MemeLoopProtocol[] = [
      PAIRING_PROTOCOL,
      RPC_PROTOCOL,
      SYNC_PROTOCOL,
      ORCHESTRATION_PROTOCOL,
    ];
    await node.handle(
      protocols,
      async (stream, connection) => {
        const remotePeerId = connection.remotePeer.toString();
        if (stream.protocol === PAIRING_PROTOCOL) {
          if (
            !(await this.authorizer.canOpenProtocol({
              remotePeerId,
              protocol: PAIRING_PROTOCOL,
              direction: 'inbound',
            }))
          ) {
            abortLibp2pStreamOnce(stream, new Error('device_not_trusted'));
            return;
          }
          await this.pairing.handlePairingStream(stream, remotePeerId).catch((error: unknown) => {
            abortLibp2pStreamOnce(
              stream,
              error instanceof Error ? error : new Error('pairing_handler_failed'),
            );
          });
          return;
        }
        if (stream.protocol === SYNC_PROTOCOL) {
          await handleSyncStream({ authorizer: this.authorizer, storage: this.syncStorage, syncScope: this.syncScope }, stream, remotePeerId);
          return;
        }
        if (stream.protocol === RPC_PROTOCOL) {
          await handleRpcStream({ authorizer: this.authorizer, options: this.options }, stream, remotePeerId, connection.remoteAddr.toString(), stopSignal);
          return;
        }
        if (stream.protocol === ORCHESTRATION_PROTOCOL) {
          if (!this.options.orchestrationHandler) {
            abortLibp2pStreamOnce(stream, new Error('orchestration_handler_not_configured'));
            return;
          }
          await this.options
            .orchestrationHandler({
              remotePeerId,
              stream: wrapStream(stream),
              authorize: (presentedGrant: DeviceConnectionGrant | undefined) =>
                this.authorizer.canOpenProtocol({
                  remotePeerId,
                  protocol: ORCHESTRATION_PROTOCOL,
                  direction: 'inbound',
                  presentedGrant,
                }),
            })
            .catch((error: unknown) => {
              abortLibp2pStreamOnce(
                stream,
                error instanceof Error ? error : new Error('orchestration_handler_failed'),
              );
            });
          return;
        }
        if (
          !(await this.authorizer.canOpenProtocol({
            remotePeerId,
            protocol: stream.protocol as MemeLoopProtocol,
            direction: 'inbound',
          }))
        ) {
          abortLibp2pStreamOnce(stream, new Error('device_not_trusted'));
          return;
        }
        abortLibp2pStreamOnce(stream, new Error('protocol_handler_not_registered'));
      },
      {
        runOnLimitedConnection: true,
      },
    );
  }

  private refreshPairedPeers(peerId: string): void {
    if (!this.libp2p) return;
    refreshPairedRelays(this.libp2p);
    this.introductions?.changed(peerId);
  }

  private markPeerOnline(peerId: PeerId): void {
    const id = peerId.toString();
    this.rememberConnectedPairingAddress(id);
    const record = this.trustedDevices.get(id);
    if (record && record.revokedAt === undefined && !this.discoveredDevices.has(id)) {
      this.discoveredDevices.set(id, {
        peerId: id,
        displayName: record.deviceName,
        platform: record.platform,
        trustMode: record.trustMode,
        trusted: true,
        reachability: { state: 'online', paths: ['direct'] },
        capabilities: emptyCapabilities,
      });
    }
    if (record?.trustMode === 'local-pairing') this.refreshPairedPeers(id);
    const current = this.discoveredDevices.get(id);
    if (current) {
      current.reachability = { state: 'online', paths: current.reachability.paths };
      current.lastSeen = Date.now();
      this.emitDevices();
    }
  }

  private rememberConnectedPairingAddress(peerId: string): void {
    const retained = this.explicitPairingAddresses.get(peerId);
    if (!retained) return;
    const connections = this.libp2p?.getConnections(peerIdFromString(peerId))
      .filter(connection => connection.direction === 'outbound' && connection.status === 'open') ?? [];
    const transportAddress = (address: string) => address.replace(/\/p2p\/[^/]+$/u, '');
    const connection = connections.find(candidate => transportAddress(candidate.remoteAddr.toString()) === transportAddress(retained[0])) ?? connections[0];
    if (!connection) return;
    const address = connection.remoteAddr.toString();
    this.explicitPairingAddresses.set(peerId, [address, ...retained.filter(value => value !== address)]);
  }

  private markPeerOffline(peerId: PeerId): void {
    const id = peerId.toString();
    if (this.trustedDevices.has(id)) this.introductions?.changed(id);
    const current = this.discoveredDevices.get(id);
    if (current) {
      current.reachability = { state: 'offline', paths: [] };
      current.lastSeen = Date.now();
      this.emitDevices();
    }
  }

  private updateDeviceTrust(
    peerId: string,
    trustMode: Device['trustMode'],
    trusted: boolean,
  ): void {
    const current = this.discoveredDevices.get(peerId);
    if (current) {
      this.discoveredDevices.set(peerId, {
        ...current,
        trustMode,
        trusted,
      });
    }
  }

  private toVisibleDevices(): Device[] {
    const visible = new Map(this.discoveredDevices);
    for (const record of this.trustedDevices.values()) {
      const current = visible.get(record.peerId);
      if (current) {
        visible.set(record.peerId, {
          ...current,
          displayName: record.deviceName,
          platform: record.platform,
          trustMode: record.trustMode,
          trusted: record.revokedAt === undefined,
          lastSeen: current.lastSeen ?? record.lastSeen,
        });
        continue;
      }
      if (record.revokedAt !== undefined) continue;
      visible.set(record.peerId, {
        peerId: record.peerId,
        displayName: record.deviceName,
        platform: record.platform,
        trustMode: record.trustMode,
        trusted: true,
        reachability: {
          state: 'offline',
          paths: [],
        },
        capabilities: emptyCapabilities,
        lastSeen: record.lastSeen,
      });
    }
    this.introductions?.addCandidates(visible);
    return [...visible.values()];
  }

  private emitDevices(): void {
    const devices = this.toVisibleDevices();
    for (const listener of this.listeners) listener(devices);
  }

  private requireNode(): Libp2p {
    if (!this.libp2p) throw new Error('device_network_not_started');
    return this.libp2p;
  }
}
