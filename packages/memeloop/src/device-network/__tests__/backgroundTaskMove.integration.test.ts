import { afterEach, describe, expect, it, vi } from 'vitest';

import { createTestStorage } from '../../__tests__/testStorage.js';
import { createBackgroundNode } from '../../agent-management/backgroundTaskHost.js';
import { type BackgroundHandoff, BackgroundTaskService, type BackgroundWork, MemoryBackgroundTaskStore } from '../../agent-management/backgroundTasks.js';
import { createAgentDeviceRpcClient } from '../agentDeviceRpcClient.js';
import { type AgentRuntimeRpcStorage, createAgentRuntimeDeviceRpcHandler } from '../agentRuntimeRpcHandler.js';
import { assertBackgroundTaskRpcRequest, BACKGROUND_TASK_RPC_METHOD, type BackgroundTaskRpcAction, type BackgroundTaskRpcRequest } from '../backgroundTaskRpc.js';
import type { DeviceRpcHandler } from '../types.js';

const conversationId = 'build-session';
const forward: BackgroundHandoff = { conversationId, fromNodeId: 'desktop', toNodeId: 'cli', transferId: 'outbound' };
const reverse: BackgroundHandoff = { conversationId, fromNodeId: 'cli', toNodeId: 'desktop', transferId: 'return' };
const services: BackgroundTaskService[] = [];

afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.shutdown()));
  vi.useRealTimers();
});

interface Hop {
  from: string;
  to: string;
  request: BackgroundTaskRpcRequest;
  response?: unknown;
  lost?: boolean;
}

/** Only the network and the cancellable workload are simulated. No port substitutes for a task operation. */
async function cluster() {
  const handlers = new Map<string, DeviceRpcHandler>();
  const conversations = new Map<string, ReturnType<typeof createTestStorage>>();
  const hops: Hop[] = [];
  const starts: string[] = [];
  const stops: string[] = [];
  const activations: string[] = [];
  const unavailable = new Map<string, 'offline' | 'legacy' | 'denied'>();
  let drop: BackgroundTaskRpcAction | undefined;
  let disconnect: BackgroundTaskRpcAction | undefined;

  // Feed the same metadata events normally delivered by conversation sync into independent stores.
  async function syncOwner(nodeId: string, eventId: string) {
    const origin = conversations.get(nodeId)!;
    const event = await origin.appendLocalEvent({
      kind: 'metadataPatch',
      conversationId,
      originNodeId: nodeId,
      eventId,
      timestamp: 100,
      patch: { executionPeerId: nodeId, definitionId: 'assistant', isUserInitiated: true },
    });
    for (const storage of conversations.values()) {
      if (storage !== origin) await storage.insertEventsIfAbsent([structuredClone(event)]);
    }
  }

  function peer(from: string, peerId: string) {
    return createAgentDeviceRpcClient({
      peerId,
      async sendRpc(to, method, parameters, options) {
        const handler = handlers.get(to);
        if (!handler || from === to || method !== BACKGROUND_TASK_RPC_METHOD) throw new Error('unexpected_rpc_route');
        assertBackgroundTaskRpcRequest(parameters);
        const hop: Hop = { from, to, request: structuredClone(parameters) };
        hops.push(hop);
        if (unavailable.get(to) === 'offline' || disconnect === parameters.action) {
          disconnect = undefined;
          throw new Error('device_offline');
        }
        if (unavailable.get(to) === 'legacy' && parameters.action === 'preflight') throw new Error('invalid_background_task_rpc');
        const result = await handler({ remotePeerId: from, method, parameters: structuredClone(parameters), signal: options?.signal });
        hop.response = structuredClone(result);
        // Fail only AFTER the receiver has durably acted and emitted its receipt.
        if (drop === parameters.action) {
          drop = undefined;
          hop.lost = true;
          throw new Error('reply_lost');
        }
        return structuredClone(result);
      },
    }).backgroundTasks;
  }

  function device(nodeId: string, store = new MemoryBackgroundTaskStore()) {
    const storage = conversations.get(nodeId) ?? createTestStorage();
    conversations.set(nodeId, storage);
    const work: BackgroundWork = ({ signal, taskId }) =>
      new Promise(resolve => {
        starts.push(`${nodeId}:${taskId}`);
        const stop = () => {
          stops.push(`${nodeId}:${taskId}`);
          resolve({ ok: false, summary: 'Stopped by the local host' });
        };
        if (signal.aborted) stop();
        else signal.addEventListener('abort', stop, { once: true });
      });
    const service = new BackgroundTaskService({
      nodeId,
      store,
      restart: async () => work,
      async activate(_ids, transferId) {
        activations.push(`${nodeId}:${transferId}`);
        await syncOwner(nodeId, `owner:${transferId}`);
      },
    });
    services.push(service);
    const node = createBackgroundNode({
      nodeId,
      service,
      peer: id => peer(nodeId, id),
      owner: async id => (await storage.getConversationMeta(id))?.executionPeerId ?? null,
    });
    const handler = createAgentRuntimeDeviceRpcHandler({
      localNodeId: nodeId,
      storage: storage as AgentRuntimeRpcStorage,
      runtime: { createAgent: vi.fn(), sendMessage: vi.fn(), continueConversation: vi.fn(), getRunStatus: vi.fn(), cancelRun: vi.fn() },
      scheduledTaskHandler: vi.fn(),
      backgroundTasks: node.host,
      authorize: request =>
        unavailable.get(nodeId) !== 'denied' && handlers.has(request.remotePeerId) && request.conversationId === conversationId &&
        (request.definitionId === undefined || request.definitionId === 'assistant'),
    });
    handlers.set(nodeId, handler);
    const start = (label: string) =>
      service.start({
        conversationId,
        kind: 'terminal',
        label,
        restart: { command: 'test-job', args: ['private-argument'] },
      }, work);
    return { move: node.move, start, service, store, peer: (id: string) => peer(nodeId, id) };
  }

  const desktop = device('desktop');
  const cli = device('cli');
  const phone = device('phone');
  await syncOwner('desktop', 'initial-owner');
  return {
    desktop,
    cli,
    phone,
    starts,
    stops,
    activations,
    hops,
    unavailable,
    async restartDesktop() {
      await desktop.service.shutdown();
      const restored = device('desktop', desktop.store);
      await restored.service.restore();
      return restored;
    },
    disconnectBefore(action: BackgroundTaskRpcAction) {
      disconnect = action;
    },
    dropReply(action: BackgroundTaskRpcAction) {
      drop = action;
    },
    routes: () => hops.map(hop => `${hop.from}->${hop.to}:${hop.request.action}`),
  };
}

describe('background task handoff over authenticated Agent device RPC', () => {
  it.each(['offline', 'legacy', 'denied', 'lost-reply'] as const)('leaves the original work untouched on %s preflight and permits a later round trip', async failure => {
    vi.useFakeTimers();
    const network = await cluster();
    const { desktop, cli, phone, starts, stops, activations, unavailable } = network;
    const { taskId } = await desktop.start('Keep running');
    const before = await desktop.store.load(conversationId);
    if (failure === 'lost-reply') network.dropReply('preflight');
    else unavailable.set('cli', failure);
    await expect(phone.move(forward)).rejects.toThrow();
    unavailable.clear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(network.routes()).toEqual(['phone->desktop:move', 'desktop->cli:preflight']);
    expect(await desktop.store.load(conversationId)).toEqual(before);
    expect(await cli.store.listConversationIds()).toEqual([]);
    expect(starts).toEqual([`desktop:${taskId}`]);
    expect(stops).toEqual([]);
    expect(activations).toEqual([]);
    expect(await phone.peer('desktop').list({ conversationId, ownerNodeId: 'desktop' }))
      .toMatchObject({ items: [{ taskId, state: 'active' }] });

    await phone.move(forward);
    await phone.move(reverse);
    expect(starts).toEqual([`desktop:${taskId}`, `cli:${taskId}`, `desktop:${taskId}`]);
    expect(stops).toEqual([`desktop:${taskId}`, `cli:${taskId}`]);
    expect(activations).toEqual(['cli:outbound', 'desktop:return']);
  });

  it('will not freeze the current host when the previously released node is offline during a return', async () => {
    const { desktop, cli, phone, unavailable, starts, stops } = await cluster();
    const { taskId } = await desktop.start('Keep running');
    await phone.move(forward);
    const before = await cli.store.load(conversationId);
    unavailable.set('desktop', 'offline');
    await expect(phone.move(reverse)).rejects.toThrow();
    expect(await cli.store.load(conversationId)).toEqual(before);
    expect(stops).toEqual([`desktop:${taskId}`]);
    unavailable.delete('desktop');
    await phone.move(reverse);
    expect(starts).toEqual([`desktop:${taskId}`, `cli:${taskId}`, `desktop:${taskId}`]);
  });

  it('rejects a busy destination without changing either ledger or interrupting either task', async () => {
    const { desktop, cli, phone, stops } = await cluster();
    await desktop.start('Source work');
    await cli.start('Conflicting work');
    const before = await Promise.all([desktop.store.load(conversationId), cli.store.load(conversationId)]);
    await expect(phone.move(forward)).rejects.toThrow();
    expect(await Promise.all([desktop.store.load(conversationId), cli.store.load(conversationId)])).toEqual(before);
    expect(stops).toEqual([]);
  });

  it.each(['prepare', 'accept', 'release', 'commit'] as const)('retries %s automatically after freezing, then acknowledges and stops retrying', async action => {
    vi.useFakeTimers();
    const network = await cluster();
    const { desktop, cli, phone, activations, stops, starts } = network;
    const { taskId } = await desktop.start('Resume once');
    if (action === 'prepare') {
      desktop.service.bindHost({ freeze: vi.fn(async () => undefined).mockRejectedValueOnce(new Error('freeze_interrupted')) });
    } else if (action === 'release') {
      vi.spyOn(desktop.service, 'release').mockRejectedValueOnce(new Error('release_interrupted'));
    } else {
      network.disconnectBefore(action);
    }
    await expect(phone.move(forward)).rejects.toThrow();
    const frozen = await desktop.service.transferState(conversationId);
    expect(frozen?.phase).toBe(action === 'prepare' ? 'freezing' : action === 'commit' ? 'released' : 'prepared');
    expect(frozen?.acknowledged).not.toBe(true);
    expect(activations).toEqual([]);
    const attempts = network.hops.length;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(network.routes().slice(attempts)).toEqual(action === 'commit' ? ['desktop->cli:commit'] : ['desktop->cli:accept', 'desktop->cli:commit']);
    expect(await desktop.service.transferState(conversationId)).toEqual({ ...forward, phase: 'released', acknowledged: true });
    expect(await cli.service.transferState(conversationId)).toEqual({ ...forward, phase: 'committed' });
    expect(starts).toEqual([`desktop:${taskId}`, `cli:${taskId}`]);
    expect(stops).toEqual([`desktop:${taskId}`]);
    const completed = network.hops.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(network.hops).toHaveLength(completed);
  });

  it('rebinds the source after restart and retries only the outstanding commit', async () => {
    vi.useFakeTimers();
    const network = await cluster();
    await network.desktop.start('Live');
    network.disconnectBefore('commit');
    await expect(network.phone.move(forward)).rejects.toThrow();
    const attempts = network.hops.length;
    const restored = await network.restartDesktop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(network.routes().slice(attempts)).toEqual(['desktop->cli:commit']);
    expect(await restored.service.transferState(conversationId)).toEqual({ ...forward, phase: 'released', acknowledged: true });
    expect(network.activations).toEqual(['cli:outbound']);
  });

  it('uses the durable transfer ID when the viewer retries a lost commit receipt with a fresh UI ID', async () => {
    vi.useFakeTimers();
    const network = await cluster();
    await network.desktop.start('Build');
    network.dropReply('commit');
    await expect(network.phone.move(forward)).rejects.toThrow();
    const attempts = network.hops.length;
    await network.phone.move({ ...forward, transferId: 'second-click' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(network.routes().slice(attempts)).toEqual(['phone->desktop:move', 'desktop->cli:commit']);
    expect(network.hops.at(-1)?.request).toMatchObject({ ...forward, action: 'commit' });
    expect(await network.desktop.service.transferState(conversationId)).toEqual({ ...forward, phase: 'released', acknowledged: true });
    expect(network.activations).toEqual(['cli:outbound']);
  });

  it.each(['phone', 'desktop', 'cli'] as const)('moves live work when initiated by %s and returns it to the original node', async initiator => {
    const network = await cluster();
    const { desktop, cli, phone, hops, starts, stops, activations } = network;
    const { taskId } = await desktop.start('Build');
    await network[initiator].move(forward);

    expect(network.routes()).toEqual([
      ...(initiator === 'desktop' ? [] : [`${initiator}->desktop:move`]),
      'desktop->cli:preflight',
      'desktop->cli:accept',
      'desktop->cli:commit',
    ]);
    const viewerTraffic = hops.filter(hop => hop.from === 'phone' || hop.to === 'phone');
    expect(JSON.stringify(viewerTraffic)).not.toContain('private-argument');
    expect(JSON.stringify(hops.find(hop => hop.request.action === 'accept')?.request)).toContain('private-argument');
    expect(await desktop.service.transferState(conversationId)).toEqual({ ...forward, phase: 'released', acknowledged: true });
    expect(await cli.service.transferState(conversationId)).toEqual({ ...forward, phase: 'committed' });
    await expect(desktop.service.assertOwner(conversationId)).rejects.toThrow('background_handoff_in_progress');
    await expect(phone.peer('desktop').list({ conversationId, ownerNodeId: 'desktop' })).rejects.toThrow('rpc_resource_not_found');
    const page = await phone.peer('cli').list({ conversationId, ownerNodeId: 'cli' });
    expect(page.items).toMatchObject([{ taskId, state: 'active', ownerNodeId: 'cli' }]);
    expect(JSON.stringify(page)).not.toContain('private-argument');

    await phone.move(reverse);
    expect(await desktop.service.transferState(conversationId)).toEqual({ ...reverse, phase: 'committed' });
    expect(await cli.service.transferState(conversationId)).toEqual({ ...reverse, phase: 'released', acknowledged: true });
    expect(await cli.peer('desktop').get({ conversationId, ownerNodeId: 'desktop', taskId }))
      .toMatchObject({ task: { taskId, state: 'active', ownerNodeId: 'desktop' } });
    expect(await phone.store.listConversationIds()).toEqual([]);
    expect(starts).toEqual([`desktop:${taskId}`, `cli:${taskId}`, `desktop:${taskId}`]);
    expect(stops).toEqual([`desktop:${taskId}`, `cli:${taskId}`]);
    expect(activations).toEqual(['cli:outbound', 'desktop:return']);
  });

  it.each(['accept', 'commit', 'move'] as const)('retries the same transfer after losing the %s reply without activating twice', async action => {
    const network = await cluster();
    const { desktop, cli, phone, starts, stops, activations, hops } = network;
    const { taskId } = await desktop.start('Watch');
    network.dropReply(action);
    await expect(phone.move(forward)).rejects.toThrow();
    expect(hops.filter(hop => hop.lost).map(hop => hop.request.action)).toEqual([action]);
    expect((await desktop.service.transferState(conversationId))?.phase).toBe(action === 'accept' ? 'prepared' : 'released');
    expect((await cli.service.transferState(conversationId))?.phase).toBe(action === 'accept' ? 'accepted' : 'committed');
    expect(activations).toHaveLength(action === 'accept' ? 0 : 1);

    await phone.move(forward);
    expect(await desktop.service.transferState(conversationId)).toEqual({ ...forward, phase: 'released', acknowledged: true });
    expect(await cli.service.transferState(conversationId)).toEqual({ ...forward, phase: 'committed' });
    expect(hops.every(({ request }) => 'transferId' in request && request.transferId === forward.transferId)).toBe(true);
    expect(new Set(hops.map(hop => hop.request.requestId)).size).toBe(hops.length);
    expect((await cli.service.list(conversationId)).items).toMatchObject([{ taskId, ownerNodeId: 'cli', state: 'active' }]);
    expect(starts).toEqual([`desktop:${taskId}`, `cli:${taskId}`]);
    expect(stops).toEqual([`desktop:${taskId}`]);
    expect(activations).toEqual(['cli:outbound']);
  });

  it('pages remote tasks and deduplicates a lost cancellation across peers and a return move', async () => {
    const network = await cluster();
    const { desktop, cli, phone, starts, stops, hops } = network;
    const other = await desktop.start('Unrelated build');
    const { taskId } = await desktop.start('Stop me');
    await phone.move(forward);
    const scope = { conversationId, ownerNodeId: 'cli' };
    const remote = phone.peer('cli');
    const first = await remote.list({ ...scope, limit: 1 });
    expect(first.items).toMatchObject([{ taskId, ownerNodeId: 'cli', state: 'active' }]);
    expect(first.nextCursor).toBeTruthy();
    const last = await remote.list({ ...scope, limit: 1, cursor: first.nextCursor });
    expect(last.items).toMatchObject([{ taskId: other.taskId, state: 'active' }]);
    expect(last.nextCursor).toBeUndefined();
    const cancel = { ...scope, taskId, expectedRevision: first.items[0].revision, operationId: 'stop-once' };

    network.dropReply('cancel');
    await expect(remote.cancel(cancel)).rejects.toThrow('reply_lost');
    const lost = hops.find(hop => hop.lost);
    expect(lost?.response).toMatchObject({ operationId: 'stop-once', task: { taskId, state: 'cancelled' } });
    const saved = await cli.store.load(conversationId);
    const retry = await remote.cancel(cancel);
    expect(lost?.response).toMatchObject(retry);
    expect(await desktop.peer('cli').cancel(cancel)).toEqual(retry);
    await expect(remote.cancel({ ...cancel, operationId: 'other-attempt' })).rejects.toThrow('background_task_revision_conflict');
    expect(await cli.store.load(conversationId)).toEqual(saved);
    expect(stops.filter(id => id === `cli:${taskId}`)).toHaveLength(1);

    await cli.move(reverse);
    const returned = { ...cancel, ownerNodeId: 'desktop' };
    const beforeRetry = await desktop.store.load(conversationId);
    expect(await phone.peer('desktop').cancel(returned)).toMatchObject({ task: { taskId, state: 'cancelled', ownerNodeId: 'desktop' } });
    expect(await desktop.store.load(conversationId)).toEqual(beforeRetry);
    expect(starts.filter(id => id.endsWith(`:${taskId}`))).toEqual([`desktop:${taskId}`, `cli:${taskId}`]);
    expect(await phone.peer('desktop').get({ conversationId, ownerNodeId: 'desktop', taskId: other.taskId }))
      .toMatchObject({ task: { state: 'active', ownerNodeId: 'desktop' } });
  });

  it('accepts a genuinely new move to the same destination after returning', async () => {
    const { desktop, cli, phone, activations } = await cluster();
    const { taskId } = await desktop.start('Build');
    await phone.move(forward);
    await phone.move(reverse);
    const next = { ...forward, transferId: 'second-outbound' };
    await phone.move(next);
    expect(await cli.service.transferState(conversationId)).toMatchObject({ ...next, phase: 'committed' });
    expect(await cli.service.list(conversationId)).toMatchObject({ items: [{ taskId, state: 'active' }] });
    expect(activations).toEqual(['cli:outbound', 'desktop:return', 'cli:second-outbound']);
  });

  it('does not let a delayed retry of an earlier move undo a newer return move', async () => {
    const network = await cluster();
    const { desktop, cli, phone, activations, starts, stops } = network;
    const { taskId } = await desktop.start('Watch');
    network.dropReply('move');
    await expect(phone.move(forward)).rejects.toThrow('reply_lost');
    expect(await cli.service.transferState(conversationId)).toEqual({ ...forward, phase: 'committed' });
    await cli.move(reverse);
    expect(await desktop.service.transferState(conversationId)).toEqual({ ...reverse, phase: 'committed' });

    // The phone missed the first receipt, not the request. Returning the original
    // receipt or rejecting the stale transfer are both safe; moving again is not.
    await Promise.allSettled([phone.move(forward)]);
    expect(await desktop.service.transferState(conversationId)).toEqual({ ...reverse, phase: 'committed' });
    expect(await cli.service.transferState(conversationId)).toEqual({ ...reverse, phase: 'released', acknowledged: true });
    expect(activations).toEqual(['cli:outbound', 'desktop:return']);
    expect(starts).toEqual([`desktop:${taskId}`, `cli:${taskId}`, `desktop:${taskId}`]);
    expect(stops).toEqual([`desktop:${taskId}`, `cli:${taskId}`]);
  });
});
