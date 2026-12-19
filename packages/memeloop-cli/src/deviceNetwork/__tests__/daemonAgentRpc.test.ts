import { AGENT_DEVICE_RPC_METHODS, createAgentDeviceRpcClient, LocalTrustDeviceAuthorizer } from 'memeloop';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createNodeRuntime } from '../../runtime/nodeRuntime.js';
import { SQLiteAgentStorage } from '../../storage/sqliteStorage.js';
import { createDaemonAgentRpcHandler } from '../daemonAgentRpc.js';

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
  async function setup() {
    const storage = new SQLiteAgentStorage({ filename: ':memory:' });
    const chat = vi.fn();
    const node = await createNodeRuntime({
      storage,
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
          systemPrompt: 'private prompt',
          tools: [],
          version: '1',
          loopId: 'agent-tool-loop',
          scriptReference: { kind: 'source', source },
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
    return { node, handler, client, conversationId, chat };
  }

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
    await expect(handler({ ...query, parameters: { conversationId, scriptReference: { kind: 'source', source } } })).rejects.toThrow();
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
