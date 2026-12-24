import { type AgentModelConfig, assertAgentModelConfig } from '../agent/types.js';
import { resolveAgentModelRoute, type ResolvedAgentModelRoute } from '../llm/prepareModelRequest.js';
import type { ProviderAccountConfig } from '../llm/providerAccount.js';
import { ProviderRegistry } from '../llm/providerRegistry.js';
import { createDeviceModelProvider, listDeviceModelAccounts, requestConversationModel } from './deviceModel.js';
import { isConversationModelProviderId, publicModelAccounts } from './deviceModelWire.js';
import type { Device, DeviceNetworkService } from './types.js';

export interface SharedModelAccount extends ProviderAccountConfig {
  ownerPeerId: string;
  ownerDisplayName: string;
}

const DIRECTORY_CONCURRENCY = 4;
const DIRECTORY_PEER_TIMEOUT_MS = 3_000;

type ModelNetwork = Pick<DeviceNetworkService, 'openStream' | 'getLocalDevice'>;
type DirectoryNetwork = ModelNetwork & Pick<DeviceNetworkService, 'listDevices'>;

/** Never let a private route or credentials from a peer become a host configuration. */
function isSharedAccount(account: ProviderAccountConfig): boolean {
  return account.enabled !== false && account.models.length > 0 &&
    account.baseUrl === undefined && account.secretRef === undefined &&
    account.models.every(model => model.requestDefaults?.providerOptions === undefined);
}

/** Discover each local pairing independently. Old and unreachable peers contribute no accounts. */
export async function listSharedModelAccounts(
  network: DirectoryNetwork,
  signal?: AbortSignal,
): Promise<SharedModelAccount[]> {
  const { peers } = await directoryPeers(network, signal);
  return discoverAccounts(network, peers, signal);
}

async function directoryPeers(network: DirectoryNetwork, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const [local, devices] = await Promise.all([network.getLocalDevice(), network.listDevices()]);
  signal?.throwIfAborted();
  const peers = new Map<string, Device>();
  for (const device of devices) {
    if (device.peerId !== local.peerId && device.trusted && device.trustMode === 'local-pairing') peers.set(device.peerId, device);
  }
  return { local, peers };
}

async function discoverAccounts(network: DirectoryNetwork, peers: Map<string, Device>, signal?: AbortSignal): Promise<SharedModelAccount[]> {
  const pending = peers.values();
  const results = new Map<string, SharedModelAccount[]>();
  async function discover() {
    for (const device of pending) {
      signal?.throwIfAborted();
      const controller = new AbortController();
      const abort = () => {
        controller.abort(signal?.reason);
      };
      signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(() => {
        controller.abort();
      }, DIRECTORY_PEER_TIMEOUT_MS);
      try {
        const accounts = await listDeviceModelAccounts(network, device.peerId, controller.signal);
        controller.signal.throwIfAborted();
        const unique = new Map<string, SharedModelAccount>();
        for (const account of accounts) {
          if (!isSharedAccount(account) || unique.has(account.providerId)) continue;
          unique.set(account.providerId, { ...account, ownerPeerId: device.peerId, ownerDisplayName: device.displayName });
        }
        results.set(device.peerId, [...unique.values()]);
      } catch {
        signal?.throwIfAborted();
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(peers.size, DIRECTORY_CONCURRENCY) }, discover));
  signal?.throwIfAborted();
  return [...peers.keys()].flatMap(peerId => results.get(peerId) ?? []);
}

/** The controller may select routes available to this executor, not routes only available to itself. */
export async function listExecutionModelAccounts(
  network: DirectoryNetwork,
  remotePeerId: string,
  localAccounts: {
    isSharedWith(peerId: string): boolean | Promise<boolean>;
    listAccounts(): Promise<readonly ProviderAccountConfig[]>;
  },
  signal?: AbortSignal,
): Promise<SharedModelAccount[]> {
  async function requirePairing() {
    const directory = await directoryPeers(network, signal);
    if (!directory.peers.has(remotePeerId)) throw new Error('rpc_permission_denied:memeloop.agent.listExecutionModels');
    return directory;
  }
  const { peers } = await requirePairing();
  const shared = await discoverAccounts(network, peers, signal);
  // Do not expose the executor's own routes unless the controller was explicitly granted them.
  const accounts = await localAccounts.isSharedWith(remotePeerId) ? await localAccounts.listAccounts() : [];
  const { local, peers: current } = await requirePairing();
  const available = shared.filter(account => current.has(account.ownerPeerId));
  if (accounts.length && await localAccounts.isSharedWith(remotePeerId)) {
    available.push(...publicModelAccounts(accounts).map(account => ({ ...account, ownerPeerId: local.peerId, ownerDisplayName: local.displayName })));
  }
  signal?.throwIfAborted();
  return available;
}

/** Resolve against the actual owner, never a cached picker entry or another host's same-named account. */
export async function resolvePeerModelRoute(
  network: ModelNetwork,
  selection: AgentModelConfig,
  conversationId?: string,
): Promise<ResolvedAgentModelRoute | undefined> {
  assertAgentModelConfig(selection);
  const { ownerPeerId, providerId, modelId } = selection;
  if (ownerPeerId === undefined || ownerPeerId === (await network.getLocalDevice()).peerId) return undefined;
  if (isConversationModelProviderId(providerId)) {
    if (!conversationId) throw new Error('conversation_model_scope_required');
    const model = await requestConversationModel(network, ownerPeerId, { conversationId, providerId, modelId });
    const registry = new ProviderRegistry();
    registry.register({ kind: 'host', ownerId: ownerPeerId }, createDeviceModelProvider(network, ownerPeerId, providerId), { models: [model] });
    const bindRun: NonNullable<ResolvedAgentModelRoute['bindRun']> = run => {
      if (run.requestPeerId !== ownerPeerId || run.conversationId !== conversationId) throw new Error('conversation_model_requester_mismatch');
      return createDeviceModelProvider(network, ownerPeerId, providerId, { conversationId, runId: run.runId });
    };
    return Object.freeze({ ...resolveAgentModelRoute(registry, selection), remote: true, bindRun });
  }
  const accounts = await listDeviceModelAccounts(network, ownerPeerId);
  const matches = accounts.filter(account => account.providerId === providerId && isSharedAccount(account));
  if (matches.length !== 1) throw new Error('peer_model_account_unavailable');
  const models = matches[0].models.filter(model => model.modelId === modelId);
  if (models.length !== 1) throw new Error('peer_model_route_unavailable');
  const registry = new ProviderRegistry();
  registry.register({ kind: 'host', ownerId: ownerPeerId }, createDeviceModelProvider(network, ownerPeerId, providerId), { models });
  const catalog = matches[0].catalogProvider?.models;
  const catalogModel = catalog?.find(item => item.id === modelId) ?? catalog?.find(item => item.id === models[0].wireModelId);
  return Object.freeze({ ...resolveAgentModelRoute(registry, selection), remote: true, catalogModel });
}
