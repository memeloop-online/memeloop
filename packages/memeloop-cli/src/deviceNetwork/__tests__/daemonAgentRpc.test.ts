import { AGENT_DEVICE_RPC_METHODS, LocalTrustDeviceAuthorizer } from 'memeloop';
import { describe, expect, it, vi } from 'vitest';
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
  it('uses only the paired target’s configured workflow and returns only public capabilities', async () => {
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
    try {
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
      await expect(handler(query)).resolves.toStrictEqual({ goal: true, sendModes, defaultSendMode: 'interrupt' });
      expect(admit).toHaveBeenCalledWith(expect.objectContaining({ reference: expect.objectContaining({ source }) }));
      expect(chat).not.toHaveBeenCalled();
    } finally {
      await node.stop();
      storage.close();
    }
  });
});
