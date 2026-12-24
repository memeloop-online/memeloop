import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestStorage } from '../../__tests__/testStorage.js';
import { prepareModelRequest, resolveExecutionModelRoute } from '../../llm/prepareModelRequest.js';
import type { ProviderAccountConfig } from '../../llm/providerAccount.js';
import { ProviderRegistry } from '../../llm/providerRegistry.js';
import type { AgentFrameworkContext } from '../../types.js';
import { createDeviceModelProvider, listDeviceModelAccounts } from '../deviceModel.js';
import { listExecutionModelAccounts, listSharedModelAccounts, resolvePeerModelRoute } from '../sharedModelDirectory.js';
import type { Device } from '../types.js';

vi.mock('../deviceModel.js', () => ({ createDeviceModelProvider: vi.fn(), listDeviceModelAccounts: vi.fn() }));

const selection = { ownerPeerId: 'phone', providerId: 'personal', modelId: 'foo/bar' };
const account: ProviderAccountConfig = {
  providerId: selection.providerId,
  providerType: 'openai',
  models: [{ modelId: selection.modelId, wireModelId: 'wire', apiMode: 'responses', limit: { context: 8192 }, requestDefaults: { topP: 0.8 } }],
};

function device(peerId: string, options?: Partial<Device>): Device {
  return {
    peerId,
    displayName: peerId.toUpperCase(),
    platform: 'desktop',
    trusted: true,
    trustMode: 'local-pairing',
    capabilities: { tools: [], mcpServers: [], hasWiki: false, imChannels: [], wikis: [] },
    reachability: { state: 'online', paths: ['direct'] },
    ...options,
  };
}

function network(devices: Device[] = []) {
  return { getLocalDevice: async () => device('local'), listDevices: async () => devices, openStream: vi.fn() };
}

function routeContext(resolveModelBindings: NonNullable<AgentFrameworkContext['resolveModelBindings']>, host?: ReturnType<typeof network>): AgentFrameworkContext {
  return {
    storage: createTestStorage(),
    tools: { registerTool: vi.fn(), getTool: () => undefined, listTools: () => [] },
    resolveModelBindings,
    resolvePeerModelRoute: host && resolvePeerModelRoute.bind(undefined, host),
  };
}

afterEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
});

describe('shared model directory', () => {
  it('isolates concurrent conversation bindings for the same public provider and model IDs', async () => {
    const modelConfig = { providerId: account.providerId, modelId: selection.modelId };
    const resolveModelBindings = vi.fn(async (conversationId?: string) => {
      const modelProviderRegistry = new ProviderRegistry();
      const models = account.models.map(route => ({ ...route, wireModelId: `route-${conversationId}` }));
      modelProviderRegistry.register({ kind: 'plugin', ownerId: `wiki-${conversationId}` }, { name: account.providerId, chat: vi.fn() }, { models });
      return { modelProviderRegistry };
    });
    const context = routeContext(resolveModelBindings);
    const routes = await Promise.all(['a', 'b'].map(id => resolveExecutionModelRoute(context, { modelConfig }, id)));
    expect(resolveModelBindings.mock.calls).toEqual([['a', modelConfig], ['b', modelConfig]]);
    expect(routes.map(route => route.wireModelId)).toEqual(['route-a', 'route-b']);
  });

  it('shows owners that share with the executor and only explicitly shared local routes to its controller', async () => {
    const host = network([device('mac'), device('win')]);
    const listAccounts = vi.fn(async () => [{ ...account, secretRef: 'private', baseUrl: 'https://private.invalid' }]);
    const isSharedWith = vi.fn(async (peerId: string) => peerId === 'mac');
    const options = { listAccounts, isSharedWith };
    vi.mocked(listDeviceModelAccounts).mockImplementation(async (_, owner) => owner === 'win' ? [account] : []);
    const win = { ...account, ownerPeerId: 'win', ownerDisplayName: 'WIN' };
    const local = { ...account, ownerPeerId: 'local', ownerDisplayName: 'LOCAL' };
    await expect(listExecutionModelAccounts(host, 'mac', options)).resolves.toEqual([win, local]);
    isSharedWith.mockResolvedValue(false);
    await expect(listExecutionModelAccounts(host, 'mac', options)).resolves.toEqual([win]);
    expect(listAccounts).toHaveBeenCalledOnce();
    // The controller's own permission to use Win cannot add Win to the executor's directory.
    vi.mocked(listDeviceModelAccounts).mockResolvedValue([]);
    await expect(listExecutionModelAccounts(host, 'mac', options)).resolves.toEqual([]);
  });

  it('requires a live local pairing before discovery and again before returning results', async () => {
    const options = { isSharedWith: vi.fn(async () => true), listAccounts: vi.fn(async () => [account]) };
    for (const devices of [[], [device('mac', { trusted: false })], [device('mac', { trustMode: 'cloud-account' })]]) {
      await expect(listExecutionModelAccounts(network(devices), 'mac', options)).rejects.toThrow('rpc_permission_denied');
    }
    expect(listDeviceModelAccounts).not.toHaveBeenCalled();
    expect(options.listAccounts).not.toHaveBeenCalled();
    const devices = [device('mac')];
    options.listAccounts.mockImplementationOnce(async () => {
      devices.pop();
      return [account];
    });
    await expect(listExecutionModelAccounts(network(devices), 'mac', options)).rejects.toThrow('rpc_permission_denied');
  });

  it('drops a removed model owner and revoked local routes while discovery is in flight', async () => {
    const devices = [device('mac'), device('win')];
    vi.mocked(listDeviceModelAccounts).mockImplementation(async (_, owner) => owner === 'win' ? [account] : []);
    const options = {
      isSharedWith: vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false),
      listAccounts: async () => {
        devices.pop();
        return [account];
      },
    };
    await expect(listExecutionModelAccounts(network(devices), 'mac', options)).resolves.toEqual([]);
  });

  it('isolates incompatible peers, deduplicates local pairings and keeps same-named accounts on different owners', async () => {
    const host = network([
      device('local'),
      device('phone'),
      device('phone'),
      device('cloud', { trustMode: 'cloud-account' }),
      device('untrusted', { trusted: false }),
      device('legacy'),
      device('windows'),
    ]);
    vi.mocked(listDeviceModelAccounts).mockImplementation(async (_network, peerId) => {
      if (peerId === 'legacy') throw new Error('unsupported protocol');
      return [account, account, { ...account, providerId: 'disabled', enabled: false }, { ...account, providerId: 'private', secretRef: 'not-shareable' }];
    });
    expect(await listSharedModelAccounts(host)).toEqual([
      { ...account, ownerPeerId: 'phone', ownerDisplayName: 'PHONE' },
      { ...account, ownerPeerId: 'windows', ownerDisplayName: 'WINDOWS' },
    ]);
    expect(vi.mocked(listDeviceModelAccounts).mock.calls.map(call => call[1])).toEqual(['phone', 'legacy', 'windows']);
  });

  it('isolates peer timeouts but propagates caller cancellation to in-flight requests', async () => {
    vi.useFakeTimers();
    vi.mocked(listDeviceModelAccounts).mockImplementation(async (_network, peerId, signal) => {
      if (peerId === 'phone') return [account];
      return new Promise<never>((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new Error('peer cancelled'));
        }, { once: true });
      });
    });
    const host = network([device('offline'), device('phone')]);
    const pending = listSharedModelAccounts(host);
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject([{ ownerPeerId: 'phone' }]);
    const abort = new AbortController();
    const cancelled = listSharedModelAccounts(host, abort.signal);
    await vi.advanceTimersByTimeAsync(0);
    abort.abort(new Error('closed picker'));
    await expect(cancelled).rejects.toThrow('closed picker');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolves the exact peer route before local bindings and keeps ownership out of the portable request', async () => {
    const host = network();
    const provider = { name: account.providerId, chat: vi.fn() };
    const model = { id: 'wire', name: 'Remote', reasoning: true, reasoningEfforts: ['xhigh', 'max'] as const, attachment: false, toolCall: true };
    vi.mocked(listDeviceModelAccounts).mockResolvedValue([{ ...account, catalogProvider: { id: 'personal', name: 'Host', env: [], models: [model] } }]);
    vi.mocked(createDeviceModelProvider).mockReturnValue(provider);
    const resolveModelBindings = vi.fn().mockRejectedValue(new Error('no local credentials'));
    const context = routeContext(resolveModelBindings, host);
    const route = await resolveExecutionModelRoute(context, { modelConfig: { ...selection, parameters: { temperature: 0.4 } } });
    expect(route).toMatchObject({ ...selection, provider, remote: true, limit: { context: 8192 }, parameters: { topP: 0.8, temperature: 0.4 } });
    expect(route.catalogModel).toEqual(model);
    expect(createDeviceModelProvider).toHaveBeenCalledWith(host, 'phone', 'personal');
    expect(resolveModelBindings).not.toHaveBeenCalled();
    const { request } = prepareModelRequest({ route, messages: [{ role: 'user', content: 'hello' }] });
    expect(request).toMatchObject({ providerId: 'personal', logicalModelId: 'foo/bar', wireModelId: 'wire', apiMode: 'responses' });
    expect(request).not.toHaveProperty('ownerPeerId');
    expect(request).not.toHaveProperty('remote');
  });

  it('preserves legacy defaults and explicitly owned local defaults without dialing a peer', async () => {
    const host = network();
    const modelProviderRegistry = new ProviderRegistry();
    const provider = { name: account.providerId, chat: vi.fn() };
    modelProviderRegistry.register({ kind: 'host', ownerId: 'local' }, provider, { models: account.models });
    const legacy = { providerId: selection.providerId, modelId: selection.modelId };
    const local = { ...legacy, ownerPeerId: 'local' };
    const resolveModelBindings = vi.fn(async () => ({ modelProviderRegistry, defaultModelConfig: local }));
    const context = routeContext(resolveModelBindings, host);
    expect(await resolveExecutionModelRoute(context, {})).toMatchObject({ ...local, provider });
    expect(resolveModelBindings).toHaveBeenCalledOnce();
    expect(await resolveExecutionModelRoute(context, { modelConfig: legacy })).not.toHaveProperty('ownerPeerId');
    expect(listDeviceModelAccounts).not.toHaveBeenCalled();
  });

  it('never falls back to a same-named local account on a missing, private or unavailable peer route', async () => {
    const host = network();
    const resolveModelBindings = vi.fn();
    const context = routeContext(resolveModelBindings, host);
    const resolve = () => resolveExecutionModelRoute(context, { modelConfig: selection });
    vi.mocked(listDeviceModelAccounts)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ ...account, models: [{ ...account.models[0], modelId: 'other' }] }])
      .mockResolvedValueOnce([{ ...account, models: [{ ...account.models[0], requestDefaults: { providerOptions: { provider: { private: true } } } }] }])
      .mockRejectedValueOnce(new Error('unpaired'));
    await expect(resolve()).rejects.toThrow('peer_model_account_unavailable');
    await expect(resolve()).rejects.toThrow('peer_model_route_unavailable');
    await expect(resolve()).rejects.toThrow('peer_model_account_unavailable');
    await expect(resolve()).rejects.toThrow('unpaired');
    await expect(resolveExecutionModelRoute({ ...context, resolvePeerModelRoute: undefined }, { modelConfig: selection })).rejects.toThrow('peer_model_route_unavailable');
    await expect(resolveExecutionModelRoute({
      ...context,
      localNodeId: 'executor',
      resolvePeerModelRoute: async () => undefined,
    }, { modelConfig: selection })).rejects.toThrow('peer_model_route_unavailable');
    expect(resolveModelBindings).not.toHaveBeenCalled();
    expect(createDeviceModelProvider).not.toHaveBeenCalled();
  });
});
