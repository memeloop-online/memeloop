import { describe, expect, it, vi } from 'vitest';
import { createTestStorage } from '../../__tests__/testStorage.js';
import { createBackgroundNode } from '../../agent-management/backgroundTaskHost.js';
import { BackgroundTaskService, type BackgroundTaskView, MemoryBackgroundTaskStore } from '../../agent-management/backgroundTasks.js';
import {
  AGENT_DEVICE_RPC_METHODS,
  assertAgentDeviceRpcRequest,
  BACKGROUND_TASK_RPC_LIMITS,
  type BackgroundTaskRpcHost,
  type BackgroundTaskRpcTransfer,
  parseAgentDeviceRpcGrantResources,
} from '../../device-network-portable.js';
import { type AgentDeviceRpcSend, createAgentDeviceRpcClient } from '../agentDeviceRpcClient.js';
import { type AgentRuntimeDeviceRpcHandlerOptions, type AgentRuntimeRpcStorage, createAgentRuntimeDeviceRpcHandler } from '../agentRuntimeRpcHandler.js';
import type { DeviceConnectionGrant } from '../types.js';

const method = AGENT_DEVICE_RPC_METHODS.backgroundTask;
const scope = { ownerNodeId: 'old', conversationId: 'chat' };
const key = { ...scope, taskId: 'task-1' };
const cancel = { ...key, expectedRevision: 7, operationId: 'stop-1' };
const transfer: BackgroundTaskRpcTransfer = { conversationId: 'chat', transferId: 'move-1', fromNodeId: 'old', toNodeId: 'new' };
const view: BackgroundTaskView = { ...key, kind: 'terminal', state: 'active', revision: 7, updatedAt: 100, label: 'Build' };
const manifest = { payload: { ledgers: [{ conversationId: 'chat', tasks: [view] }] } };

function fixture(localNodeId = 'old', overrides: Partial<AgentRuntimeDeviceRpcHandlerOptions> = {}) {
  const storage = createTestStorage();
  storage.state.conversations.set('chat', {
    conversationId: 'chat',
    definitionId: 'assistant',
    executionPeerId: 'old',
    originNodeId: 'creator',
    isUserInitiated: true,
    title: 'Chat',
    lastMessagePreview: '',
    lastMessageTimestamp: 1,
    messageCount: 0,
    originClock: 1,
  });
  const host = {
    list: vi.fn(async () => ({ items: [view], nextCursor: view.taskId })),
    get: vi.fn<NonNullable<BackgroundTaskRpcHost['get']>>(async () => ({ task: view })),
    cancel: vi.fn(async () => ({ task: { ...view, revision: 8, state: 'stopping' as const } })),
    authorizeTransfer: vi.fn(async () => true),
    move: vi.fn(async () => {}),
    preflight: vi.fn(async () => {}),
    accept: vi.fn(async () => {}),
    commit: vi.fn(async () => {}),
  } satisfies BackgroundTaskRpcHost;
  const authorize = vi.fn(async () => true);
  const handler = createAgentRuntimeDeviceRpcHandler({
    storage: storage as AgentRuntimeRpcStorage,
    runtime: { createAgent: vi.fn(), sendMessage: vi.fn(), continueConversation: vi.fn(), getRunStatus: vi.fn(), cancelRun: vi.fn() },
    scheduledTaskHandler: vi.fn(),
    localNodeId,
    backgroundTasks: host,
    authorize,
    ...overrides,
  });
  function client(remotePeerId = 'phone', presentedGrant?: DeviceConnectionGrant) {
    const sendRpc = vi.fn<AgentDeviceRpcSend>((_peer, method, parameters, options) => handler({ remotePeerId, method, parameters, ...options }));
    const { backgroundTasks } = createAgentDeviceRpcClient({ peerId: localNodeId, sendRpc, presentedGrant });
    return { ...backgroundTasks, sendRpc };
  }
  return { client, handler, authorize, host, storage };
}

describe('background task RPC', () => {
  it('routes reads and versioned cancellation through one method with distinct permissions and authenticated origin', async () => {
    const f = fixture();
    const client = f.client();
    const signal = new AbortController().signal;
    expect(await client.list(scope)).toEqual({ items: [view], nextCursor: view.taskId });
    expect(await client.get(key)).toEqual({ task: view });
    expect(f.authorize).toHaveBeenLastCalledWith(expect.objectContaining({ permission: 'agent.read', conversationId: 'chat', definitionId: 'assistant' }));
    expect(await client.cancel(cancel, { signal })).toEqual({ task: { ...view, revision: 8, state: 'stopping' } });
    expect(f.host.cancel).toHaveBeenCalledWith(cancel, { action: 'cancel', localNodeId: 'old', remotePeerId: 'phone', signal });
    expect(f.authorize).toHaveBeenLastCalledWith(expect.objectContaining({ permission: 'agent.cancel', conversationId: 'chat', definitionId: 'assistant' }));
    expect(client.sendRpc.mock.calls.every(([peer, name]) => peer === 'old' && name === 'memeloop.backgroundTask')).toBe(true);
  });

  it('projects only summaries, including from an expanded local detail row', async () => {
    const f = fixture();
    const client = f.client();
    const privateRow = {
      ...view,
      childConversationId: undefined,
      restart: { command: 'private', args: ['private'] },
      result: { summary: 'private' },
      resourceId: 'private',
      resume: 'private',
      event: { prompt: 'private' },
    };
    f.host.list.mockResolvedValue({ items: [privateRow, { ...view, kind: 'join', taskId: 'join', label: 'private' }], nextCursor: 'join' });
    f.host.get.mockResolvedValueOnce({ task: privateRow }).mockResolvedValueOnce({ task: null });
    expect(await client.list({ ...scope, cursor: 'previous', limit: 2 })).toEqual({
      items: [view, { ...view, kind: 'join', taskId: 'join', label: 'join' }],
      nextCursor: 'join',
    });
    expect(await client.get(key)).toEqual({ task: view });
    expect(await client.get(key)).toEqual({ task: null });
    for (const result of client.sendRpc.mock.results) expect(JSON.stringify(await result.value)).not.toContain('private');
  });

  it('requires an existing, active, correctly routed conversation and a configured port', async () => {
    const f = fixture();
    const meta = f.storage.state.conversations.get('chat')!;
    for (
      const patch of [
        { executionPeerId: 'third' },
        { conversationId: 'wrong' },
        { definitionId: '' },
        { lifecycle: { state: 'deleted' as const, changedAt: 1 } },
      ]
    ) {
      f.storage.state.conversations.set('chat', { ...meta, ...patch } as typeof meta);
      await expect(f.client().list(scope)).rejects.toThrow('rpc_resource_not_found');
      await expect(f.client('new').move(transfer)).rejects.toThrow('rpc_resource_not_found');
    }
    f.storage.state.conversations.clear();
    await expect(f.client().get(key)).rejects.toThrow('rpc_resource_not_found');
    expect(f.host.get).not.toHaveBeenCalled();
    expect(f.host.move).not.toHaveBeenCalled();
    await expect(fixture('old', { backgroundTasks: undefined }).client().list(scope)).rejects.toThrow('host_unavailable');
    await expect(fixture('old', { localNodeId: undefined }).client().list(scope)).rejects.toThrow('permission_denied');
  });

  it('applies method, caller, target, conversation and durable definition grants, plus host policy', async () => {
    const f = fixture('old', { authorize: undefined });
    const grant: DeviceConnectionGrant = {
      issuer: 'memeloop-cloud',
      accountId: 'a',
      subjectPeerId: 'phone',
      allowedPeerIds: ['old'],
      protocols: ['/memeloop/rpc/2.0.0'],
      signature: 'verified-by-transport',
      issuedAt: 1,
      expiresAt: 600001,
      rpcMethodScope: { mode: 'ids', ids: [method] },
      conversationScope: { mode: 'ids', ids: ['chat'] },
      definitionScope: { mode: 'ids', ids: ['assistant'] },
    };
    await expect(f.client().get(key)).rejects.toThrow('permission_denied');
    const none = { mode: 'none' } as const;
    for (
      const patch of [
        { subjectPeerId: 'someone' },
        { allowedPeerIds: ['someone'] },
        { conversationScope: none },
        { definitionScope: none },
        { rpcMethodScope: none },
      ]
    ) await expect(f.client('phone', { ...grant, ...patch }).get(key)).rejects.toThrow('permission_denied');
    expect(f.host.get).not.toHaveBeenCalled();
    await expect(f.client('phone', grant).get(key)).resolves.toEqual({ task: view });
    const readOnly = fixture('old', { authorize: request => request.permission === 'agent.read' });
    await expect(readOnly.client('phone', grant).cancel(cancel)).rejects.toThrow('permission_denied');
    expect(readOnly.host.cancel).not.toHaveBeenCalled();
  });

  it('only pushes a manifest during accept, after a payload-free authorized target probe', async () => {
    const newNode = fixture('new');
    const target = newNode.client('old');
    await target.preflight(transfer);
    expect(newNode.host.preflight).toHaveBeenCalledWith(transfer, expect.objectContaining({ remotePeerId: 'old', localNodeId: 'new' }));
    expect(newNode.host.authorizeTransfer).toHaveBeenCalledWith(transfer, expect.objectContaining({ action: 'preflight' }));
    expect(newNode.host.accept).not.toHaveBeenCalled();
    expect(newNode.host.commit).not.toHaveBeenCalled();
    expect(target.sendRpc.mock.calls[0][2]).toEqual({ ...transfer, requestId: expect.any(String), action: 'preflight' });
    await target.accept({ ...transfer, ...manifest });
    expect(newNode.host.commit).not.toHaveBeenCalled();
    await target.commit(transfer);
    expect(newNode.host.accept).toHaveBeenCalledWith({ ...transfer, ...manifest }, expect.objectContaining({ remotePeerId: 'old', localNodeId: 'new' }));
    expect(newNode.host.commit).toHaveBeenCalledWith(transfer, expect.objectContaining({ remotePeerId: 'old', action: 'commit' }));
    expect(newNode.authorize).toHaveBeenLastCalledWith(expect.objectContaining({ permission: 'agent.execute', definitionId: 'assistant' }));
    expect(newNode.host.authorizeTransfer).toHaveBeenCalledWith(transfer, expect.objectContaining({ action: 'accept' }));
    expect(parseAgentDeviceRpcGrantResources(method, { ...transfer, requestId: 'r', action: 'commit' }))
      .toEqual({ conversationId: 'chat', executionNodeId: 'new' });
  });

  it.each(['preflight', 'accept', 'commit'] as const)('does not announce readiness without a %s port', async missing => {
    const host = fixture('new').host;
    const target = fixture('new', { backgroundTasks: { ...host, [missing]: undefined } });
    await expect(target.client('old').preflight(transfer)).rejects.toThrow('background_task_host_unavailable');
    expect(host.preflight).not.toHaveBeenCalled();
  });

  it('never reports a forged preflight acknowledgment as success', async () => {
    const echo = createAgentDeviceRpcClient({ peerId: 'new', sendRpc: async (_peer, _method, input) => input });
    await expect(echo.backgroundTasks.preflight(transfer)).rejects.toThrow('invalid_background_task_rpc');
    for (
      const patch of [
        { action: 'commit' },
        { requestId: 'other' },
        { transferId: 'other' },
        { fromNodeId: 'third' },
        { toNodeId: 'third' },
        { conversationId: 'another' },
        { payload: { released: true } },
        { acknowledged: false },
      ]
    ) {
      const client = createAgentDeviceRpcClient({
        peerId: 'new',
        sendRpc: async (_peer, _method, input) => ({ ...input as object, acknowledged: true, ...patch }),
      });
      await expect(client.backgroundTasks.preflight(transfer)).rejects.toThrow('invalid_background_task_rpc');
    }
  });

  it.each(['phone', 'old'])('lets %s request a source-coordinated move without seeing the manifest or relaying the release', async origin => {
    const store = new MemoryBackgroundTaskStore();
    await store.commit([{
      conversationId: 'chat',
      version: 1,
      tasks: [{ ...view, state: 'finished', result: { ok: true, summary: 'private' } }],
    }]);
    const oldService = new BackgroundTaskService({ nodeId: 'old', store });
    const activate = vi.fn(async () => {
      expect((await oldService.transferState('chat'))?.phase).toBe('released');
    });
    const newService = new BackgroundTaskService({ nodeId: 'new', store: new MemoryBackgroundTaskStore(), activate });
    const owner = async () => 'old';
    const destination = createBackgroundNode({ nodeId: 'new', service: newService, owner, peer: vi.fn() });
    const target = fixture('new', { backgroundTasks: destination.host });
    const fromSource = target.client('old');
    const coordinator = createBackgroundNode({
      nodeId: 'old',
      service: oldService,
      owner,
      peer: nodeId => {
        expect(nodeId).toBe('new');
        return fromSource;
      },
    });
    const authorizeTransfer = vi.fn<NonNullable<BackgroundTaskRpcHost['authorizeTransfer']>>(
      (input, ctx) => ctx.action === 'move' && ctx.remotePeerId === origin && input.toNodeId === 'new' && coordinator.host.authorizeTransfer!(input, ctx),
    );
    const move = vi.fn(coordinator.move);
    const source = fixture('old', { backgroundTasks: { ...coordinator.host, authorizeTransfer, move } });
    const client = source.client(origin);
    await expect(client.move(transfer)).resolves.toBeUndefined();
    expect(authorizeTransfer).toHaveBeenCalledWith(transfer, expect.objectContaining({ action: 'move', localNodeId: 'old', remotePeerId: origin }));
    expect(source.authorize).toHaveBeenLastCalledWith(expect.objectContaining({ permission: 'agent.execute', conversationId: 'chat', definitionId: 'assistant' }));
    expect(move).toHaveBeenCalledWith(transfer, expect.objectContaining({ remotePeerId: origin }));
    expect(fromSource.sendRpc.mock.calls.map(([, , input]) => (input as { action: string }).action)).toEqual(['preflight', 'accept', 'commit']);
    expect(activate).toHaveBeenCalledOnce();
    expect((await newService.transferState('chat'))?.phase).toBe('committed');
    expect(await newService.get('chat', key.taskId)).toMatchObject({ ownerNodeId: 'new', result: { summary: 'private' } });
    expect(await client.sendRpc.mock.results[0].value).toEqual({ ...transfer, action: 'move', requestId: expect.any(String), acknowledged: true });
    await expect(client.move({ ...transfer, toNodeId: 'other' })).rejects.toThrow('permission_denied');
    await expect(source.client('unrelated').move(transfer)).rejects.toThrow('permission_denied');
    expect(move).toHaveBeenCalledOnce();
  });

  it('rejects misrouted move, injected payloads, missing approval and read-only callers', async () => {
    const move = vi.fn(async () => {});
    const data = { ...transfer, action: 'move', requestId: 'r' };
    const target = fixture('new');
    await expect(target.client().move(transfer)).rejects.toThrow('request.peerId');
    await expect(target.handler({ method, remotePeerId: 'phone', parameters: data })).rejects.toThrow('permission_denied');
    const source = fixture('old', { backgroundTasks: { move } });
    await expect(source.client().move(transfer)).rejects.toThrow('permission_denied');
    await expect(source.handler({ method, remotePeerId: 'phone', parameters: { ...data, ...manifest } })).rejects.toThrow('invalid_background_task_rpc');
    const readOnly = fixture('old', { authorize: ({ permission }) => permission === 'agent.read', backgroundTasks: { move, authorizeTransfer: () => true } });
    await expect(readOnly.client().move(transfer)).rejects.toThrow('permission_denied');
    expect(move).not.toHaveBeenCalled();
  });

  it.each(['preflight', 'accept', 'commit'] as const)('denies third-party, reversed and unapproved %s', async action => {
    const local = 'new';
    const origin = 'old';
    const f = fixture(local);
    const parameters = { ...transfer, action, requestId: 'r', ...action === 'accept' ? manifest : {} };
    await expect(f.handler({ method, remotePeerId: 'phone', parameters })).rejects.toThrow('permission_denied');
    await expect(f.handler({ method, remotePeerId: local, parameters })).rejects.toThrow('permission_denied');
    await expect(fixture(origin).handler({ method, remotePeerId: local, parameters })).rejects.toThrow('permission_denied');
    expect(f.host.authorizeTransfer).not.toHaveBeenCalled();
    f.host.authorizeTransfer.mockResolvedValueOnce(false);
    await expect(f.handler({ method, remotePeerId: origin, parameters })).rejects.toThrow('permission_denied');
    const noPolicy = fixture(local, { backgroundTasks: { ...f.host, authorizeTransfer: undefined } });
    await expect(noPolicy.handler({ method, remotePeerId: origin, parameters })).rejects.toThrow('permission_denied');
    expect(f.host[action]).not.toHaveBeenCalled();
  });

  it('refuses to dial a mismatched node or accept a self-asserted origin, credential, action or release proof', async () => {
    const client = fixture().client();
    await expect(client.accept({ ...transfer, ...manifest })).rejects.toThrow('request.peerId');
    await expect(client.cancel({ ...cancel, ownerNodeId: 'wrong' })).rejects.toThrow('request.peerId');
    expect(client.sendRpc).not.toHaveBeenCalled();
    const commit = { ...transfer, action: 'commit' };
    const invalidRequests = [
      { ...commit, released: true },
      { ...commit, release: { ok: true } },
      { ...commit, remotePeerId: 'old' },
      { ...commit, fromNodeId: 'new' },
      { ...commit, transferId: ' ' },
      { ...commit, action: 'run' },
      { ...commit, payload: manifest.payload },
      { ...commit, action: 'preflight', payload: manifest.payload },
      { ...commit, action: 'accept', payload: null },
      { ...scope, action: 'list', limit: 101 },
      { ...scope, action: 'list', cursor: '\n' },
      { ...key, action: 'get', originNodeId: 'phone' },
      { ...key, action: 'get', args: [] },
      { ...key, action: 'cancel' },
      { ...cancel, action: 'cancel', expectedRevision: -1 },
      { ...cancel, action: 'cancel', operationId: '' },
    ];
    for (const data of invalidRequests) {
      expect(() => {
        assertAgentDeviceRpcRequest(method, { ...data, requestId: 'r' });
      }).toThrow();
    }
  });

  it('bounds strict JSON before dispatch and never invokes accessors or JSON hooks', async () => {
    const f = fixture('new');
    const hook = vi.fn(() => 'private');
    const bad = Object.defineProperty({}, 'path', { get: hook, enumerable: true });
    const accept = (payload: unknown) => f.client('old').accept({ ...transfer, payload });
    const invalidPayloads = [
      { toJSON: hook },
      bad,
      { constructor: 'x' },
      JSON.parse('{"__proto__":true}'),
      Array.from({ length: 40 }).reduce<unknown>(nested => [nested], 'a'),
      ['界'.repeat(90_000)],
      Array(9).fill('a'.repeat(BACKGROUND_TASK_RPC_LIMITS.transferBytes / 8)),
    ];
    for (const value of invalidPayloads) await expect(accept(value)).rejects.toThrow();
    expect(hook).not.toHaveBeenCalled();
    expect(f.host.accept).not.toHaveBeenCalled();
    expect(f.authorize).not.toHaveBeenCalled();
  });

  it('rejects mismatched, malformed or private task data in either direction', async () => {
    const f = fixture();
    for (const task of [{ ...view, taskId: 'other' }, { ...view, ownerNodeId: 'new' }, { ...view, conversationId: 'other' }]) {
      f.host.get.mockResolvedValueOnce({ task });
      await expect(f.client().get(key)).rejects.toThrow('invalid_background_task_rpc');
    }
    const invalidResponses = [
      { task: { ...view, resume: 'secret' } },
      { task: { ...view, exitCode: 1.2 } },
      { task: { ...view, kind: 'command' } },
      { task: { ...view, state: 'paused' } },
      { task: { ...view, label: 'x'.repeat(257) } },
      { task: { ...view, delivery: 'done' } },
      { requestId: 'other' },
      { taskId: 'other', task: null },
      { action: 'get', conversationId: 'wrong', task: null },
    ];
    for (const patch of invalidResponses) {
      const client = createAgentDeviceRpcClient({
        peerId: 'old',
        sendRpc: async (_peer, _method, input) => ({ ...input as object, task: view, ...patch }),
      });
      await expect(client.backgroundTasks.get(key)).rejects.toThrow('invalid_background_task_rpc');
    }
  });

  it('rejects cross-operation cancellation, stale task revisions, duplicate items, excess rows and stuck cursors', async () => {
    for (const patch of [{ operationId: 'different' }, { expectedRevision: 6 }, { task: { ...view, revision: 6 } }]) {
      const client = createAgentDeviceRpcClient({
        peerId: 'old',
        sendRpc: async (_peer, _method, input) => ({ ...input as object, task: view, ...patch }),
      });
      await expect(client.backgroundTasks.cancel(cancel)).rejects.toThrow('invalid_background_task_rpc');
    }
    const f = fixture();
    f.host.list.mockResolvedValueOnce({ items: [view, view], nextCursor: 'next' });
    await expect(f.client().list(scope)).rejects.toThrow('invalid_background_task_rpc');
    f.host.list.mockResolvedValueOnce({ items: [view, { ...view, taskId: 'second' }], nextCursor: 'next' });
    await expect(f.client().list({ ...scope, limit: 1 })).rejects.toThrow('invalid_background_task_rpc');
    await expect(f.client().list({ ...scope, cursor: view.taskId })).rejects.toThrow('invalid_background_task_rpc');
  });

  it('does not disclose raw host errors and never starts an already aborted operation', async () => {
    const f = fixture();
    f.host.move.mockRejectedValueOnce(new Error('command --token private'));
    await expect(f.client().move(transfer)).rejects.toThrow(/^background_task_operation_failed$/);
    f.host.cancel.mockRejectedValueOnce(new Error('background_task_revision_conflict'));
    await expect(f.client().cancel(cancel)).rejects.toThrow('background_task_revision_conflict');
    const client = f.client();
    await expect(client.cancel(cancel, { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
    expect(client.sendRpc).not.toHaveBeenCalled();
  });
});
