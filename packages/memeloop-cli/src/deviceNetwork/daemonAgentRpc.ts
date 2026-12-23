import {
  type AgentFrameworkContext,
  type AgentRuntimeDeviceRpcHandlerOptions,
  createAgentRuntimeDeviceRpcHandler,
  createPromptInspectionHost,
  type DeviceAuthorizer,
  LatestModelRequests,
  resolveAgentLoopCapabilities,
  resolveWorkflowSettings,
} from 'memeloop';
import { randomUUID } from 'node:crypto';
import type { WorkerMode } from '../runtime/workerMode.js';
import { authorizeAgentRuntimeRpcWithDeviceAuthorizer } from './authorizer.js';

type DaemonPorts = Omit<AgentRuntimeDeviceRpcHandlerOptions, 'authorize' | 'conversationWorkflowCapabilities'>;

/** Only an ordinary daemon owns a recent-request cache. Never return the raw cache over RPC. */
export function createDaemonPromptInspection(mode: WorkerMode, context: () => AgentFrameworkContext) {
  if (mode !== 'ordinary') return;
  const recent = new LatestModelRequests();
  let disposed = false;
  const activeContext = async (conversationId: string) => {
    if (disposed) throw new Error('rpc_resource_not_found');
    const current = context();
    const meta = await current.storage.getConversationMeta(conversationId);
    if (
      disposed || !meta?.definitionId || meta.conversationId !== conversationId ||
      !current.localNodeId || meta.executionPeerId !== current.localNodeId ||
      (meta.lifecycle && meta.lifecycle.state !== 'active')
    ) {
      forget(conversationId);
      throw new Error('rpc_resource_not_found');
    }
    return current;
  };
  const host = createPromptInspectionHost({
    context: activeContext,
    recent: {
      async get(conversationId) {
        await activeContext(conversationId);
        return recent.get(conversationId);
      },
    },
    createId: randomUUID,
  });
  function forget(conversationId: string) {
    recent.clear(conversationId);
    host.clear(conversationId);
  }
  const promptPreview: NonNullable<DaemonPorts['promptPreview']> = {
    ...host,
    // Core checks this scope on every page/detail read, even for an already issued handle.
    async getSessionConversationId(sessionId, expectedRevision) {
      const conversationId = host.getSessionConversationId(sessionId, expectedRevision);
      await activeContext(conversationId);
      return conversationId;
    },
  };
  return {
    capture: recent.capture,
    promptPreview,
    forget,
    dispose() {
      disposed = true;
      host.dispose();
      recent.clear();
    },
  };
}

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
