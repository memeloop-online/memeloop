import {
  type AgentDefinition,
  createAgentDeviceRpcClient,
  createConversationToolsRpcHandler,
  decodePromptPreviewAuditRequest,
  type ILLMProvider,
  LocalTrustDeviceAuthorizer,
  ProviderRegistry,
  type TrustedDeviceRecord,
} from 'memeloop';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createNodeRuntime, type NodeRuntimeOptions } from '../../runtime/nodeRuntime.js';
import { trustClassForWorkerMode, type WorkerMode } from '../../runtime/workerMode.js';
import { SQLiteAgentStorage } from '../../storage/sqliteStorage.js';
import { createDaemonAgentRpcHandler, createDaemonPromptInspection } from '../daemonAgentRpc.js';

const pairedOwner: TrustedDeviceRecord = {
  peerId: 'owner',
  publicKeyMultibase: 'zPeer',
  deviceName: 'Peer',
  platform: 'desktop',
  trustMode: 'local-pairing',
  createdAt: 1,
};

async function setup(
  mode: WorkerMode = 'ordinary',
  options: Pick<NodeRuntimeOptions, 'pairedConversationTools' | 'imageTools'> & Pick<AgentDefinition, 'workflow'> = {},
) {
  const storage = new SQLiteAgentStorage({ filename: ':memory:' });
  const chat = vi.fn<ILLMProvider['chat']>(async function*() {
    yield { type: 'text-delta', id: 'reply', text: 'Finished' };
    yield { type: 'finish', finishReason: 'stop' };
  });
  const provider = { name: 'test', chat };
  const registry = new ProviderRegistry();
  registry.register({ ownerId: 'test', kind: 'host' }, provider, {
    models: [{ modelId: 'model', wireModelId: 'test-wire', apiMode: 'chat-completions' }],
  });
  const inspection = createDaemonPromptInspection(mode, () => node);
  const node = await createNodeRuntime({
    storage,
    localNodeId: 'cli',
    trustClass: trustClassForWorkerMode(mode),
    onModelRequest: inspection?.capture,
    pairedConversationTools: options.pairedConversationTools,
    imageTools: options.imageTools,
    llmProvider: provider,
    providerRegistry: registry,
    includeVscodeCli: false,
    workloadExecution: { enabled: false },
    modelEndpointRegistration: { enabled: false },
    projectMemory: 'Private project context',
    config: {
      defaultModelConfig: { providerId: 'test', modelId: 'model' },
      agents: [{
        id: 'assistant',
        name: 'Assistant',
        description: 'Test assistant',
        contributions: { prompts: [{ id: 'system', role: 'system', text: 'Original policy' }] },
        ...(options.workflow && { workflow: options.workflow }),
      }],
    },
  });
  onTestFinished(async () => {
    await node.stop();
    inspection?.dispose();
    storage.close();
  });
  const authorizer = new LocalTrustDeviceAuthorizer({ trustedDevices: [pairedOwner] });
  const handler = createDaemonAgentRpcHandler(node.context, authorizer, {
    runtime: node.runtime,
    storage,
    localNodeId: 'cli',
    promptPreview: inspection?.promptPreview,
    scheduledTaskHandler: vi.fn(),
  });
  const client = (remotePeerId: string) =>
    createAgentDeviceRpcClient({
      peerId: 'cli',
      sendRpc: (_peer, method, parameters) => handler({ remotePeerId, method, parameters }),
    });
  const { conversationId } = await node.runtime.createAgent({ definitionId: 'assistant', conversationId: 'chat' });
  const last = { conversationId, requestId: 'inspect-recent', source: 'last-request' as const };
  const send = async (message: string) => {
    const { runId } = await node.runtime.sendMessage({ conversationId, requestPeerId: 'owner', message });
    await vi.waitFor(async () => {
      expect((await node.runtime.getRunStatus(runId))?.state).toBe('completed');
    }, { timeout: 5_000 });
  };
  return { node, storage, inspection, client, owner: client('owner'), conversationId, last, chat, send };
}

it('previews only the default script entry point even with optional host tools installed', async () => {
  const { node, owner, conversationId, chat, send } = await setup('ordinary', {
    workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
    imageTools: { canGenerateImage: () => false, generateImage: vi.fn(), updateAvatar: vi.fn() },
  });
  const inputText = 'First draft';
  const preview = await owner.preparePromptPreviewExecutionModelRequest({ conversationId, requestId: 'cold-preview', inputText });
  const chunk = await owner.getPromptPreviewAuditDetail({
    conversationId,
    sessionId: preview.sessionId,
    expectedRevision: preview.revision,
    target: { kind: 'request' },
    maxBytes: 128 * 1024,
  });
  expect(chunk.complete).toBe(true);
  expect(chat).not.toHaveBeenCalled();
  await send(inputText);
  const { signal: _signal, ...sent } = chat.mock.calls[0][0];
  expect(node.toolRegistry.canCallFromScript?.('conversation-set-avatar')).toBe(true);
  expect(sent.tools?.map(tool => tool.name)).toEqual(['run-tool-script']);
  expect(decodePromptPreviewAuditRequest(chunk.canonicalUtf8)).toEqual(sent);
});

it('rejects an invalid custom MJS template on cold preview just as on send', async () => {
  const source = `export const capabilities = { promptTemplate: ['toolGuides'] }; export default async function* run() {}`;
  const { owner, conversationId, chat, node } = await setup('ordinary', { workflow: { kind: 'source', source } });
  const preview = owner.preparePromptPreviewExecutionModelRequest({ conversationId, requestId: 'invalid-template', inputText: 'Hello' });
  await expect(preview).rejects.toThrow('Invalid agent workflow capabilities');
  await expect(node.runtime.sendMessage({ conversationId, message: 'Hello' })).rejects.toThrow('Invalid agent workflow capabilities');
  expect(chat).not.toHaveBeenCalled();
});

it('inspects the exact last sent request, not a later live draft, through the authorized CLI RPC', async () => {
  const { node, client, owner, conversationId, last, chat, send } = await setup();
  await expect(owner.preparePromptPreviewExecutionModelRequest(last)).rejects.toThrow('prompt_preview_last_request_unavailable');
  await send('First');
  await send('Latest request');
  await expect(client('stranger').preparePromptPreviewExecutionModelRequest(last)).rejects.toThrow('rpc_permission_denied');
  await expect(owner.preparePromptPreviewExecutionModelRequest({ ...last, inputText: 'draft' })).rejects.toThrow();
  const live = await owner.preparePromptPreviewExecutionModelRequest({ conversationId, requestId: 'live-draft', inputText: 'Not sent' });
  expect(live.initialPage.items.at(-1)?.source).toBe('preview-input');
  const previous = await owner.preparePromptPreviewExecutionModelRequest(last);
  expect(previous.route.wireModelId).toBe('test-wire');
  expect(previous.initialPage.items.at(-1)?.source).toBe('conversation-message');
  expect(chat).toHaveBeenCalledTimes(2);
  const session = { conversationId, sessionId: previous.sessionId, expectedRevision: previous.revision };
  const detail = { ...session, target: { kind: 'request' as const }, maxBytes: 128 * 1024 };
  const chunk = await owner.getPromptPreviewAuditDetail(detail);
  expect(chunk.complete).toBe(true);
  const { signal: _signal, ...sent } = chat.mock.calls[1][0];
  expect(decodePromptPreviewAuditRequest(chunk.canonicalUtf8)).toEqual(sent);
  await node.runtime.createAgent({ definitionId: 'assistant', conversationId: 'other' });
  await expect(owner.getPromptPreviewAuditDetail({ ...detail, conversationId: 'other' })).rejects.toThrow('rpc_resource_not_found');
  await expect(client('stranger').getPromptPreviewAuditDetail(detail)).rejects.toThrow('rpc_permission_denied');
  await owner.releasePromptPreviewAuditSession(session);
  await expect(owner.getPromptPreviewAuditDetail(detail)).rejects.toThrow('prompt_preview_session_missing');
});

it('captures the paired hook continuation as sent to the provider and forgets both the request and its handle', async () => {
  const point = 'agent.beforeTurnEnd@1';
  const prompt = 'Check the outcome once.';
  const invokeHook = vi.fn(async () => ({ kind: 'value', value: { action: 'continue', prompt } }));
  const handle = createConversationToolsRpcHandler({
    authorize: context => context.remotePeerId === 'cli' && context.conversationId === 'chat',
    list: async () => [],
    execute: vi.fn(),
    listHooks: async () => [{ title: 'Review', point, revision: 'v1' }],
    invokeHook,
  });
  const { storage, owner, inspection, conversationId, last, chat, send } = await setup('ordinary', {
    pairedConversationTools: {
      getTrustedDevice: id => id === pairedOwner.peerId ? pairedOwner : undefined,
      sendRpc: (_peer, method, parameters, options) => handle({ remotePeerId: 'cli', method, parameters, signal: options?.signal }),
    },
  });
  await send('Review the outcome');
  expect(invokeHook).toHaveBeenCalledOnce();
  expect(chat).toHaveBeenCalledTimes(2);
  const history = await storage.getFullContentMessagePage(conversationId, { limit: 16, maxBytes: 128 * 1024 });
  if (history.reset) throw new Error('Unexpected history reset');
  const users = history.items.filter(message => message.role === 'user');
  expect(users).toHaveLength(1);
  const steps = history.items.filter(message => message.metadata?.workflowInput === point);
  expect(steps).toMatchObject([{ role: 'agent', turnId: users[0].turnId, content: prompt }]);
  expect(steps[0].hidden).not.toBe(true);
  const { signal: _signal, ...sent } = chat.mock.calls[1][0];
  expect(sent.messages.at(-1)).toStrictEqual({ role: 'user', content: prompt });
  const audit = await owner.preparePromptPreviewExecutionModelRequest(last);
  const detail = { conversationId, sessionId: audit.sessionId, expectedRevision: audit.revision, target: { kind: 'request' as const }, maxBytes: 128 * 1024 };
  const chunk = await owner.getPromptPreviewAuditDetail(detail);
  expect(chunk.complete).toBe(true);
  expect(decodePromptPreviewAuditRequest(chunk.canonicalUtf8)).toEqual(sent);

  inspection!.forget(conversationId);
  await expect(owner.preparePromptPreviewExecutionModelRequest(last)).rejects.toThrow('prompt_preview_last_request_unavailable');
  await expect(owner.getPromptPreviewAuditDetail(detail)).rejects.toThrow('prompt_preview_session_missing');
});

it.each(['trash', 'purged'] as const)('denies new and retained access after %s even before an inactive notification', async state => {
  const { owner, storage, conversationId, last, send } = await setup();
  await send('Private text');
  const previous = await owner.preparePromptPreviewExecutionModelRequest(last);
  const session = { conversationId, sessionId: previous.sessionId, expectedRevision: previous.revision };
  const at = Date.now();
  await storage.appendLocalEvent({
    kind: 'metadataPatch',
    eventId: `state-${state}`,
    conversationId,
    originNodeId: 'cli',
    timestamp: at,
    patch: { lifecycle: { state, at } },
  });
  await expect(owner.getPromptPreviewAuditDetail({ ...session, target: { kind: 'request' }, maxBytes: 4096 })).rejects.toThrow('rpc_resource_not_found');
  const page = { ...session, mode: 'around' as const, entryIndex: 0, limit: 1, maxBytes: 4096 };
  await expect(owner.getPromptPreviewAuditPage(page)).rejects.toThrow('prompt_preview_session_missing');
  await expect(owner.preparePromptPreviewExecutionModelRequest(last)).rejects.toThrow('rpc_resource_not_found');
  await expect(owner.preparePromptPreviewExecutionModelRequest({ conversationId, requestId: 'live-closed' })).rejects.toThrow('rpc_resource_not_found');
});

it.each(['restricted', 'quarantine'] as const)('never retains or serves prompt inspection in %s mode', async mode => {
  const { node, inspection, owner, last } = await setup(mode);
  expect(inspection).toBeUndefined();
  expect(node.context.onModelRequest).toBeUndefined();
  await expect(owner.preparePromptPreviewExecutionModelRequest(last)).rejects.toThrow('prompt_preview_not_configured');
});
