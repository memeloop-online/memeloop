import {
  AGENT_DEVICE_RPC_METHODS,
  agentDefinitionForRole,
  type WorkflowContext,
  type AgentRuntimeDeviceRpcHandlerOptions,
  createAgentRuntimeDeviceRpcHandler,
  createPromptInspectionHost,
  type DeviceAuthorizer,
  getBuiltinPersona,
  LatestModelRequests,
  resolveAgentLoopCapabilities,
  resolveWorkflowSettings,
} from 'memeloop';
import { createConversationArtifactProvider } from 'memeloop/device-network';
import { randomUUID } from 'node:crypto';
import type { NodeRuntimeResult } from '../runtime/nodeRuntime.js';
import type { WorkerMode } from '../runtime/workerMode.js';
import { authorizeAgentRuntimeRpcWithDeviceAuthorizer } from './authorizer.js';

type DaemonPorts = Omit<AgentRuntimeDeviceRpcHandlerOptions, 'authorize' | 'conversationWorkflowCapabilities'>;

/** Binary streams are paired-only. Apply the same read policy as the range RPC, without a cloud grant. */
export function createDaemonArtifactStream(storage: DaemonPorts['storage'], authorizer: DeviceAuthorizer) {
  const authorize = authorizeAgentRuntimeRpcWithDeviceAuthorizer(authorizer);
  return createConversationArtifactProvider(storage, (remotePeerId, conversationId, definitionId) =>
    authorize({
      remotePeerId,
      conversationId,
      definitionId,
      method: AGENT_DEVICE_RPC_METHODS.getAttachmentChunk,
      permission: 'agent.read',
      presentedGrant: undefined,
    }));
}

/** Only an ordinary daemon owns a recent-request cache. Never return the raw cache over RPC. */
export function createDaemonPromptInspection(mode: WorkerMode, executor: () => Pick<NodeRuntimeResult, 'context' | 'runtime'>) {
  if (mode !== 'ordinary') return;
  const recent = new LatestModelRequests();
  let disposed = false;
  const activeRuntime = async (conversationId: string) => {
    if (disposed) throw new Error('rpc_resource_not_found');
    const { context: current, runtime } = executor();
    const meta = await current.storage.getConversationMeta(conversationId);
    if (
      disposed || !meta?.definitionId || meta.conversationId !== conversationId ||
      !current.localNodeId || meta.executionPeerId !== current.localNodeId ||
      (meta.lifecycle && meta.lifecycle.state !== 'active')
    ) {
      forget(conversationId);
      throw new Error('rpc_resource_not_found');
    }
    return runtime;
  };
  const host = createPromptInspectionHost({
    async prepareExecutionModelRequest(input) {
      const runtime = await activeRuntime(input.conversationId);
      return runtime.preparePromptPreview(input);
    },
    recent: {
      async get(conversationId) {
        await activeRuntime(conversationId);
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
      await activeRuntime(conversationId);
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
export function createDaemonAgentRpcHandler(context: WorkflowContext, authorizer: DeviceAuthorizer, ports: DaemonPorts) {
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
          const { definitionId } = meta;
          const registered = context.loopRegistry?.getProfile(definitionId);
          const role = registered ? undefined : context.agentProfiles?.getAgentProfile(definitionId);
          const definition = registered ?? (role && agentDefinitionForRole(role)) ??
            await context.resolveAgentDefinition?.(definitionId, { conversationId }) ??
            await context.storage.getAgentDefinition(definitionId) ??
            getBuiltinPersona(definitionId);
          if (!definition) return { goal: false };
          const capabilities = await resolveAgentLoopCapabilities(context, { conversationId, definitionId }, definition);
          const { sendModes } = capabilities;
          const deviceSettings = await context.getWorkflowSettings?.(definition);
          const personaSettings = definition.contributions?.settings;
          const { defaultSendMode } = resolveWorkflowSettings(capabilities, deviceSettings, personaSettings);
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
