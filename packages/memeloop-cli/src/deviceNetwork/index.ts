import { Libp2pDeviceNetworkService } from '@memeloop/libp2p';
import { wikiWebRpc } from '@memeloop/tiddlywiki/node';
import { CONVERSATION_TOOLS_RPC_METHODS, isScriptToolsRpcMethod, SCRIPT_TOOLS_RPC_REGISTRATIONS } from 'memeloop';
import type { DeviceAuthorizer, DeviceCapabilities, DeviceRpcHandler, DeviceRpcMethodRegistration, DeviceTrustStore, FullAgentStorage } from 'memeloop';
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
export { pairWithInviteFile } from './pairingInviteFile.js';
export type { PairingInviteEvidence, PairingInviteNetwork } from './pairingInviteFile.js';
export { deviceTrustStorePath, FileDeviceTrustStore, getDefaultDeviceTrustStorePath } from './trustStore.js';
export type { CliCloudDirectorySnapshotTrustStore } from './trustStore.js';

interface CliDeviceRpcOptions {
  wikiRpc?: DeviceRpcHandler;
  rpcHandler?: DeviceRpcHandler;
  conversationToolChildRpc?: DeviceRpcHandler;
  scriptToolsRpc?: DeviceRpcHandler;
  rpcMethods?: readonly DeviceRpcMethodRegistration[];
}

export function createCliDeviceRpcRouter(input: CliDeviceRpcOptions): Pick<CliDeviceRpcOptions, 'rpcHandler' | 'rpcMethods'> {
  const { scriptToolsRpc, conversationToolChildRpc, rpcHandler, rpcMethods } = input;
  if (!scriptToolsRpc && !conversationToolChildRpc && !input.wikiRpc) return { rpcHandler, rpcMethods };
  return {
    rpcMethods: scriptToolsRpc ? [...rpcMethods ?? [], ...SCRIPT_TOOLS_RPC_REGISTRATIONS] : rpcMethods,
    rpcHandler(request) {
      if (input.wikiRpc && request.method === wikiWebRpc.method) return input.wikiRpc(request);
      if (scriptToolsRpc && isScriptToolsRpcMethod(request.method)) return scriptToolsRpc(request);
      if (conversationToolChildRpc && request.method === CONVERSATION_TOOLS_RPC_METHODS.child) return conversationToolChildRpc(request);
      if (!rpcHandler) throw new Error('rpc_method_not_found');
      return rpcHandler(request);
    },
  };
}

interface CliDeviceNetworkOptions extends CliDeviceRpcOptions {
  identity: CliDeviceIdentity;
  capabilities?: DeviceCapabilities;
  trustStore?: DeviceTrustStore;
  authorizer?: DeviceAuthorizer;
  syncStorage?: FullAgentStorage;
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
  getRelayAdmissionVerificationPublicKeyMultibase?: () => string | undefined;
}

export function createCliDeviceNetworkService(input: CliDeviceNetworkOptions): Libp2pDeviceNetworkService {
  const trustStore = input.trustStore ?? new FileDeviceTrustStore(deviceTrustStorePath(input.identity.peerId));
  return new Libp2pDeviceNetworkService({
    identity: input.identity,
    capabilities: input.capabilities,
    trustStore,
    authorizer: input.authorizer,
    enableMdns: true,
    syncStorage: input.syncStorage,
    ...createCliDeviceRpcRouter(input),
    modelHandler: input.modelHandler,
    artifactStream: input.artifactStream,
    resolveRunGrantResources: input.resolveRunGrantResources,
    ...(input.getRelayAdmissionVerificationPublicKeyMultibase
      ? {
        relayReservationVerification: {
          getVerificationPublicKeyMultibase: input.getRelayAdmissionVerificationPublicKeyMultibase,
        },
      }
      : {}),
  });
}
