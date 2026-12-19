import {
  type AgentFrameworkContext,
  type AgentRuntimeDeviceRpcHandlerOptions,
  createAgentRuntimeDeviceRpcHandler,
  type DeviceAuthorizer,
  resolveAgentLoopCapabilities,
  resolveWorkflowSettings,
} from 'memeloop';
import { authorizeAgentRuntimeRpcWithDeviceAuthorizer } from './authorizer.js';

type DaemonPorts = Omit<AgentRuntimeDeviceRpcHandlerOptions, 'authorize' | 'conversationWorkflowCapabilities'>;

/** The daemon's actual RPC registration. Core authorizes agent.read and
 * resolves the conversation scope before calling the inspection port. */
export function createDaemonAgentRpcHandler(context: AgentFrameworkContext, authorizer: DeviceAuthorizer, ports: DaemonPorts) {
  return createAgentRuntimeDeviceRpcHandler({
    ...ports,
    authorize: authorizeAgentRuntimeRpcWithDeviceAuthorizer(authorizer),
    conversationWorkflowCapabilities: {
      async get(conversationId) {
        const meta = await ports.storage.getConversationMeta(conversationId);
        if (!meta?.definitionId || meta.conversationId !== conversationId || (meta.lifecycle && meta.lifecycle.state !== 'active')) {
          throw new Error('rpc_resource_not_found');
        }
        try {
          // Use the executor's current profile resolver, registry and script
          // gate. Never accept a definition or source from the requesting peer.
          const capabilities = await resolveAgentLoopCapabilities(context, { conversationId, definitionId: meta.definitionId });
          const { sendModes } = capabilities;
          const { defaultSendMode } = resolveWorkflowSettings(capabilities);
          return {
            // A script declaration alone cannot back the Wiki goal dialog.
            // Require both the runtime's goal host and the five-operation RPC client.
            goal: capabilities.goal === true && !!context.goals && !!ports.goals,
            ...(sendModes !== undefined && { sendModes }),
            ...(typeof defaultSendMode === 'string' && sendModes?.some(mode => mode.id === defaultSendMode) && { defaultSendMode }),
          };
        } catch {
          // A loader error can contain a data URL or a private local path.
          throw new Error('conversation_workflow_unavailable');
        }
      },
    },
  });
}
