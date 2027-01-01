import { describe, expect, it, vi } from 'vitest';

import type { ChatMessage, ConversationMessageEvent, ConversationTombstoneEvent } from '../../conversation/index.js';
import { canonicalJsonBytes } from '../../encoding/canonicalJson.js';
import { getBuiltinPersonas } from '../../personas/loadBuiltins.js';
import type { MemeLoopRunStatus, MemeLoopRuntime } from '../../runtime.js';
import { projectConversationMessageForList } from '../../storage/conversationPaging.js';
import type {
  ConversationFullContentMessagePage,
  ConversationMessageListProjection,
  ConversationMessagePage,
  ConversationTimelinePage,
  GetConversationTimelinePageOptions,
} from '../../storage/ports.js';
import type { ConversationMeta } from '../../sync/protocol.js';
import type { FullAgentStorage } from '../../types.js';
import { AGENT_DEVICE_RPC_LIMITS, AGENT_DEVICE_RPC_METHODS, parseAgentDeviceRpcResponse } from '../agentDeviceRpc.js';
import { createAgentDeviceRpcClient, readAgentRpcMessageDetailPage } from '../agentDeviceRpcClient.js';
import { type AgentRuntimeDeviceRpcHandlerOptions, type AgentRuntimeRpcStorage, createAgentRuntimeDeviceRpcHandler } from '../agentRuntimeRpcHandler.js';
import { DEVICE_CONNECTION_GRANT_MAX_TTL_MS } from '../deviceGrantMessages.js';
import { SCHEDULED_TASK_RPC_LIMITS } from '../scheduledTaskRpc.js';
import type { DeviceConnectionGrant } from '../types.js';

const CONVERSATION_ID = 'conversation-1';
const DEFINITION_ID = 'assistant';
const REMOTE_PEER_ID = 'peer-a';

describe('execution model discovery', () => {
  const method = AGENT_DEVICE_RPC_METHODS.listExecutionModels;
  const parameters = { conversationId: CONVERSATION_ID, definitionId: DEFINITION_ID };
  const account = {
    ownerPeerId: 'win',
    ownerDisplayName: 'Windows',
    providerId: 'test',
    providerType: 'openai',
    models: [{ modelId: 'test', wireModelId: 'gpt-test', apiMode: 'responses' as const }],
  };

  it('uses execute permission for a matching or new conversation, never a cloud grant', async () => {
    const authorize = vi.fn().mockResolvedValue(true);
    const listExecutionModels = vi.fn(async () => [account]);
    const getConversationMeta = vi.fn().mockResolvedValue(metadata());
    const handler = createAgentRuntimeDeviceRpcHandler({
      runtime: runtime(),
      storage: storage({ getConversationMeta }),
      scheduledTaskHandler: vi.fn(),
      authorize,
      listExecutionModels,
    });
    const sendRpc = vi.fn(async (_peer: string, method: string, parameters: unknown) => handler({ remotePeerId: REMOTE_PEER_ID, method, parameters }));
    const client = createAgentDeviceRpcClient({ peerId: 'mwc', sendRpc });
    await expect(handler({ remotePeerId: REMOTE_PEER_ID, method, parameters, presentedGrant: grant() })).rejects.toThrow('rpc_permission_denied');
    expect(getConversationMeta).not.toHaveBeenCalled();
    authorize.mockResolvedValueOnce(false);
    await expect(client.listExecutionModels(parameters)).rejects.toThrow('rpc_permission_denied');
    expect(getConversationMeta).not.toHaveBeenCalled();
    await expect(client.listExecutionModels({ ...parameters, definitionId: 'other' })).rejects.toThrow('rpc_resource_not_found');
    expect(listExecutionModels).not.toHaveBeenCalled();
    await expect(client.listExecutionModels(parameters)).resolves.toEqual({ accounts: [account] });
    expect(authorize).toHaveBeenLastCalledWith(expect.objectContaining({ ...parameters, permission: 'agent.execute', remotePeerId: REMOTE_PEER_ID }));
    expect(listExecutionModels).toHaveBeenCalledWith(REMOTE_PEER_ID, undefined);
    getConversationMeta.mockResolvedValueOnce(undefined);
    await expect(client.listExecutionModels({ ...parameters, conversationId: 'new' })).resolves.toEqual({ accounts: [account] });
  });

  it('rejects invalid, duplicate, private or oversized responses, allowing same-named providers from distinct owners', () => {
    const parse = (accounts: unknown[]) => parseAgentDeviceRpcResponse(method, { accounts });
    expect(parse([account, { ...account, ownerPeerId: 'mwc' }]).accounts).toHaveLength(2);
    expect(() => parse([account, account])).toThrow('response.accounts');
    for (
      const fields of [
        { ownerPeerId: '' },
        { baseUrl: 'https://private.invalid' },
        { secretRef: 'secret' },
        { models: [{ ...account.models[0], requestDefaults: { providerOptions: { vendor: { value: 'private' } } } }] },
        { catalogProvider: { id: 'test', name: 'Test', env: ['PRIVATE'], models: [] } },
      ]
    ) expect(() => parse([{ ...account, ...fields }])).toThrow('response.accounts');
    expect(() => parse([{ ...account, ownerDisplayName: 'a'.repeat(AGENT_DEVICE_RPC_LIMITS.definitionsBytes) }])).toThrow('response');
  });
});

function grant(
  methods: DeviceConnectionGrant['rpcMethodScope'] = { mode: 'all' },
  scopes: Partial<Pick<DeviceConnectionGrant, 'conversationScope' | 'definitionScope'>> = {},
): DeviceConnectionGrant {
  return {
    issuer: 'memeloop-cloud',
    accountId: 'account-1',
    subjectPeerId: REMOTE_PEER_ID,
    allowedPeerIds: ['local-peer'],
    protocols: ['/memeloop/rpc/2.0.0'],
    rpcMethodScope: methods,
    conversationScope: scopes.conversationScope ?? { mode: 'all' },
    definitionScope: scopes.definitionScope ?? { mode: 'all' },
    issuedAt: 1,
    expiresAt: 1 + DEVICE_CONNECTION_GRANT_MAX_TTL_MS,
    signature: 'verified-by-transport',
  };
}

function metadata(): ConversationMeta {
  return {
    conversationId: CONVERSATION_ID,
    title: 'Conversation',
    lastMessagePreview: 'hello',
    lastMessageTimestamp: 1,
    messageCount: 1,
    originNodeId: 'node-a',
    originClock: 1,
    definitionId: DEFINITION_ID,
    isUserInitiated: true,
  };
}

function runStatus(overrides: Partial<MemeLoopRunStatus> = {}): MemeLoopRunStatus {
  return {
    runId: 'run-1',
    conversationId: CONVERSATION_ID,
    definitionId: DEFINITION_ID,
    turnId: 'turn-1',
    requestPeerId: REMOTE_PEER_ID,
    requestId: 'request-1',
    payloadDigest: 'digest-1',
    state: 'running',
    acceptedAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

function message(index: number, turnId = 'turn-1'): ChatMessage {
  return {
    messageId: `message-${index}`,
    turnId,
    conversationId: CONVERSATION_ID,
    originNodeId: 'node-a',
    originSequence: index,
    timestamp: index,
    lamportClock: index,
    // These RPC paging fixtures belong to an already-created user-root turn.
    // Non-root messages cannot use the user role because canonical user
    // messages require messageId === turnId.
    role: 'assistant',
    content: `message ${index}`,
    parts: [],
  };
}

function tombstone(turnId = 'turn-old'): ConversationTombstoneEvent {
  return {
    eventId: `tombstone-${turnId}`,
    conversationId: CONVERSATION_ID,
    originNodeId: 'node-a',
    originSequence: 10,
    lamportClock: 10,
    timestamp: 10,
    kind: 'tombstone',
    targetTurnId: turnId,
    reason: 'user-delete',
  };
}

function userEvent(turnId = 'turn-new'): ConversationMessageEvent {
  return {
    eventId: turnId,
    conversationId: CONVERSATION_ID,
    originNodeId: 'node-a',
    originSequence: 11,
    lamportClock: 11,
    timestamp: 11,
    kind: 'message',
    message: {
      messageId: turnId,
      turnId,
      role: 'user',
      content: 'retry',
      parts: [],
    },
  };
}

function storage(overrides: Partial<FullAgentStorage> = {}): AgentRuntimeRpcStorage {
  return {
    listConversationsPage: vi.fn().mockResolvedValue({
      reset: false,
      items: [],
      revision: 'revision-1',
      total: 0,
      hasMoreBefore: false,
      hasMoreAfter: false,
    }),
    getConversationMeta: vi.fn().mockResolvedValue(metadata()),
    conversationReferencesAttachment: vi.fn().mockResolvedValue(true),
    getMessagePage: vi.fn().mockResolvedValue({
      reset: false,
      conversationId: CONVERSATION_ID,
      revision: 'revision-1',
      items: [],
      hasMoreBefore: false,
      hasMoreAfter: false,
    }),
    getFullContentMessagePage: vi.fn().mockResolvedValue({
      reset: false,
      conversationId: CONVERSATION_ID,
      revision: 'revision-1',
      items: [],
      hasMoreBefore: false,
      hasMoreAfter: false,
    }),
    getMessageIdentity: vi.fn().mockResolvedValue(null),
    readMessageDetailRange: vi.fn().mockResolvedValue({ found: false }),
    getMessageWindowAround: vi.fn().mockResolvedValue({
      reset: true,
      conversationId: CONVERSATION_ID,
      revision: 'revision-1',
    }),
    getConversationTimelinePage: vi.fn().mockResolvedValue({ reset: true, revision: 'revision-1' }),
    readAttachmentRange: vi.fn().mockResolvedValue(null),
    ...overrides,
  } as unknown as AgentRuntimeRpcStorage;
}

function runtime(overrides: Partial<MemeLoopRuntime> = {}): AgentRuntimeDeviceRpcHandlerOptions['runtime'] {
  return {
    createAgent: vi.fn().mockResolvedValue({ conversationId: CONVERSATION_ID }),
    continueConversation: vi.fn().mockResolvedValue({ runId: 'run-continued', requestId: 'continue-1', turnId: 'turn-1', conversationId: CONVERSATION_ID, state: 'accepted' }),
    sendMessage: vi.fn().mockResolvedValue({
      runId: 'run-1',
      requestId: 'request-1',
      turnId: 'turn-1',
      conversationId: CONVERSATION_ID,
      state: 'accepted',
    }),
    getRunStatus: vi.fn().mockResolvedValue(undefined),
    cancelRun: vi.fn().mockResolvedValue(false),
    ...overrides,
  };
}

function createTrustedHandler(
  options: Omit<AgentRuntimeDeviceRpcHandlerOptions, 'trustedLocalOnly' | 'scheduledTaskHandler'> & {
    scheduledTaskHandler?: AgentRuntimeDeviceRpcHandlerOptions['scheduledTaskHandler'];
  },
) {
  return createAgentRuntimeDeviceRpcHandler({
    ...options,
    scheduledTaskHandler: options.scheduledTaskHandler ?? vi.fn(),
    trustedLocalOnly: true,
  });
}

describe('remote Persona discovery', () => {
  const input = { remotePeerId: REMOTE_PEER_ID, method: AGENT_DEVICE_RPC_METHODS.getDefinitions, parameters: {} };
  const entry = { id: DEFINITION_ID, name: 'Assistant', description: 'Allowed' };

  it('lists the actual bundled Personas in picker order without exporting workflow source or contributions', async () => {
    const personas = getBuiltinPersonas();
    const handler = createTrustedHandler({ runtime: runtime(), storage: storage(), getAgentDefinitions: () => personas });
    const client = createAgentDeviceRpcClient({
      peerId: 'host',
      sendRpc: (_peer, method, parameters) => handler({ remotePeerId: REMOTE_PEER_ID, method, parameters }),
    });
    expect(personas.length).toBeGreaterThan(0);
    await expect(client.getDefinitions()).resolves.toEqual({
      definitions: personas.map(({ id, name, description }) => ({ id, name, description })),
    });
  });

  it('rejects old host definitions instead of silently stripping obsolete selectors', async () => {
    for (
      const legacy of [
        { systemPrompt: 'old', tools: [], version: '1' },
        { agentFrameworkConfig: { prompts: [] } },
        { loopId: 'agent-agent-loop' },
        { scriptReference: { kind: 'source', source: 'old' } },
        { toolPolicy: { options: { local: { enabled: true } } } },
      ]
    ) {
      const handler = createTrustedHandler({
        runtime: runtime(),
        storage: storage(),
        getAgentDefinitions: () => [{ ...entry, ...legacy }],
      });
      await expect(handler(input)).rejects.toThrow();
    }
  });

  it('retains the host authorization and checks the returned ids against the grant', async () => {
    const getAgentDefinitions = vi.fn(() => [entry, { ...entry, id: 'out-of-scope' }]);
    const authorize = vi.fn().mockResolvedValue(false);
    const handler = createAgentRuntimeDeviceRpcHandler({ runtime: runtime(), storage: storage(), scheduledTaskHandler: vi.fn(), authorize, getAgentDefinitions });
    const presentedGrant = grant({ mode: 'all' }, { definitionScope: { mode: 'ids', ids: [DEFINITION_ID] } });
    await expect(handler({ ...input, presentedGrant })).rejects.toThrow('rpc_permission_denied');
    expect(getAgentDefinitions).not.toHaveBeenCalled();
    authorize.mockResolvedValue(true);
    await expect(handler({ ...input, presentedGrant })).rejects.toThrow('rpc_collection_scope_violation');
  });

  it('does not forward host overrides in single, main or paged conversation metadata', async () => {
    const visible = {
      ...metadata(),
      resources: [{ nodeId: 'desktop', type: 'wiki' as const, workspaceId: 'notes' }],
      disabledTools: ['synced-choice'],
      lifecycle: { state: 'active' as const, at: 1 },
    };
    const local = {
      ...visible,
      instanceDelta: { toolPolicy: { disabledTools: ['host-only'] }, workflowInputs: { note: 'private' } },
      sourceChannel: { channelId: 'private', platform: 'im', imUserId: 'private' },
    };
    const handler = createTrustedHandler({
      runtime: runtime(),
      getMainConversationId: async () => CONVERSATION_ID,
      setMainConversationId: vi.fn(),
      storage: storage({
        getConversationMeta: vi.fn().mockResolvedValue(local),
        listConversationsPage: vi.fn().mockResolvedValue({
          reset: false,
          items: [local],
          total: 1,
          revision: 'r1',
          startCursor: 'first',
          endCursor: 'last',
          hasMoreBefore: false,
          hasMoreAfter: false,
        }),
      }),
    });
    const client = createAgentDeviceRpcClient({
      peerId: 'host',
      sendRpc: (_peer, method, parameters) => handler({ remotePeerId: REMOTE_PEER_ID, method, parameters }),
    });
    const request = { conversationId: CONVERSATION_ID };
    await expect(client.getConversationMeta(request)).resolves.toEqual({ meta: visible });
    await expect(client.getMainConversation()).resolves.toEqual({ conversation: visible });
    await expect(client.setMainConversation(request)).resolves.toEqual({ conversation: visible });
    expect((await client.listConversations()).items).toEqual([visible]);
    expect(local.instanceDelta.toolPolicy.disabledTools).toEqual(['host-only']);
  });
});

describe('conversation tool group inspection', () => {
  const method = AGENT_DEVICE_RPC_METHODS.getConversationToolGroups;
  const parameters = { conversationId: CONVERSATION_ID };
  const input = { remotePeerId: REMOTE_PEER_ID, method, parameters };

  it('reads live group IDs through agent.read, retaining disabled choices without returning settings or stale IDs', async () => {
    const authorize = vi.fn().mockResolvedValue(true);
    const getConversationToolGroups = vi.fn().mockResolvedValue(['conversation-update', 'tiddler-read']);
    const store = storage({ getConversationMeta: vi.fn().mockResolvedValue({ ...metadata(), disabledTools: ['tiddler-read', 'removed'] }) });
    const handler = createAgentRuntimeDeviceRpcHandler({
      runtime: runtime({ getConversationToolGroups }),
      storage: store,
      scheduledTaskHandler: vi.fn(),
      authorize,
    });
    const presentedGrant = grant({ mode: 'ids', ids: [method] }, {
      conversationScope: { mode: 'ids', ids: [CONVERSATION_ID] },
      definitionScope: { mode: 'ids', ids: [DEFINITION_ID] },
    });
    const client = createAgentDeviceRpcClient({
      peerId: 'executor',
      presentedGrant,
      sendRpc: async (_peer, method, parameters, options) => handler({ remotePeerId: REMOTE_PEER_ID, method, parameters, ...options }),
    });
    await expect(client.getConversationToolGroups(parameters)).resolves.toStrictEqual({ groups: ['conversation-update', 'tiddler-read'] });
    expect(authorize).toHaveBeenLastCalledWith({
      remotePeerId: REMOTE_PEER_ID,
      method: 'memeloop.chat.getConversationToolGroups',
      permission: 'agent.read',
      presentedGrant,
      conversationId: CONVERSATION_ID,
      definitionId: DEFINITION_ID,
    });
    expect(getConversationToolGroups).toHaveBeenCalledWith(CONVERSATION_ID);
    getConversationToolGroups.mockResolvedValue([]);
    await expect(client.getConversationToolGroups(parameters)).resolves.toStrictEqual({ groups: [] });
    expect(store.getMessagePage).not.toHaveBeenCalled();
  });

  it('rejects unpaired and out-of-scope reads before catalog access, including unknown and inactive conversations', async () => {
    const getConversationToolGroups = vi.fn();
    const getConversationMeta = vi.fn().mockResolvedValue(metadata());
    const handler = createAgentRuntimeDeviceRpcHandler({
      runtime: runtime({ getConversationToolGroups }),
      storage: storage({ getConversationMeta }),
      scheduledTaskHandler: vi.fn(),
      localNodeId: 'executor',
    });
    for (const presentedGrant of [undefined, grant({ mode: 'none' }), grant({ mode: 'all' }, { conversationScope: { mode: 'none' } })]) {
      await expect(handler({ ...input, presentedGrant })).rejects.toThrow('rpc_permission_denied');
    }
    expect(getConversationMeta).not.toHaveBeenCalled();
    await expect(handler({ ...input, presentedGrant: grant({ mode: 'all' }, { definitionScope: { mode: 'none' } }) })).rejects.toThrow('rpc_permission_denied');
    for (
      const meta of [
        undefined,
        { ...metadata(), conversationId: 'other' },
        { ...metadata(), lifecycle: { state: 'trash', at: 1 } },
        { ...metadata(), executionPeerId: 'other-executor' },
      ]
    ) {
      getConversationMeta.mockResolvedValueOnce(meta);
      await expect(handler({ ...input, presentedGrant: grant() })).rejects.toThrow('rpc_resource_not_found');
    }
    expect(getConversationToolGroups).not.toHaveBeenCalled();
  });

  it('validates both sides of the names-only contract and rejects attempts to supply or return private fields', async () => {
    const getConversationToolGroups = vi.fn().mockResolvedValue([{ name: 'wiki', parameters: {} }]);
    const handler = createTrustedHandler({ runtime: runtime({ getConversationToolGroups }), storage: storage() });
    const sendRpc = vi.fn();
    const client = createAgentDeviceRpcClient({ peerId: 'executor', sendRpc });
    for (
      const request of [
        { conversationId: ' ' },
        { conversationId: 'x\nx' },
        { conversationId: 'x'.repeat(513) },
        { ...parameters, definitionId: 'other' },
        { ...parameters, disabledTools: [] },
      ]
    ) {
      await expect(client.getConversationToolGroups(request)).rejects.toThrow('invalid_agent_inspection_rpc');
      await expect(handler({ ...input, parameters: request })).rejects.toThrow('invalid_agent_inspection_rpc');
    }
    expect(sendRpc).not.toHaveBeenCalled();
    expect(getConversationToolGroups).not.toHaveBeenCalled();
    await expect(handler(input)).rejects.toThrow('invalid_agent_inspection_rpc');
    for (
      const response of [
        {},
        { groups: 'wiki' },
        { groups: ['wiki', 'wiki'] },
        { groups: [' wiki'] },
        { groups: ['x'.repeat(513)] },
        { groups: [{ name: 'wiki', parameters: {} }] },
        { groups: [], config: {} },
        { groups: [], apiKey: 'private' },
      ]
    ) {
      sendRpc.mockResolvedValueOnce(response);
      await expect(client.getConversationToolGroups(parameters)).rejects.toThrow('invalid_agent_inspection_rpc');
    }
  });

  it('uses an empty extra catalog only when a legacy peer explicitly lacks this method', async () => {
    const sendRpc = vi.fn();
    const client = createAgentDeviceRpcClient({ peerId: 'executor', sendRpc });
    for (const code of ['rpc_method_not_found', `rpc_method_not_found:${method}`]) {
      sendRpc.mockRejectedValueOnce(new Error(code));
      await expect(client.getConversationToolGroups(parameters)).resolves.toStrictEqual({ groups: [] });
    }
    for (const code of ['rpc_method_not_found:other', 'rpc_permission_denied', 'rpc_resource_not_found', 'rpc_handler_not_configured', 'timeout']) {
      const error = new Error(code);
      sendRpc.mockRejectedValueOnce(error);
      await expect(client.getConversationToolGroups(parameters)).rejects.toBe(error);
    }
    const handler = createTrustedHandler({ runtime: runtime(), storage: storage() });
    await expect(handler(input)).rejects.toThrow('rpc_handler_not_configured');
  });
});

describe('agent runtime RPC handler', () => {
  it('continues through an authenticated body-free RPC and rejects fabricated user text', async () => {
    const execution = runtime();
    const authorize = vi.fn().mockResolvedValue(true);
    const handler = createAgentRuntimeDeviceRpcHandler({ runtime: execution, storage: storage(), scheduledTaskHandler: vi.fn(), authorize });
    const sendRpc = vi.fn(async (_peer: string, method: string, parameters: unknown) => handler({ remotePeerId: REMOTE_PEER_ID, method, parameters }));
    const client = createAgentDeviceRpcClient({ peerId: 'desktop', sendRpc });
    const request = { conversationId: CONVERSATION_ID, requestId: 'continue-1' };
    await expect(client.continueConversation(request)).resolves.toMatchObject({ turnId: 'turn-1', runId: 'run-continued' });
    expect(execution.continueConversation).toHaveBeenCalledWith({ ...request, requestPeerId: REMOTE_PEER_ID });
    expect(execution.sendMessage).not.toHaveBeenCalled();
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ permission: 'agent.execute', conversationId: CONVERSATION_ID }));
    await expect(client.continueConversation({ ...request, message: 'continue' } as typeof request)).rejects.toThrow();
    expect(execution.continueConversation).toHaveBeenCalledTimes(1);
    authorize.mockResolvedValue(false);
    await expect(client.continueConversation(request)).rejects.toThrow('rpc_permission_denied');
    expect(execution.continueConversation).toHaveBeenCalledTimes(1);
  });
  it('queries live conversation workflow capability through the scoped client and distinguishes legacy hosts', async () => {
    const get = vi.fn().mockResolvedValue({ goal: true });
    const authorize = vi.fn().mockResolvedValue(true);
    const handler = createAgentRuntimeDeviceRpcHandler({
      runtime: runtime(),
      storage: storage(),
      scheduledTaskHandler: vi.fn(),
      authorize,
      conversationWorkflowCapabilities: { get },
    });
    const sendRpc = vi.fn(async (_peer: string, method: string, parameters: unknown) => handler({ remotePeerId: REMOTE_PEER_ID, method, parameters }));
    const client = createAgentDeviceRpcClient({ peerId: 'desktop', createRequestId: () => 'capability-query', sendRpc });
    const request = { conversationId: CONVERSATION_ID };
    await expect(client.getConversationWorkflowCapabilities(request)).resolves.toEqual({ goal: true });
    expect(get).toHaveBeenCalledWith(CONVERSATION_ID);
    expect(authorize).toHaveBeenLastCalledWith(expect.objectContaining({
      method: AGENT_DEVICE_RPC_METHODS.getConversationWorkflowCapabilities,
      permission: 'agent.read',
      conversationId: CONVERSATION_ID,
      definitionId: DEFINITION_ID,
    }));
    const transported = sendRpc.mock.calls.length;
    await expect(client.getConversationWorkflowCapabilities({ ...request, definitionId: 'untrusted' } as typeof request)).rejects.toThrow();
    expect(sendRpc).toHaveBeenCalledTimes(transported);
    get.mockResolvedValue({ goal: false });
    await expect(client.getConversationWorkflowCapabilities(request)).resolves.toEqual({ goal: false });
    const mode = { id: 'custom', label: 'My mode', delivery: 'queue', whenIdle: 'distinct', beforeSend: 'compact' };
    const capabilities = { goal: true, sendModes: [mode], defaultSendMode: 'custom' };
    get.mockResolvedValue(capabilities);
    await expect(client.getConversationWorkflowCapabilities(request)).resolves.toEqual(capabilities);
    for (
      const malformed of [
        { ...capabilities, sendModes: [mode, mode] },
        { ...capabilities, sendModes: [{ ...mode, delivery: 'wrong' }] },
        { ...capabilities, defaultSendMode: 'missing' },
        { ...capabilities, settings: { threshold: 0.9 } },
      ]
    ) {
      get.mockResolvedValue(malformed);
      await expect(client.getConversationWorkflowCapabilities(request)).rejects.toThrow();
    }
    authorize.mockResolvedValue(false);
    const calls = get.mock.calls.length;
    await expect(client.getConversationWorkflowCapabilities(request)).rejects.toThrow('rpc_permission_denied');
    expect(get).toHaveBeenCalledTimes(calls);
    authorize.mockResolvedValue(true);
    get.mockResolvedValue({ goal: 'yes' });
    await expect(client.getConversationWorkflowCapabilities(request)).rejects.toThrow();
    const unconfigured = createAgentRuntimeDeviceRpcHandler({ runtime: runtime(), storage: storage(), scheduledTaskHandler: vi.fn(), authorize });
    sendRpc.mockImplementation(async (_peer, method, parameters) => unconfigured({ remotePeerId: REMOTE_PEER_ID, method, parameters }));
    await expect(client.getConversationWorkflowCapabilities(request)).rejects.toThrow('rpc_handler_not_configured');
    // Existing libp2p decoding exposes the wire error code as Error.message.
    sendRpc.mockRejectedValue(new Error('rpc_method_not_found'));
    await expect(client.getConversationWorkflowCapabilities(request)).resolves.toBeUndefined();
    for (const code of ['rpc_permission_denied', 'rpc_handler_failed', 'rpc_handler_not_configured', 'timeout', 'rpc_method_not_found:other']) {
      const error = new Error(code);
      sendRpc.mockRejectedValue(error);
      await expect(client.getConversationWorkflowCapabilities(request)).rejects.toBe(error);
    }
  });

  it('returns a durable run handle immediately and binds the request to the authenticated peer', async () => {
    const sendMessage = vi.fn().mockResolvedValue({
      runId: 'run-1',
      requestId: 'request-1',
      turnId: 'turn-1',
      conversationId: CONVERSATION_ID,
      state: 'accepted',
    });
    const handler = createTrustedHandler({
      runtime: runtime({ sendMessage }),
      storage: storage(),
    });

    await expect(handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.send,
      parameters: {
        requestId: 'request-1',
        turnId: 'turn-1',
        conversationId: CONVERSATION_ID,
        definitionId: DEFINITION_ID,
        message: 'hello',
      },
    })).resolves.toEqual({
      ok: true,
      runId: 'run-1',
      requestId: 'request-1',
      turnId: 'turn-1',
      conversationId: CONVERSATION_ID,
      state: 'accepted',
    });
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      requestPeerId: REMOTE_PEER_ID,
      requestId: 'request-1',
      turnId: 'turn-1',
    }));
  });

  it('rejects a valid-shaped runtime response that belongs to another request', async () => {
    const handler = createTrustedHandler({
      runtime: runtime({
        sendMessage: vi.fn().mockResolvedValue({
          runId: 'run-1',
          requestId: 'another-request',
          turnId: 'turn-1',
          conversationId: CONVERSATION_ID,
          state: 'accepted',
        }),
      }),
      storage: storage(),
    });

    await expect(handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.send,
      parameters: {
        requestId: 'request-1',
        turnId: 'turn-1',
        conversationId: CONVERSATION_ID,
        definitionId: DEFINITION_ID,
        message: 'hello',
      },
    })).rejects.toThrow('response.requestId');
  });

  it('passes committed attachments to the local causal event allocator unchanged', async () => {
    const sendMessage = vi.fn().mockResolvedValue({
      runId: 'run-1',
      requestId: 'request-1',
      turnId: 'turn-1',
      conversationId: CONVERSATION_ID,
      state: 'accepted',
    });
    const reference = {
      contentHash: `sha256:${'a'.repeat(64)}`,
      filename: 'context.txt',
      mimeType: 'text/plain',
      size: 5,
    };
    const handler = createTrustedHandler({ runtime: runtime({ sendMessage }), storage: storage() });

    await handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.send,
      parameters: {
        requestId: 'request-1',
        turnId: 'turn-1',
        conversationId: CONVERSATION_ID,
        message: 'hello',
        sendMode: 'custom',
        userMessage: { content: 'hello', parts: [], attachments: [reference] },
      },
    });

    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      requestPeerId: REMOTE_PEER_ID,
      sendMode: 'custom',
      userMessage: { content: 'hello', parts: [], attachments: [reference] },
    }));
  });

  it('opens the caller-selected conversation before accepting a remote runTurn', async () => {
    const createAgent = vi.fn().mockResolvedValue({ conversationId: CONVERSATION_ID });
    const sendMessage = vi.fn().mockResolvedValue({
      runId: 'run-1',
      requestId: 'request-1',
      turnId: 'turn-1',
      conversationId: CONVERSATION_ID,
      state: 'accepted',
    });
    const handler = createTrustedHandler({
      runtime: runtime({ createAgent, sendMessage }),
      storage: storage(),
    });

    await handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.runTurn,
      parameters: {
        sendMode: 'custom',
        conversation: { ...metadata(), disabledTools: [] },
        requestId: 'request-1',
        turnId: 'turn-1',
        conversationId: CONVERSATION_ID,
        definitionId: DEFINITION_ID,
        message: 'hello',
      },
    });

    expect(createAgent).toHaveBeenCalledWith({
      definitionId: DEFINITION_ID,
      conversationId: CONVERSATION_ID,
    });
    expect(createAgent.mock.invocationCallOrder[0]).toBeLessThan(sendMessage.mock.invocationCallOrder[0] ?? 0);
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ sendMode: 'custom' }));
    expect(sendMessage.mock.calls[0][0]).not.toHaveProperty('conversation');
  });

  it('only adds live progress to an opted-in status read by the submitting peer', async () => {
    const progress = { phase: 'tool', outputTokens: 42 } as const;
    const getRunStatus = vi.fn(async () => runStatus({ progress }));
    const handler = createTrustedHandler({ runtime: runtime({ getRunStatus }), storage: storage() });
    const request = { remotePeerId: REMOTE_PEER_ID, method: AGENT_DEVICE_RPC_METHODS.getRunStatus };
    const parameters = { runId: 'run-1', includeProgress: true };
    await expect(handler({ ...request, parameters })).resolves.toMatchObject({ status: { progress } });
    await expect(handler({ ...request, parameters: { runId: 'run-1' } })).resolves.not.toHaveProperty('status.progress');
    await expect(handler({ ...request, parameters, remotePeerId: 'peer-b' })).rejects.toThrow('rpc_resource_not_found');
  });

  it('loads run status durably and rejects status/cancel access from another peer', async () => {
    let current = runStatus();
    const getRunStatus = vi.fn(async () => current);
    const cancelRun = vi.fn(async () => {
      current = runStatus({ state: 'cancelled', updatedAt: 3, finishedAt: 3 });
      return true;
    });
    const handler = createTrustedHandler({
      runtime: runtime({ getRunStatus, cancelRun }),
      storage: storage(),
    });

    await expect(handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.getRunStatus,
      parameters: { runId: 'run-1' },
    })).resolves.toMatchObject({ status: { runId: 'run-1', state: 'running' } });
    await expect(handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.cancel,
      parameters: { runId: 'run-1' },
    })).resolves.toMatchObject({ ok: true, status: { state: 'cancelled' } });
    await expect(handler({
      remotePeerId: 'peer-b',
      method: AGENT_DEVICE_RPC_METHODS.getRunStatus,
      parameters: { runId: 'run-1' },
    })).rejects.toThrow('rpc_resource_not_found');
  });

  it('denies the claimed method before any runtime or storage lookup', async () => {
    const getRunStatus = vi.fn();
    const getConversationMeta = vi.fn();
    const handler = createAgentRuntimeDeviceRpcHandler({
      runtime: runtime({ getRunStatus }),
      storage: storage({ getConversationMeta }),
      scheduledTaskHandler: vi.fn(),
    });

    await expect(handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.getRunStatus,
      parameters: { runId: 'secret-run' },
      presentedGrant: grant({ mode: 'none' }),
    })).rejects.toThrow(`rpc_permission_denied:${AGENT_DEVICE_RPC_METHODS.getRunStatus}`);
    expect(getRunStatus).not.toHaveBeenCalled();
    expect(getConversationMeta).not.toHaveBeenCalled();
  });

  it('uses the same safe error for an unknown run and another peer run', async () => {
    const getRunStatus = vi.fn(async (runId: string) => runId === 'known-run' ? runStatus({ runId: 'known-run' }) : undefined);
    const handler = createTrustedHandler({ runtime: runtime({ getRunStatus }), storage: storage() });

    for (const [remotePeerId, runId] of [['peer-b', 'known-run'], [REMOTE_PEER_ID, 'unknown-run']] as const) {
      await expect(handler({
        remotePeerId,
        method: AGENT_DEVICE_RPC_METHODS.getRunStatus,
        parameters: { runId },
      })).rejects.toThrow('rpc_resource_not_found');
    }
  });

  it('appends a canonical tombstone instead of deleting storage rows', async () => {
    const event = tombstone();
    const appendLocalEvent = vi.fn().mockResolvedValue(event);
    const handler = createTrustedHandler({
      runtime: runtime(),
      storage: storage({ appendLocalEvent }),
      localNodeId: 'node-a',
    });

    await expect(handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.deleteTurn,
      parameters: {
        conversationId: CONVERSATION_ID,
        turnId: 'turn-old',
        requestId: 'delete-1',
        reason: 'user-delete',
      },
    })).resolves.toMatchObject({ ok: true, tombstone: event });
    expect(appendLocalEvent).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'tombstone',
      eventId: `rpc:tombstone:${REMOTE_PEER_ID}:delete-1`,
      targetTurnId: 'turn-old',
    }));
  });

  it('delegates retry to one atomic store/runtime operation', async () => {
    const retryTurn = vi.fn().mockResolvedValue({
      handle: {
        runId: 'run-new',
        requestId: 'retry-1',
        turnId: 'turn-new',
        conversationId: CONVERSATION_ID,
        state: 'accepted',
      },
      tombstone: tombstone(),
      userEvent: userEvent(),
    });
    const handler = createTrustedHandler({
      runtime: runtime(),
      storage: storage(),
      retryTurn,
    });
    const parameters = {
      conversationId: CONVERSATION_ID,
      definitionId: DEFINITION_ID,
      turnId: 'turn-old',
      newTurnId: 'turn-new',
      requestId: 'retry-1',
    } as const;

    await expect(handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.retryTurn,
      parameters,
    })).resolves.toMatchObject({
      runId: 'run-new',
      turnId: 'turn-new',
      tombstone: { targetTurnId: 'turn-old' },
      userEvent: { message: { content: 'retry' } },
    });
    expect(retryTurn).toHaveBeenCalledWith(parameters, REMOTE_PEER_ID);
  });

  it('projects turn lists from canonical timeline storage without a host adapter', async () => {
    const getConversationTimelinePage = vi.fn().mockResolvedValue({
      reset: false,
      items: [],
      revision: 'revision-1',
      totalMessages: 0,
      totalTurns: 0,
      totalEntries: 0,
      hasMoreBefore: false,
      hasMoreAfter: false,
    });
    const handler = createTrustedHandler({
      runtime: runtime(),
      storage: storage({ getConversationTimelinePage }),
    });

    await expect(handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.listTurns,
      parameters: { conversationId: CONVERSATION_ID },
    })).resolves.toMatchObject({ items: [], hasMoreBefore: false, hasMoreAfter: false });
    expect(getConversationTimelinePage).toHaveBeenCalledWith(CONVERSATION_ID, {
      limit: 50,
      maxBytes: 256 * 1024,
    }, { signal: undefined });
  });

  it('projects turn detail and continuation cursors from canonical message storage', async () => {
    const first = projectConversationMessageForList(message(1), 64 * 1024);
    const second = projectConversationMessageForList(message(2), 64 * 1024);
    const getMessagePage = vi
      .fn()
      .mockResolvedValueOnce({
        reset: false,
        conversationId: CONVERSATION_ID,
        revision: 'revision-1',
        items: [first],
        hasMoreBefore: false,
        hasMoreAfter: true,
        startCursor: messagePageCursor(first),
        endCursor: messagePageCursor(first),
      })
      .mockResolvedValueOnce({
        reset: false,
        conversationId: CONVERSATION_ID,
        revision: 'revision-1',
        items: [second],
        hasMoreBefore: true,
        hasMoreAfter: false,
        startCursor: messagePageCursor(second),
        endCursor: messagePageCursor(second),
      });
    const handler = createTrustedHandler({
      runtime: runtime(),
      storage: storage({ getMessagePage }),
    });

    const initial = await handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.getTurnDetail,
      parameters: { conversationId: CONVERSATION_ID, turnId: 'turn-1' },
    }) as { items: ConversationMessageListProjection[]; nextCursor?: string };
    expect(initial).toMatchObject({ turnId: 'turn-1', items: [{ messageId: 'message-1' }] });
    expect(initial.nextCursor).toEqual(expect.any(String));

    await expect(handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.getTurnDetail,
      parameters: {
        conversationId: CONVERSATION_ID,
        turnId: 'turn-1',
        direction: 'forward',
        cursor: initial.nextCursor,
      },
    })).resolves.toMatchObject({ items: [{ messageId: 'message-2' }] });
    expect(getMessagePage).toHaveBeenLastCalledWith(CONVERSATION_ID, {
      limit: 50,
      maxBytes: 256 * 1024,
      turnId: 'turn-1',
      direction: 'forward',
      expectedRevision: 'revision-1',
      after: messagePageCursor(first),
    }, { signal: undefined });

    await expect(handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.getTurnDetail,
      parameters: {
        conversationId: CONVERSATION_ID,
        turnId: 'other-turn',
        direction: 'forward',
        cursor: initial.nextCursor,
      },
    })).rejects.toThrow('agent_runtime_projection_cursor_invalid');
    expect(getMessagePage).toHaveBeenCalledTimes(2);
  });

  it('serves one atomic load-around read and scopes opaque continuation cursors', async () => {
    const focusMessage = message(1, 'turn-1');
    const trailingMessage = message(2, 'turn-1');
    const getMessageWindowAround = vi.fn().mockResolvedValue({
      reset: false,
      conversationId: CONVERSATION_ID,
      revision: 'revision-1',
      focus: {
        kind: 'message',
        messageId: focusMessage.messageId,
        turnId: 'turn-1',
      },
      recenterAnchor: { messageId: focusMessage.messageId, turnId: 'turn-1' },
      items: [focusMessage, trailingMessage].map(item => projectConversationMessageForList(item, 128 * 1024)),
      hasMoreBefore: true,
      hasMoreAfter: true,
      startCursor: messagePageCursor(focusMessage),
      endCursor: messagePageCursor(trailingMessage),
    });
    const getMessagePage = vi.fn().mockResolvedValue({
      reset: false,
      conversationId: CONVERSATION_ID,
      revision: 'revision-1',
      items: [],
      hasMoreBefore: false,
      hasMoreAfter: false,
    });
    const getConversationMeta = vi.fn(async (conversationId: string) => ({
      ...metadata(),
      conversationId,
    }));
    const handler = createTrustedHandler({
      runtime: runtime(),
      storage: storage({ getConversationMeta, getMessageWindowAround, getMessagePage }),
    });
    const result = await handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.loadAround,
      parameters: {
        conversationId: CONVERSATION_ID,
        focus: { kind: 'message', messageId: focusMessage.messageId, turnId: 'turn-1' },
        expectedRevision: 'revision-1',
        maxMessages: 2,
        maxBytes: 256 * 1024,
      },
    }) as { reset: false; previousCursor: string; nextCursor: string };
    expect(result).toMatchObject({
      reset: false,
      previousCursor: expect.any(String),
      nextCursor: expect.any(String),
    });
    expect(getMessageWindowAround).toHaveBeenCalledOnce();

    await expect(handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.getMessagePage,
      parameters: {
        conversationId: CONVERSATION_ID,
        cursor: result.nextCursor,
        direction: 'forward',
        expectedRevision: 'revision-1',
      },
    })).resolves.toMatchObject({ reset: false, revision: 'revision-1' });
    expect(getMessagePage).toHaveBeenCalledOnce();

    for (
      const parameters of [
        {
          conversationId: CONVERSATION_ID,
          cursor: result.nextCursor,
          direction: 'forward' as const,
          expectedRevision: 'revision-2',
        },
        {
          conversationId: 'another-conversation',
          cursor: result.nextCursor,
          direction: 'forward' as const,
          expectedRevision: 'revision-1',
        },
        {
          conversationId: CONVERSATION_ID,
          cursor: result.nextCursor,
          direction: 'backward' as const,
          expectedRevision: 'revision-1',
        },
        {
          conversationId: CONVERSATION_ID,
          cursor: `${result.nextCursor.slice(0, -2)}AA`,
          direction: 'forward' as const,
          expectedRevision: 'revision-1',
        },
      ]
    ) {
      await expect(handler({
        remotePeerId: REMOTE_PEER_ID,
        method: AGENT_DEVICE_RPC_METHODS.getMessagePage,
        parameters,
      })).rejects.toThrow('invalid_rpc_params');
    }
    expect(getMessagePage).toHaveBeenCalledOnce();
  });

  it('propagates cancellation through projection queries and emits no late response', async () => {
    const controller = new AbortController();
    let completed = false;
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    const getConversationTimelinePage = vi.fn(async (
      _conversationId: string,
      _request: GetConversationTimelinePageOptions,
      context?: { signal?: AbortSignal },
    ): Promise<ConversationTimelinePage> => {
      markStarted();
      await new Promise<void>((_resolve, reject) => {
        context?.signal?.addEventListener('abort', () => {
          const reason = context.signal?.reason;
          reject(reason instanceof Error ? reason : new Error('aborted'));
        }, { once: true });
      });
      completed = true;
      return { reset: true, revision: 'revision-1' };
    });
    const handler = createTrustedHandler({
      runtime: runtime(),
      storage: storage({ getConversationTimelinePage }),
    });
    const pending = handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.listTurns,
      parameters: { conversationId: CONVERSATION_ID },
      signal: controller.signal,
    });
    await started;
    controller.abort(new Error('cancelled-projection'));

    await expect(pending).rejects.toThrow('cancelled-projection');
    expect(completed).toBe(false);
    expect(getConversationTimelinePage.mock.calls[0]?.[2]?.signal).toBe(controller.signal);
  });

  it('pushes grant predicates into collection queries before pagination or payload reads', async () => {
    const allowedConversation = { ...metadata(), conversationId: 'conversation-allowed' };
    const listConversationsPage = vi.fn(async options => {
      expect(options).toMatchObject({
        limit: 10,
        maxBytes: AGENT_DEVICE_RPC_LIMITS.conversationListBytes,
        query: {
          conversationIds: ['conversation-allowed'],
          definitionIds: [DEFINITION_ID],
        },
      });
      return {
        reset: false as const,
        items: [allowedConversation],
        revision: 'revision-1',
        total: 1,
        hasMoreBefore: false,
        hasMoreAfter: false,
        startCursor: 'conversation-allowed',
        endCursor: 'conversation-allowed',
      };
    });
    const getAgentDefinitions = vi.fn(async context => {
      expect(context).toMatchObject({
        allowedDefinitionIds: [DEFINITION_ID],
        scopeKey: expect.any(String),
      });
      return [{
        id: DEFINITION_ID,
        name: 'Assistant',
        description: 'Allowed',
        workflow: { kind: 'source' as const, source: 'export default () => "private workflow"' },
        contributions: { prompts: [{ id: 'system', role: 'system' as const, text: 'Private prompt' }] },
        toolPolicy: { allowedTools: ['file-read'], options: { 'file-read': { root: 'private workspace' } } },
        workflowInputs: { note: 'private input' },
        permissions: { default: 'deny' as const },
        modelConfig: { providerId: 'private', modelId: 'local' },
        metadata: { apiKey: 'credential-marker' },
        version: '2',
      }];
    });
    const presentedGrant = grant({ mode: 'all' }, {
      conversationScope: { mode: 'ids', ids: ['conversation-allowed'] },
      definitionScope: { mode: 'ids', ids: [DEFINITION_ID] },
    });
    const handler = createAgentRuntimeDeviceRpcHandler({
      runtime: runtime(),
      storage: storage({ listConversationsPage }),
      scheduledTaskHandler: vi.fn(),
      getAgentDefinitions,
    });

    await expect(handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.listConversations,
      parameters: { limit: 10 },
      presentedGrant,
    })).resolves.toMatchObject({ items: [allowedConversation] });
    await expect(handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.getDefinitions,
      parameters: {},
      presentedGrant,
    })).resolves.toEqual({ definitions: [{ id: DEFINITION_ID, name: 'Assistant', description: 'Allowed' }] });
    expect(listConversationsPage).toHaveBeenCalledOnce();
    expect(getAgentDefinitions).toHaveBeenCalledOnce();
  });

  it('follows both directions of the newest-first conversation directory without repeating rows', async () => {
    const newest = { ...metadata(), conversationId: 'newest', lastMessageTimestamp: 4 };
    const recent = { ...metadata(), conversationId: 'recent', lastMessageTimestamp: 3 };
    const older = { ...metadata(), conversationId: 'older', lastMessageTimestamp: 2 };
    const oldest = { ...metadata(), conversationId: 'oldest', lastMessageTimestamp: 1 };
    const newPage = {
      reset: false as const,
      items: [newest, recent],
      revision: 'revision-1',
      total: 4,
      hasMoreBefore: true,
      hasMoreAfter: false,
      startCursor: 'newest-key',
      endCursor: 'recent-key',
    };
    const oldPage = {
      ...newPage,
      items: [older, oldest],
      hasMoreBefore: false,
      hasMoreAfter: true,
      startCursor: 'older-key',
      endCursor: 'oldest-key',
    };
    const listConversationsPage = vi.fn()
      .mockResolvedValueOnce(newPage)
      .mockResolvedValueOnce(oldPage)
      .mockResolvedValueOnce(newPage)
      .mockResolvedValueOnce({
        reset: false,
        items: [],
        revision: 'revision-1',
        total: 0,
        hasMoreBefore: false,
        hasMoreAfter: false,
      });
    const handler = createAgentRuntimeDeviceRpcHandler({
      runtime: runtime(),
      storage: storage({ listConversationsPage }),
      scheduledTaskHandler: vi.fn(),
    });
    const sendRpc = vi.fn(async (_peerId: string, method: string, parameters: unknown) => handler({ remotePeerId: REMOTE_PEER_ID, method, parameters, presentedGrant: grant() }));
    const client = createAgentDeviceRpcClient({ peerId: 'desktop', createRequestId: () => 'directory-query', sendRpc });

    const first = await client.listConversations({ limit: 2 });
    expect(first.items).toEqual([newest, recent]);
    expect(first.previousCursor).toEqual(expect.any(String));
    const previous = await client.listConversations({ limit: 2, direction: 'backward', cursor: first.previousCursor });
    expect(previous.items).toEqual([older, oldest]);
    expect(listConversationsPage.mock.calls[1]?.[0]).toMatchObject({ beforeCursor: 'recent-key' });
    expect(previous.nextCursor).toEqual(expect.any(String));
    const next = await client.listConversations({ limit: 2, direction: 'forward', cursor: previous.nextCursor });
    expect(next.items).toEqual(first.items);
    expect(listConversationsPage.mock.calls[2]?.[0]).toMatchObject({ afterCursor: 'older-key' });
    await expect(client.listConversations({ limit: 2 })).resolves.toEqual({
      items: [],
      hasMoreBefore: false,
      hasMoreAfter: false,
    });
  });

  it('does not query collections for a none resource scope and rejects storage scope leaks', async () => {
    const listConversationsPage = vi.fn();
    const getAgentDefinitions = vi.fn();
    const noneGrant = grant({ mode: 'all' }, {
      conversationScope: { mode: 'none' },
      definitionScope: { mode: 'none' },
    });
    const noQueryHandler = createAgentRuntimeDeviceRpcHandler({
      runtime: runtime(),
      storage: storage({ listConversationsPage }),
      scheduledTaskHandler: vi.fn(),
      getAgentDefinitions,
    });

    await expect(noQueryHandler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.listConversations,
      parameters: {},
      presentedGrant: noneGrant,
    })).resolves.toEqual({ items: [], hasMoreBefore: false, hasMoreAfter: false });
    await expect(noQueryHandler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.getDefinitions,
      parameters: {},
      presentedGrant: noneGrant,
    })).resolves.toEqual({ definitions: [] });
    expect(listConversationsPage).not.toHaveBeenCalled();
    expect(getAgentDefinitions).not.toHaveBeenCalled();

    const leakingHandler = createAgentRuntimeDeviceRpcHandler({
      runtime: runtime(),
      storage: storage({
        listConversationsPage: vi.fn().mockResolvedValue({
          reset: false,
          items: [{ ...metadata(), conversationId: 'conversation-forbidden' }],
          revision: 'revision-1',
          total: 1,
          hasMoreBefore: false,
          hasMoreAfter: false,
          startCursor: 'conversation-forbidden',
          endCursor: 'conversation-forbidden',
        }),
      }),
      scheduledTaskHandler: vi.fn(),
    });
    await expect(leakingHandler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.listConversations,
      parameters: {},
      presentedGrant: grant({ mode: 'all' }, {
        conversationScope: { mode: 'ids', ids: ['conversation-allowed'] },
      }),
    })).rejects.toThrow('rpc_collection_scope_violation');
  });

  it('resolves the durable definition before every existing-conversation payload access', async () => {
    const getConversationMeta = vi.fn().mockResolvedValue({
      ...metadata(),
      definitionId: 'definition-forbidden',
    });
    const getMessagePage = vi.fn();
    const sendMessage = vi.fn();
    const retryTurn = vi.fn();
    const scheduledTaskHandler = vi.fn();
    const beginAttachmentUpload = vi.fn();
    const handler = createAgentRuntimeDeviceRpcHandler({
      runtime: runtime({ sendMessage }),
      storage: storage({ getConversationMeta, getMessagePage }),
      retryTurn,
      scheduledTaskHandler,
      attachmentUploadStore: {
        beginAttachmentUpload,
        writeAttachmentUploadChunk: vi.fn(),
        commitAttachmentUpload: vi.fn(),
      },
    });
    const presentedGrant = grant({ mode: 'all' }, {
      conversationScope: { mode: 'all' },
      definitionScope: { mode: 'ids', ids: [DEFINITION_ID] },
    });
    const cases = [
      [AGENT_DEVICE_RPC_METHODS.getMessagePage, { conversationId: CONVERSATION_ID }],
      [AGENT_DEVICE_RPC_METHODS.send, {
        requestId: 'request-1',
        turnId: 'turn-1',
        conversationId: CONVERSATION_ID,
        message: 'hello',
      }],
      [AGENT_DEVICE_RPC_METHODS.retryTurn, {
        requestId: 'retry-1',
        turnId: 'turn-old',
        newTurnId: 'turn-new',
        conversationId: CONVERSATION_ID,
      }],
      [AGENT_DEVICE_RPC_METHODS.scheduleList, {
        agentInstanceId: CONVERSATION_ID,
        executionNodeId: 'node-1',
        maxBytes: SCHEDULED_TASK_RPC_LIMITS.listPageDefaultBytes,
      }],
      [AGENT_DEVICE_RPC_METHODS.beginAttachmentUpload, {
        requestId: 'upload-1',
        conversationId: CONVERSATION_ID,
        filename: 'note.txt',
        mimeType: 'text/plain',
        totalBytes: 1,
      }],
    ] as const;
    for (const [method, parameters] of cases) {
      await expect(handler({
        remotePeerId: REMOTE_PEER_ID,
        method,
        parameters,
        presentedGrant,
      })).rejects.toThrow(`rpc_permission_denied:${method}`);
    }
    expect(getConversationMeta).toHaveBeenCalledTimes(cases.length);
    expect(getMessagePage).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(retryTurn).not.toHaveBeenCalled();
    expect(scheduledTaskHandler).not.toHaveBeenCalled();
    expect(beginAttachmentUpload).not.toHaveBeenCalled();
  });

  it('treats a claimed-definition mismatch and an unknown conversation alike', async () => {
    const createAgent = vi.fn();
    const getConversationMeta = vi.fn(async (conversationId: string) => conversationId === 'known' ? { ...metadata(), conversationId, definitionId: 'actual' } : null);
    const handler = createAgentRuntimeDeviceRpcHandler({
      runtime: runtime({ createAgent }),
      storage: storage({ getConversationMeta }),
      scheduledTaskHandler: vi.fn(),
      trustedLocalOnly: true,
    });
    for (const conversationId of ['known', 'unknown']) {
      await expect(handler({
        remotePeerId: REMOTE_PEER_ID,
        method: AGENT_DEVICE_RPC_METHODS.send,
        parameters: {
          requestId: 'request-1',
          turnId: 'turn-1',
          conversationId,
          definitionId: 'claimed',
          message: 'hello',
        },
      })).rejects.toThrow('rpc_resource_not_found');
    }
    expect(createAgent).not.toHaveBeenCalled();
  });

  it('pulls a bounded opaque-cursor run-log page without materializing the conversation', async () => {
    const messages = [message(1), message(2, 'another-turn'), message(3)];
    const page: ConversationFullContentMessagePage = {
      reset: false,
      conversationId: CONVERSATION_ID,
      revision: 'revision-1',
      items: messages,
      hasMoreBefore: false,
      hasMoreAfter: true,
      startCursor: {
        timestamp: 1,
        lamportClock: 1,
        originNodeId: 'node-a',
        messageId: 'message-1',
      },
      endCursor: {
        timestamp: 3,
        lamportClock: 3,
        originNodeId: 'node-a',
        messageId: 'message-3',
      },
    };
    const getFullContentMessagePage = vi.fn().mockResolvedValue(page);
    const handler = createTrustedHandler({
      runtime: runtime({ getRunStatus: vi.fn().mockResolvedValue(runStatus()) }),
      storage: storage({ getFullContentMessagePage }),
    });

    const result = await handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.pullAgentRunLog,
      parameters: {
        conversationId: CONVERSATION_ID,
        runId: 'run-1',
      },
    });

    expect(getFullContentMessagePage).toHaveBeenCalledWith(CONVERSATION_ID, {
      limit: 50,
      direction: 'forward',
      maxBytes: 256 * 1024,
    }, { signal: undefined });
    expect(result).toMatchObject({
      messages: [
        { messageId: 'message-1', content: 'message 1' },
        { messageId: 'message-3', content: 'message 3' },
      ],
      nextCursor: expect.any(String),
      hasMoreAfter: true,
      runStatus: { runId: 'run-1' },
    });
  });

  it('rejects malformed opaque cursors before reading a message page', async () => {
    const getMessagePage = vi.fn();
    const handler = createTrustedHandler({
      runtime: runtime({ getRunStatus: vi.fn().mockResolvedValue(runStatus()) }),
      storage: storage({ getMessagePage }),
    });

    await expect(handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.pullAgentRunLog,
      parameters: {
        conversationId: CONVERSATION_ID,
        runId: 'run-1',
        cursor: 'not-an-envelope',
      },
    })).rejects.toThrow('invalid_rpc_params');
    expect(getMessagePage).not.toHaveBeenCalled();
  });

  it('trims fifty large Unicode projections by UTF-8 bytes and continues without gaps', async () => {
    const messages = Array.from({ length: 50 }, (_, index) => ({
      ...message(index + 1),
      content: '界'.repeat(43_000),
    }));
    const getMessagePage = vi.fn(async (
      _conversationId: string,
      options: { after?: { messageId: string }; limit: number },
    ): Promise<ConversationMessagePage> => {
      const afterIndex = options.after
        ? messages.findIndex(item => item.messageId === options.after?.messageId) + 1
        : 0;
      // Simulate a conforming on-demand store: one bounded lazy projection,
      // never a raw multi-megabyte page that the RPC layer must rescue.
      const items = messages
        .slice(afterIndex, afterIndex + Math.min(options.limit, 1))
        .map(item => projectConversationMessageForList(item, 128 * 1024));
      return {
        reset: false,
        conversationId: CONVERSATION_ID,
        revision: 'revision-1',
        items,
        hasMoreBefore: afterIndex > 0,
        hasMoreAfter: afterIndex + items.length < messages.length,
        ...(items[0] ? { startCursor: messagePageCursor(items[0]) } : {}),
        ...(items.at(-1) ? { endCursor: messagePageCursor(items.at(-1)!) } : {}),
      };
    });
    const handler = createTrustedHandler({
      runtime: runtime(),
      storage: storage({
        getMessagePage,
        getMessageIdentity: vi.fn(async (_conversationId, id) => {
          const item = messages.find(message => message.messageId === id);
          return item ? messagePageCursor(item) : null;
        }),
      }),
    });
    const first = await handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.getMessagePage,
      parameters: {
        conversationId: CONVERSATION_ID,
        direction: 'forward',
        limit: 50,
        maxBytes: 64 * 1024,
      },
    }) as { items: ConversationMessageListProjection[]; nextCursor?: string; hasMoreAfter: boolean };

    expect(new TextEncoder().encode(JSON.stringify(first)).byteLength).toBeLessThanOrEqual(64 * 1024);
    expect(first.items.length).toBeGreaterThan(0);
    expect(first.items.length).toBeLessThan(50);
    expect(first.items[0]?.metadata).toMatchObject({
      displayTruncation: { truncated: true, capability: 'detail' },
    });
    expect(first.hasMoreAfter).toBe(true);
    expect(first.nextCursor).toEqual(expect.any(String));

    const second = await handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.getMessagePage,
      parameters: {
        conversationId: CONVERSATION_ID,
        direction: 'forward',
        limit: 50,
        maxBytes: 64 * 1024,
        cursor: first.nextCursor,
        expectedRevision: 'revision-1',
      },
    }) as { items: ConversationMessageListProjection[] };
    const firstLast = Number(first.items.at(-1)!.messageId.split('-')[1]);
    const secondFirst = Number(second.items[0].messageId.split('-')[1]);
    expect(secondFirst).toBe(firstLast + 1);
    expect(new Set([...first.items, ...second.items].map(item => item.messageId)).size)
      .toBe(first.items.length + second.items.length);
    expect(getMessagePage).toHaveBeenLastCalledWith(
      CONVERSATION_ID,
      expect.objectContaining({
        maxBytes: 256 * 1024,
        after: expect.objectContaining({ messageId: first.items.at(-1)!.messageId }),
      }),
      { signal: undefined },
    );
  });

  it('returns an oversized single message as a lazy projection while preserving detail reads', async () => {
    const large = { ...message(1), content: '🌍'.repeat(80_000) };
    const lazyLarge = projectConversationMessageForList(large, 128 * 1024);
    const handler = createTrustedHandler({
      runtime: runtime(),
      storage: storage({
        getMessagePage: vi.fn().mockResolvedValue({
          reset: false,
          conversationId: CONVERSATION_ID,
          revision: 'revision-1',
          items: [lazyLarge],
          hasMoreBefore: false,
          hasMoreAfter: false,
          startCursor: messagePageCursor(lazyLarge),
          endCursor: messagePageCursor(lazyLarge),
        }),
        readMessageDetailRange: vi.fn(async (_conversationId: string, _messageId: string, offset: number, maxBytes: number) => {
          const bytes = canonicalJsonBytes(large);
          return {
            found: true as const,
            offset,
            totalBytes: bytes.byteLength,
            bytes: bytes.subarray(offset, Math.min(bytes.byteLength, offset + maxBytes)),
          };
        }),
      }),
    });

    const page = await handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.getMessagePage,
      parameters: { conversationId: CONVERSATION_ID, maxBytes: 64 * 1024 },
    }) as { items: ConversationMessageListProjection[] };
    const detail = await handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.getMessageDetail,
      parameters: { conversationId: CONVERSATION_ID, messageId: large.messageId },
    }) as { found: boolean; totalBytes: number };

    expect(page.items).toHaveLength(1);
    expect(page.items[0].metadata).toMatchObject({
      displayTruncation: { truncated: true, capability: 'detail' },
    });
    expect(new TextEncoder().encode(JSON.stringify(page)).byteLength).toBeLessThanOrEqual(64 * 1024);
    expect(detail).toMatchObject({ found: true });
    expect(detail.totalBytes).toBeGreaterThan(new TextEncoder().encode(JSON.stringify(page.items[0])).byteLength);
  });

  it('uses the storage ownership index before reading attachment metadata or bytes', async () => {
    const getAttachment = vi.fn();
    const readAttachmentRange = vi.fn();
    const conversationReferencesAttachment = vi.fn().mockResolvedValue(false);
    const handler = createTrustedHandler({
      runtime: runtime(),
      storage: storage({ conversationReferencesAttachment, getAttachment, readAttachmentRange }),
    });

    await expect(handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.getAttachmentChunk,
      parameters: { conversationId: CONVERSATION_ID, contentHash: 'sha256:secret' },
    })).rejects.toThrow('rpc_resource_not_found');
    expect(conversationReferencesAttachment).toHaveBeenCalledWith(
      CONVERSATION_ID,
      'sha256:secret',
      { signal: undefined },
    );
    expect(getAttachment).not.toHaveBeenCalled();
    expect(readAttachmentRange).not.toHaveBeenCalled();
  });

  it('reads attachment chunks by bounded range and never materializes the complete blob', async () => {
    const readAttachmentData = vi.fn().mockRejectedValue(new Error('must not full-read'));
    const readAttachmentRange = vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3]));
    const handler = createTrustedHandler({
      runtime: runtime(),
      storage: storage({
        getAttachment: vi.fn().mockResolvedValue({
          contentHash: `sha256:${'a'.repeat(64)}`,
          filename: 'large.bin',
          mimeType: 'application/octet-stream',
          size: 64 * 1024 * 1024,
        }),
        readAttachmentData,
        readAttachmentRange,
      }),
    });

    await expect(handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.getAttachmentChunk,
      parameters: {
        conversationId: CONVERSATION_ID,
        contentHash: `sha256:${'a'.repeat(64)}`,
        offset: 10,
      },
    })).resolves.toMatchObject({ found: true, offset: 10, nextOffset: 13 });
    expect(readAttachmentRange).toHaveBeenCalledWith(
      `sha256:${'a'.repeat(64)}`,
      10,
      512 * 1024,
      { signal: undefined },
    );
    expect(readAttachmentData).not.toHaveBeenCalled();
  });

  it('routes upload begin through the conversation-scoped durable upload store', async () => {
    const beginAttachmentUpload = vi.fn().mockResolvedValue({
      ok: true,
      requestId: 'upload-request-1',
      conversationId: CONVERSATION_ID,
      uploadId: 'upload-1',
      totalBytes: 10,
      maxChunkBytes: 1024,
    });
    const handler = createTrustedHandler({
      runtime: runtime(),
      storage: storage(),
      attachmentUploadStore: {
        beginAttachmentUpload,
        writeAttachmentUploadChunk: vi.fn(),
        commitAttachmentUpload: vi.fn(),
      },
    });
    const parameters = {
      requestId: 'upload-request-1',
      conversationId: CONVERSATION_ID,
      filename: 'note.txt',
      mimeType: 'text/plain',
      totalBytes: 10,
    };

    await expect(handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.beginAttachmentUpload,
      parameters,
    })).resolves.toMatchObject({ uploadId: 'upload-1' });
    expect(beginAttachmentUpload).toHaveBeenCalledWith(parameters, { ownerPeerId: REMOTE_PEER_ID });

    beginAttachmentUpload.mockResolvedValueOnce({
      ok: true,
      requestId: 'another-request',
      conversationId: CONVERSATION_ID,
      uploadId: 'upload-2',
      totalBytes: 10,
      maxChunkBytes: 1024,
    });
    await expect(handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.beginAttachmentUpload,
      parameters,
    })).rejects.toMatchObject({ field: 'response' });
  });

  it('strictly decodes and verifies an upload chunk once before writing its bytes', async () => {
    const writeAttachmentUploadChunk = vi.fn().mockResolvedValue({
      ok: true,
      requestId: 'chunk-request-1',
      conversationId: CONVERSATION_ID,
      uploadId: 'upload-1',
      offset: 4,
      byteLength: 3,
    });
    const handler = createTrustedHandler({
      runtime: runtime(),
      storage: storage(),
      attachmentUploadStore: {
        beginAttachmentUpload: vi.fn(),
        writeAttachmentUploadChunk,
        commitAttachmentUpload: vi.fn(),
      },
    });
    const parameters = {
      requestId: 'chunk-request-1',
      conversationId: CONVERSATION_ID,
      uploadId: 'upload-1',
      offset: 4,
      byteLength: 3,
      encoding: 'base64' as const,
      data: 'AQID',
      sha256: 'sha256:039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81',
    };

    await expect(handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.uploadAttachmentChunk,
      parameters,
    })).resolves.toMatchObject({ ok: true, byteLength: 3 });
    expect(writeAttachmentUploadChunk).toHaveBeenCalledWith({
      requestId: parameters.requestId,
      conversationId: parameters.conversationId,
      uploadId: parameters.uploadId,
      offset: parameters.offset,
      byteLength: parameters.byteLength,
      sha256: parameters.sha256,
      data: new Uint8Array([1, 2, 3]),
    }, { ownerPeerId: REMOTE_PEER_ID });

    writeAttachmentUploadChunk.mockClear();
    await expect(handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.uploadAttachmentChunk,
      parameters: {
        ...parameters,
        requestId: 'chunk-request-2',
        sha256: `sha256:${'0'.repeat(64)}`,
      },
    })).rejects.toThrow('request.sha256');
    expect(writeAttachmentUploadChunk).not.toHaveBeenCalled();
  });

  it('uses the already-validated scheduled dispatcher exactly once', async () => {
    const rawHandler = vi.fn(async () => {
      throw new Error('raw_schedule_boundary_must_not_run');
    });
    const dispatchValidatedRequest = vi.fn(async () => ({
      items: [],
      hasMoreAfter: false,
    }));
    const scheduledTaskHandler = Object.assign(rawHandler, { dispatchValidatedRequest });
    const handler = createTrustedHandler({
      runtime: runtime(),
      storage: storage(),
      scheduledTaskHandler,
    });
    const parameters = {
      agentInstanceId: CONVERSATION_ID,
      executionNodeId: 'node-1',
      maxBytes: SCHEDULED_TASK_RPC_LIMITS.listPageDefaultBytes,
    };

    await expect(handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.scheduleList,
      parameters,
    })).resolves.toEqual({ items: [], hasMoreAfter: false });
    expect(rawHandler).not.toHaveBeenCalled();
    expect(dispatchValidatedRequest).toHaveBeenCalledOnce();
    expect(dispatchValidatedRequest).toHaveBeenCalledWith({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.scheduleList,
      parameters,
      resources: {
        conversationId: CONVERSATION_ID,
        executionNodeId: 'node-1',
      },
      signal: undefined,
    });
  });

  it('fails closed when neither a verified grant nor an explicit host authorizer exists', async () => {
    const sendMessage = vi.fn();
    const handler = createAgentRuntimeDeviceRpcHandler({
      runtime: runtime({ sendMessage }),
      storage: storage(),
      scheduledTaskHandler: vi.fn(),
    });

    await expect(handler({
      remotePeerId: REMOTE_PEER_ID,
      method: AGENT_DEVICE_RPC_METHODS.send,
      parameters: {
        requestId: 'request-1',
        turnId: 'turn-1',
        conversationId: CONVERSATION_ID,
        definitionId: DEFINITION_ID,
        message: 'hello',
      },
    })).rejects.toThrow(`rpc_permission_denied:${AGENT_DEVICE_RPC_METHODS.send}`);
    expect(sendMessage).not.toHaveBeenCalled();
  });
});

function messagePageCursor(value: Pick<ChatMessage, 'timestamp' | 'lamportClock' | 'originNodeId' | 'messageId'>) {
  return {
    timestamp: value.timestamp,
    lamportClock: value.lamportClock,
    originNodeId: value.originNodeId,
    messageId: value.messageId,
  };
}

it('authorizes selected detail pages by conversation and never reads canonical ranges', async () => {
  const readMessageDetailPage = vi.fn().mockResolvedValue({ text: 'only selected 漢🙂', itemCount: 1, truncated: false });
  const readMessageDetailRange = vi.fn();
  const authorize = vi.fn().mockResolvedValue(true);
  const handler = createAgentRuntimeDeviceRpcHandler({
    runtime: runtime(),
    storage: storage({ readMessageDetailPage, readMessageDetailRange }),
    scheduledTaskHandler: vi.fn(),
    authorize,
  });
  const sendRpc = vi.fn(async (_peer: string, method: string, parameters: unknown) => handler({ remotePeerId: REMOTE_PEER_ID, method, parameters }));
  const client = createAgentDeviceRpcClient({ peerId: 'desktop', sendRpc });
  const source = message(1);
  const { conversationId, messageId, turnId, originNodeId, originSequence, timestamp, lamportClock } = source;
  const request = {
    identity: { conversationId, messageId, turnId, originNodeId, originSequence, timestamp, lamportClock },
    maxBytes: 32768,
    toolInput: { name: 'inspect', callId: 'selected', index: 0 },
  };
  await expect(readAgentRpcMessageDetailPage(client, request)).resolves.toMatchObject({ text: 'only selected 漢🙂' });
  expect(readMessageDetailPage).toHaveBeenCalledTimes(1);
  expect(readMessageDetailRange).not.toHaveBeenCalled();
  expect(authorize).toHaveBeenLastCalledWith(expect.objectContaining({ permission: 'agent.read', conversationId }));
  await expect(client.getMessageDetail({ conversationId: 'other', messageId, page: request })).rejects.toThrow();
  expect(readMessageDetailPage).toHaveBeenCalledTimes(1);
  authorize.mockResolvedValue(false);
  await expect(readAgentRpcMessageDetailPage(client, request)).rejects.toThrow('rpc_permission_denied');
  expect(readMessageDetailPage).toHaveBeenCalledTimes(1);
  authorize.mockResolvedValue(true);
  readMessageDetailPage.mockImplementation(async (input: { maxBytes: number }) => ({ text: 'x'.repeat(input.maxBytes - 256), itemCount: 1, truncated: false }));
  const encoded = await client.getMessageDetail({ conversationId, messageId, page: request });
  expect(new TextEncoder().encode(JSON.stringify(encoded)).byteLength).toBeLessThanOrEqual(32768);
  expect(readMessageDetailPage).toHaveBeenLastCalledWith(expect.objectContaining({ maxBytes: 24 * 1024 - 256 }), { signal: undefined });
});
