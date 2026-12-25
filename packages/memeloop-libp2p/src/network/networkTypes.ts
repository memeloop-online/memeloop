import type { Libp2p, PrivateKey } from '@libp2p/interface';
import type {
  ArtifactStreamProvider,
  DeviceAuthorizer,
  DeviceCapabilities,
  DeviceModelStreamHandler,
  DeviceNetworkListenOptions,
  DeviceOrchestrationStreamHandler,
  DeviceRpcHandler,
  DeviceRpcMethodRegistration,
  DeviceTrustStore,
  FullAgentStorage,
  LocalDeviceIdentity,
  TrustedDeviceRecord,
} from 'memeloop/device-network/portable';
import type { WikiGitHost } from './wikiGit.js';

export interface Libp2pDeviceNetworkServiceOptions {
  identity: LocalDeviceIdentity;
  capabilities?: DeviceCapabilities;
  trustedDevices?: TrustedDeviceRecord[];
  trustStore?: DeviceTrustStore;
  authorizer?: DeviceAuthorizer;
  listen?: DeviceNetworkListenOptions;
  bootstrapMultiaddrs?: string[];
  enableCircuitRelay?: boolean;
  enableMdns?: boolean;
  autoDialDiscoveredPeers?: boolean;
  syncStorage?: FullAgentStorage;
  /** Paired clients share main chats. Full replication is for dedicated replicas. */
  syncScope?: 'main' | 'full';
  rpcHandler?: DeviceRpcHandler;
  /** Explicit host contracts accepted for outbound validation and inbound dispatch. */
  rpcMethods?: readonly DeviceRpcMethodRegistration[];
  /**
   * Resolve a run to its durable, authenticated owner and resources. Cloud
   * grants cannot authorize run-id-only RPCs without this binding.
   */
  resolveRunGrantResources?: (
    runId: string,
    remotePeerId: string,
  ) => Promise<DeviceRpcRunGrantResources | undefined>;
  orchestrationHandler?: DeviceOrchestrationStreamHandler;
  /** Optional host-local model sharing, independently authorized for each paired peer. */
  modelHandler?: DeviceModelStreamHandler;
  /** Opt-in binary reads. The provider must authorize the peer, live session and artifact together. */
  artifactStream?: ArtifactStreamProvider;
  /** Opt-in read-only Git service. Local pairing alone never grants repository access. */
  wikiGit?: WikiGitHost;
  relayReservationVerification?: RelayReservationVerificationOptions;
  nodeFactory: Libp2pNodeFactory;
}

export interface DeviceRpcRunGrantResources {
  requestPeerId: string;
  conversationId: string;
  definitionId: string;
}

export interface RelayReservationVerificationOptions {
  /** Return the currently pinned Cloud grant/admission verification key. */
  getVerificationPublicKeyMultibase: () => string | undefined;
  /** Must match the private relay's full circuit reservation lifetime. */
  reservationTtlMs?: number;
  /** Extra token lifetime required beyond the relay reservation lifetime. */
  reservationSafetyMarginMs?: number;
  now?: () => number;
}

export interface Libp2pNodeFactoryOptions {
  /** Live local pairing check. Without it a node must not provide relay service. */
  isPairedRelayPeer?: (peerId: string) => boolean | Promise<boolean>;
  isPairedRelayAddress?: (address: string) => boolean;
  denyRelayAddress?: (address: string) => boolean;
  agentVersion?: string;
  /** Prefer a retained successful pairing route over newly advertised addresses. */
  isPreferredDialAddress?: (address: string) => boolean;
  /** Destinations explicitly selected for pairing or belonging to a trusted peer. */
  isExplicitDialAddress?: (address: string) => boolean;
  bootstrapMultiaddrs: string[];
  enableCircuitRelay: boolean;
  enableMdns: boolean;
  listen: DeviceNetworkListenOptions;
  privateKey: PrivateKey;
}

export type Libp2pNodeFactory = (options: Libp2pNodeFactoryOptions) => Promise<Libp2p>;
