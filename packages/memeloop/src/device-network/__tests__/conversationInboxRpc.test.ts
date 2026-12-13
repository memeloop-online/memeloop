import { expect, it, vi } from 'vitest';
import { createInboxFixture } from '../../__tests__/conversationInboxFixture.js';
import { AGENT_DEVICE_RPC_METHODS, assertAgentDeviceRpcRequest } from '../agentDeviceRpc.js';
import { createAgentDeviceRpcClient } from '../agentDeviceRpcClient.js';
import { type AgentRuntimeDeviceRpcHandlerOptions, type AgentRuntimeRpcStorage, createAgentRuntimeDeviceRpcHandler } from '../agentRuntimeRpcHandler.js';
import type { DeviceConnectionGrant } from '../types.js';

const request = { conversationId: 'source', targetConversationId: 'target', deliveryId: 'mobile-send-1', messageIds: ['message-1'] };
const grant: DeviceConnectionGrant = {
  issuer: 'memeloop-cloud',
  accountId: 'account',
  subjectPeerId: 'phone',
  allowedPeerIds: ['existing-host'],
  protocols: ['/memeloop/rpc/2.0.0'],
  rpcMethodScope: { mode: 'all' },
  conversationScope: { mode: 'all' },
  definitionScope: { mode: 'all' },
  issuedAt: 1,
  expiresAt: 600001,
  signature: 'verified-by-existing-transport',
};

async function fixture(overrides: Partial<AgentRuntimeDeviceRpcHandlerOptions> = {}) {
  const inbox = createInboxFixture();
  await inbox.addSource('message-1', 'Hello from source');
  const send = vi.fn(input => inbox.inbox.send(input));
  const search = vi.fn(async () => [{ conversationId: 'source', title: 'Source' }, { conversationId: 'target', title: 'Target' }]);
  const handler = createAgentRuntimeDeviceRpcHandler({
    runtime: { createAgent: vi.fn(), continueConversation: vi.fn(), sendMessage: vi.fn(), getRunStatus: vi.fn(), cancelRun: vi.fn() },
    storage: inbox.storage as AgentRuntimeRpcStorage,
    scheduledTaskHandler: vi.fn(),
    conversationInbox: { send, search },
    ...overrides,
  });
  const sendRpc = vi.fn(async (_peerId, method, parameters, options) => handler({ remotePeerId: 'phone', method, parameters, ...options }));
  const client = (presentedGrant: DeviceConnectionGrant | undefined = grant) => createAgentDeviceRpcClient({ peerId: 'existing-host', sendRpc, presentedGrant });
  return { ...inbox, handler, send, search, sendRpc, client };
}

it('routes retries to the selected authenticated host and persists exactly one delivery', async () => {
  const f = await fixture();
  const client = f.client();
  expect(await client.searchMentionableConversations({ conversationId: 'source', query: '', limit: 2 })).toEqual({
    conversationId: 'source',
    items: [{ conversationId: 'target', title: 'Target' }],
  });
  const first = await client.sendConversationInbox(request);
  expect(await client.sendConversationInbox(request)).toEqual(first);
  expect(first).toEqual({ conversationId: 'source', targetConversationId: 'target', deliveryId: 'mobile-send-1' });
  expect((await f.inbox.freeze({ conversationId: 'target', batchId: 'first' })).deliveries).toHaveLength(1);
  expect((await f.inbox.freeze({ conversationId: 'target', batchId: 'next' })).deliveries).toHaveLength(0);
  expect(f.sendRpc.mock.calls.every(call => call[0] === 'existing-host' && call[3].presentedGrant === grant)).toBe(true);
  await expect(client.sendConversationInbox({ ...request, messageIds: ['another-message'] })).rejects.toThrow('conflict');
  f.database.close();
});

it('requires authentication and applies conversation and method grants to both ends', async () => {
  const f = await fixture();
  await expect(f.handler({ remotePeerId: 'phone', method: AGENT_DEVICE_RPC_METHODS.sendConversationInbox, parameters: request })).rejects.toThrow('permission_denied');
  const restricted = f.client({ ...grant, conversationScope: { mode: 'ids', ids: ['source'] } });
  expect((await restricted.searchMentionableConversations({ conversationId: 'source', query: '' })).items).toEqual([]);
  await expect(restricted.sendConversationInbox(request)).rejects.toThrow('permission_denied');
  const readOnly = f.client({ ...grant, rpcMethodScope: { mode: 'ids', ids: [AGENT_DEVICE_RPC_METHODS.searchMentionableConversations] } });
  await expect(readOnly.sendConversationInbox(request)).rejects.toThrow('permission_denied');
  await expect(f.client({ ...grant, conversationScope: { mode: 'ids', ids: ['target'] } }).sendConversationInbox(request)).rejects.toThrow('permission_denied');
  expect(f.send).not.toHaveBeenCalled();
  f.database.close();
});

it('filters candidates through host authorization and durable definition scope', async () => {
  const authorize = vi.fn(async input => input.conversationId !== 'target');
  const f = await fixture({ authorize });
  expect((await f.client().searchMentionableConversations({ conversationId: 'source', query: '' })).items).toEqual([]);
  await expect(f.client().sendConversationInbox(request)).rejects.toThrow('permission_denied');
  expect(f.send).not.toHaveBeenCalled();
  expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'source', definitionId: 'test-agent' }));
  f.database.close();
});

it('keeps existing clients working when the optional inbox host is absent and propagates old-peer errors', async () => {
  const f = await fixture({ conversationInbox: undefined });
  expect((await f.client().getConversationMeta({ conversationId: 'source' })).meta?.conversationId).toBe('source');
  await expect(f.client().sendConversationInbox(request)).rejects.toThrow('conversation_inbox_host_unavailable');
  const sendRpc = vi.fn(async () => {
    throw new Error('rpc_method_not_found:memeloop.chat.sendConversationInbox');
  });
  const old = createAgentDeviceRpcClient({ peerId: 'old-host', sendRpc });
  await expect(old.sendConversationInbox(request)).rejects.toThrow('rpc_method_not_found');
  expect(sendRpc).toHaveBeenCalledTimes(1);
  f.database.close();
});

it('rejects malformed requests and uncorrelated remote acknowledgements', async () => {
  expect(() => {
    assertAgentDeviceRpcRequest(AGENT_DEVICE_RPC_METHODS.sendConversationInbox, { ...request, messageIds: [] });
  }).toThrow();
  expect(() => {
    assertAgentDeviceRpcRequest(AGENT_DEVICE_RPC_METHODS.sendConversationInbox, { ...request, accountId: 'other-user' });
  }).toThrow();
  expect(() => {
    assertAgentDeviceRpcRequest(AGENT_DEVICE_RPC_METHODS.searchMentionableConversations, { conversationId: 'source', query: '', limit: 21 });
  }).toThrow();
  const client = createAgentDeviceRpcClient({
    peerId: 'host',
    sendRpc: async () => ({ conversationId: 'source', targetConversationId: 'wrong-target', deliveryId: request.deliveryId }),
  });
  await expect(client.sendConversationInbox(request)).rejects.toThrow();
});

it('authorizes every mention recipient before persisting and never runs the source model', async () => {
  const deliver = vi.fn(async () => undefined);
  const sendMessage = vi.fn();
  const f = await fixture({
    runtime: { createAgent: vi.fn(), continueConversation: vi.fn(), sendMessage, getRunStatus: vi.fn(), cancelRun: vi.fn() },
    conversationInbox: { deliver, send: vi.fn(), search: vi.fn() },
  });
  const input = { conversationId: 'source', requestId: 'mention-1', recipientConversationIds: ['target'], text: 'Hello from mobile' };
  try {
    expect(await f.client().deliverConversationMention(input)).toEqual({ conversationId: 'source', requestId: 'mention-1' });
    expect(deliver).toHaveBeenCalledWith({ sourceConversationId: 'source', requestId: 'mention-1', recipientConversationIds: ['target'], text: 'Hello from mobile' });
    deliver.mockClear();
    await expect(f.client({ ...grant, conversationScope: { mode: 'ids', ids: ['source'] } }).deliverConversationMention(input)).rejects.toThrow('permission_denied');
    await expect(f.client().deliverConversationMention({ ...input, recipientConversationIds: ['target', 'missing'] })).rejects.toThrow();
    expect(deliver).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
    await expect(f.client().deliverConversationMention({ ...input, text: '' })).rejects.toThrow();
    await expect(f.client().deliverConversationMention({ ...input, text: '日'.repeat(6000) })).rejects.toThrow();
    expect(deliver).not.toHaveBeenCalled();
  } finally {
    f.database.close();
  }
});
