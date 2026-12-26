import { AGENT_DEVICE_RPC_METHODS, createAgentDeviceRpcClient, LocalTrustDeviceAuthorizer } from 'memeloop';
import { createHash } from 'node:crypto';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createNodeRuntime } from '../../runtime/nodeRuntime.js';
import { SQLiteAgentStorage } from '../../storage/sqliteStorage.js';
import { createDaemonAgentRpcHandler, createDaemonArtifactStream } from '../daemonAgentRpc.js';

const sendModes = [
  { id: 'queue', label: 'Queue', delivery: 'queue' },
  { id: 'interrupt', label: 'Interrupt', delivery: 'interrupt' },
];
const source = `
  export const capabilities = {
    goal: true,
    goalPolicy: { systemPrompt: 'private policy' },
    sendModes: ${JSON.stringify(sendModes)},
    settings: {
      defaultSendMode: { type: 'select', label: 'Default', default: 'interrupt' },
      privateSetting: { type: 'boolean', label: 'Internal', default: true }
    }
  };
  export default async function* run() { throw new Error('must not execute the loop'); }
`;

describe('CLI daemon workflow inspection RPC', () => {
  async function setup(personaMode?: string, deviceMode?: string) {
    const storage = new SQLiteAgentStorage({ filename: ':memory:' });
    const chat = vi.fn();
    const getWorkflowSettings = vi.fn(async (): Promise<Record<string, string>> => deviceMode ? { defaultSendMode: deviceMode } : {});
    const node = await createNodeRuntime({
      storage,
      getWorkflowSettings,
      localNodeId: 'cli',
      projectMemory: 'test',
      includeVscodeCli: false,
      workloadExecution: { enabled: false },
      modelEndpointRegistration: { enabled: false },
      llmProvider: { name: 'unused', chat },
      config: {
        providers: [],
        agents: [{
          id: 'custom',
          name: 'Custom',
          description: 'Test',
          contributions: {
            prompts: [{ id: 'system', role: 'system', text: 'private prompt' }],
            ...(personaMode && { settings: { defaultSendMode: personaMode } }),
          },
          workflowInputs: { note: 'host only' },
          toolPolicy: { disabledTools: ['file.read'] },
          workflow: { kind: 'source', source },
        }],
      },
    });
    onTestFinished(async () => {
      await node.stop();
      storage.close();
    });
    const { conversationId } = await node.runtime.createAgent({ definitionId: 'custom', conversationId: 'chat' });
    const authorizer = new LocalTrustDeviceAuthorizer({
      trustedDevices: [{
        peerId: 'owner',
        publicKeyMultibase: 'zPublicKey',
        deviceName: 'Peer',
        platform: 'desktop',
        trustMode: 'local-pairing',
        createdAt: 1,
      }],
    });
    const handler = createDaemonAgentRpcHandler(node.context, authorizer, {
      runtime: node.runtime,
      storage,
      getAgentDefinitions: () => node.agentDefinitions,
      localNodeId: 'cli',
      scheduledTaskHandler: vi.fn(),
    });
    const client = (remotePeerId: string) =>
      createAgentDeviceRpcClient({
        peerId: 'cli',
        sendRpc: (_peerId, method, parameters) => handler({ remotePeerId, method, parameters }),
      });
    return { node, handler, client, conversationId, chat, authorizer, storage, getWorkflowSettings };
  }

  it('lists public identities without disclosing prompts, workflow code or host bindings', async () => {
    const { client, node, storage, conversationId, chat } = await setup('interrupt');
    const owner = client('owner');
    await expect(client('stranger').getDefinitions()).rejects.toThrow('rpc_permission_denied');
    await expect(owner.getDefinitions()).resolves.toStrictEqual({
      definitions: node.agentDefinitions.map(({ id, name, description }) => ({ id, name, description })),
    });
    await storage.appendLocalEvent({
      kind: 'metadataPatch', conversationId, eventId: 'mode', originNodeId: 'cli', timestamp: Date.now(),
      patch: { instanceDelta: { contributions: { settings: { defaultSendMode: 'queue' } } } },
    });
    await expect(owner.getConversationWorkflowCapabilities({ conversationId })).resolves.toStrictEqual({
      goal: false, sendModes, defaultSendMode: 'queue',
    });
    expect((await storage.getAgentDefinition('custom'))?.contributions?.settings).toEqual({ defaultSendMode: 'interrupt' });
    expect(chat).not.toHaveBeenCalled();
  });

  it('resolves a registered role without exporting role metadata or dropping its tool restrictions', async () => {
    const { node, client, chat, getWorkflowSettings } = await setup();
    const role = node.context.agentProfiles!.getAgentProfile('memeloop:plan')!;
    const { conversationId } = await node.runtime.createAgent({ definitionId: role.id, conversationId: 'review' });
    const inspect = (peer: string) => client(peer).getConversationWorkflowCapabilities({ conversationId });
    getWorkflowSettings.mockClear();
    await expect(inspect('stranger')).rejects.toThrow('rpc_permission_denied');
    expect(getWorkflowSettings).not.toHaveBeenCalled();
    await expect(inspect('owner')).resolves.toMatchObject({ goal: false });
    expect(getWorkflowSettings).toHaveBeenCalledWith(expect.objectContaining({
      id: role.id, contributions: role.contributions, permissions: role.permissions,
    }));
    expect(getWorkflowSettings).not.toHaveBeenCalledWith(expect.objectContaining({ type: role.type }));
    expect(node.context.agentToolLoop?.toolPermissions?.perAgent?.[role.id]).toMatchObject({ default: 'deny' });
    expect(chat).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, 'queue', 'queue'],
    ['queue', 'interrupt', 'queue'],
    ['obsolete', 'queue', 'queue'],
  ])('resolves effective Persona mode %s over device mode %s', async (personaMode, deviceMode, expected) => {
    const { client, conversationId, getWorkflowSettings } = await setup(personaMode, deviceMode);
    await expect(client('owner').getConversationWorkflowCapabilities({ conversationId })).resolves.toStrictEqual({
      goal: false,
      sendModes,
      defaultSendMode: expected,
    });
    expect(getWorkflowSettings).toHaveBeenCalledWith(expect.objectContaining({ id: 'custom' }));
  });

  it('serves only referenced binary ranges to the same peers as getAttachmentChunk', async () => {
    const { storage, authorizer, client, conversationId, node } = await setup();
    const bytes = Uint8Array.of(0, 255, 128, 13, 10, 0, 42);
    const contentHash = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const attachment = { contentHash, filename: 'sample.bin', size: bytes.length, mimeType: 'application/octet-stream' };
    await storage.saveAttachment(attachment, bytes);
    await storage.appendLocalEvent({
      kind: 'message',
      eventId: 'file',
      conversationId,
      originNodeId: 'cli',
      timestamp: Date.now(),
      message: {
        messageId: 'file',
        turnId: 'turn',
        role: 'assistant',
        content: 'File',
        parts: [{ type: 'attachment', attachment }],
      },
    });
    await node.runtime.createAgent({ definitionId: 'custom', conversationId: 'other' });
    const provider = createDaemonArtifactStream(storage, authorizer);
    const read = vi.spyOn(storage, 'readAttachmentRange');
    const request = { remotePeerId: 'owner', sessionId: conversationId, artifactId: contentHash, offset: 2, signal: new AbortController().signal };
    const rpc = { conversationId, contentHash, offset: request.offset };
    await expect(client('stranger').getAttachmentChunk(rpc)).rejects.toThrow('rpc_permission_denied');
    await expect(provider({ ...request, remotePeerId: 'stranger' })).resolves.toBeUndefined();
    await expect(provider({ ...request, sessionId: 'missing' })).resolves.toBeUndefined();
    await expect(provider({ ...request, sessionId: 'other' })).rejects.toThrow('rpc_resource_not_found');
    const result = await provider(request);
    expect(result?.byteLength).toBe(bytes.length);
    expect(read).not.toHaveBeenCalled();
    const chunks: Uint8Array[] = [];
    for await (const chunk of result!.source) chunks.push(chunk);
    const expected = Buffer.from(bytes.subarray(request.offset));
    expect(Buffer.concat(chunks)).toEqual(expected);
    await expect(client('owner').getAttachmentChunk(rpc)).resolves.toMatchObject({ found: true, data: expected.toString('base64') });
  });

  it('uses only the paired target’s configured workflow and returns only public capabilities', async () => {
    const { node, handler, conversationId, chat } = await setup();
    const query = {
      method: AGENT_DEVICE_RPC_METHODS.getConversationWorkflowCapabilities,
      remotePeerId: 'owner',
      parameters: { conversationId },
    };
    const gate = node.context.loopScriptPolicy?.scriptLoadGate;
    if (!gate) throw new Error('Expected the CLI script load gate');
    const admit = vi.spyOn(gate, 'admitScriptLoad');
    await expect(handler({ ...query, remotePeerId: 'stranger' })).rejects.toThrow('rpc_permission_denied');
    await expect(handler({ ...query, parameters: { conversationId: 'missing' } })).rejects.toThrow('rpc_resource_not_found');
    await expect(handler({ ...query, parameters: { conversationId, workflow: { kind: 'source', source } } })).rejects.toThrow();
    expect(admit).not.toHaveBeenCalled();

    admit.mockResolvedValueOnce({ allowed: false, reason: 'private local path' });
    await expect(handler(query)).rejects.toThrow(/^conversation_workflow_unavailable$/);
    await expect(handler(query)).resolves.toStrictEqual({ goal: false, sendModes, defaultSendMode: 'interrupt' });
    expect(admit).toHaveBeenCalledWith(expect.objectContaining({ reference: expect.objectContaining({ source }) }));
    expect(chat).not.toHaveBeenCalled();
  });

  it('hides declared goals without a durable host and authorizes all five Wiki operations before dispatch', async () => {
    const { client, conversationId, chat } = await setup();
    const owner = client('owner');
    await expect(owner.getConversationWorkflowCapabilities({ conversationId })).resolves.toMatchObject({ goal: false });
    const start = { conversationId, definitionId: 'custom', objective: 'test' };
    const mutation = { conversationId, expectedRevision: 1 };
    await expect(owner.goals.start({ ...start, definitionId: 'other' })).rejects.toThrow('rpc_resource_not_found');
    for (const [peer, error] of [['stranger', 'rpc_permission_denied'], ['owner', 'goal_host_unavailable']] as const) {
      const { goals } = client(peer);
      await expect(goals.get(conversationId)).rejects.toThrow(error);
      await expect(goals.start(start)).rejects.toThrow(error);
      await expect(goals.pause(mutation)).rejects.toThrow(error);
      await expect(goals.resume(mutation)).rejects.toThrow(error);
      await expect(goals.complete({ ...mutation, evidence: 'done' })).rejects.toThrow(error);
    }
    expect(chat).not.toHaveBeenCalled();
  });
});
