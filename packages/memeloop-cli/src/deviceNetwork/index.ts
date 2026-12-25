import { Libp2pDeviceNetworkService } from '@memeloop/libp2p';
import { CONVERSATION_TOOLS_RPC_METHODS } from 'memeloop';
import type {
  DeviceAuthorizer,
  DeviceCapabilities,
  DeviceOrchestrationStreamHandler,
  DeviceRpcHandler,
  DeviceRpcMethodRegistration,
  DeviceTrustStore,
  FullAgentStorage,
} from 'memeloop';
import type { CliDeviceIdentity } from './identity.js';
import { deviceTrustStorePath, FileDeviceTrustStore } from './trustStore.js';

export {
  buildDeviceConnectionGrantMessage,
  buildDeviceRelayReservationTokenMessage,
  CloudDeviceAuthorizer,
  createDeviceIdentity,
  createSignedDevicePairingInvite,
  decodePublicKeyMultibase,
  Libp2pDeviceNetworkService,
  signDeviceBinding as signLibp2pDeviceBinding,
  verifyDeviceBinding,
  verifyDeviceConnectionGrant,
  verifyDevicePairingInviteIdentity,
  verifyDeviceRelayReservationToken,
} from '@memeloop/libp2p';
export { authorizeAgentRuntimeRpcWithDeviceAuthorizer, locallyPairedRecord, MutableDeviceAuthorizer } from './authorizer.js';
export { DeviceCloudClient, normalizeDeviceCloudConfiguration } from './cloudClient.js';
export { CliCloudConnection, hasValidDirectDeviceAddress } from './cloudConnection.js';
export type { CliCloudConnectionOptions, CliCloudNetworkAdapter } from './cloudConnection.js';
export { syncCliCloudDirectory } from './cloudDirectory.js';
export type { CliCloudDirectoryNetwork } from './cloudDirectory.js';
export { getDefaultDeviceIdentityPath, loadOrCreateDeviceIdentity, signDeviceBinding } from './identity.js';
export type { CliDeviceIdentity, DeviceIdentitySecretStore, LoadOrCreateDeviceIdentityOptions } from './identity.js';
export { createOrdinaryPeerOrchestrationHandler, ordinaryPeerNamespace } from './ordinaryPeerOrchestration.js';
export { pairWithInviteFile } from './pairingInviteFile.js';
export type { PairingInviteEvidence, PairingInviteNetwork } from './pairingInviteFile.js';
export { deviceTrustStorePath, FileDeviceTrustStore, getDefaultDeviceTrustStorePath } from './trustStore.js';
export type { CliCloudDirectorySnapshotTrustStore } from './trustStore.js';

export function createCliDeviceNetworkService(input: {
  identity: CliDeviceIdentity;
  capabilities?: DeviceCapabilities;
  trustStore?: DeviceTrustStore;
  authorizer?: DeviceAuthorizer;
  syncStorage?: FullAgentStorage;
  rpcHandler?: DeviceRpcHandler;
  conversationToolChildRpc?: DeviceRpcHandler;
  rpcMethods?: readonly DeviceRpcMethodRegistration[];
  modelHandler?: ConstructorParameters<typeof Libp2pDeviceNetworkService>[0]['modelHandler'];
  artifactStream?: ConstructorParameters<typeof Libp2pDeviceNetworkService>[0]['artifactStream'];
  resolveRunGrantResources?: (
    runId: string,
    remotePeerId: string,
  ) => Promise<
    {
      requestPeerId: string;
      conversationId: string;
      definitionId: string;
    } | undefined
  >;
  orchestrationHandler?: DeviceOrchestrationStreamHandler;
  getRelayAdmissionVerificationPublicKeyMultibase?: () => string | undefined;
}): Libp2pDeviceNetworkService {
  const trustStore = input.trustStore ?? new FileDeviceTrustStore(deviceTrustStorePath(input.identity.peerId));
  return new Libp2pDeviceNetworkService({
    identity: input.identity,
    capabilities: input.capabilities,
    trustStore,
    authorizer: input.authorizer,
    enableMdns: true,
    syncStorage: input.syncStorage,
    rpcHandler: input.conversationToolChildRpc
      ? request => {
        if (request.method === CONVERSATION_TOOLS_RPC_METHODS.child) return input.conversationToolChildRpc!(request);
        if (!input.rpcHandler) throw new Error('rpc_method_not_found');
        return input.rpcHandler(request);
      }
      : input.rpcHandler,
    rpcMethods: input.rpcMethods,
    modelHandler: input.modelHandler,
    artifactStream: input.artifactStream,
    resolveRunGrantResources: input.resolveRunGrantResources,
    orchestrationHandler: input.orchestrationHandler,
    ...(input.getRelayAdmissionVerificationPublicKeyMultibase
      ? {
        relayReservationVerification: {
          getVerificationPublicKeyMultibase: input.getRelayAdmissionVerificationPublicKeyMultibase,
        },
      }
      : {}),
  });
}
