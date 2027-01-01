import type { ConversationEditingPort } from '../agent-management/conversationEditing.js';
import type { ConversationInboxSend } from '../agent-management/conversationInbox.js';
import type { GoalClient } from '../agent-management/goal.js';
import { type AgentDefinition, sameModelSelection } from '../agent/types.js';
import type { ChatMessage, ConversationMessageEvent, ConversationTombstoneEvent } from '../conversation/index.js';
import { decodeBase64, encodeBase64 } from '../encoding/base64.js';
import { canonicalJsonBytes } from '../encoding/canonicalJson.js';
import { validateAgentDefinition } from '../loopAPI/registry.js';
import type { MemeLoopRunStatus, MemeLoopRuntime } from '../runtime.js';
import {
  assertConversationFullContentMessagePage,
  assertConversationMessagePage,
  boundConversationMessageProjectionForList,
  readConversationMessageWindowAround,
} from '../storage/conversationPaging.js';
import type {
  ConversationFullContentMessagePageSuccess,
  ConversationMessageCursor,
  ConversationMessagePageSuccess,
  GetConversationMessageWindowAroundOptions,
  GetFullContentMessagePageOptions,
  GetMessagePageOptions,
} from '../storage/ports.js';
import type { ImageToolHost } from '../tools/builtins/imageTools.js';
import type { FullAgentStorage } from '../types.js';
import {
  AGENT_DEVICE_RPC_LIMITS,
  AGENT_DEVICE_RPC_METHODS,
  type AgentDeviceRpcContract,
  type AgentDeviceRpcDeleteTurnRequest,
  type AgentDeviceRpcGetAttachmentChunkRequest,
  type AgentDeviceRpcGetConversationMetaRequest,
  type AgentDeviceRpcGetMessageDetailRequest,
  type AgentDeviceRpcGetMessagePageRequest,
  type AgentDeviceRpcGetRunStatusRequest,
  type AgentDeviceRpcGetTurnDetailRequest,
  type AgentDeviceRpcGrantResources,
  type AgentDeviceRpcListTurnsRequest,
  type AgentDeviceRpcMethod,
  type AgentDeviceRpcPullAgentRunLogRequest,
  type AgentDeviceRpcRequest,
  type AgentDeviceRpcRetryTurnRequest,
  type AgentDeviceRpcRunTurnRequest,
  type AgentDeviceRpcSendRequest,
  assertAgentDeviceRpcRequest,
  assertAgentDeviceRpcRequestEnvelope,
  assertAgentDeviceRpcResponseCorrelation,
  getAgentDeviceRpcGrantResources,
  isAgentDeviceRpcMethod,
  parseAgentDeviceRpcResponse,
} from './agentDeviceRpc.js';
import type { AgentPromptInspectionHost, ConversationModelParametersHost, ConversationWorkflowCapabilitiesHost } from './agentInspectionRpc.js';
import { encodePromptPreviewRpcDetail } from './agentInspectionRpc.js';
import { projectRpcConversation } from './agentRpcConversation.js';
import {
  type AgentRuntimeRpcCollectionQueryContext,
  type AgentRuntimeRpcReadContext,
  type AgentRuntimeRpcScopedReadContext,
  createAgentRuntimeRpcReaders,
} from './agentRuntimeRpcProjectionStore.js';
import {
  type AttachmentUploadStore,
  type BeginAttachmentUploadRequest,
  type CommitAttachmentUploadRequest,
  decodeAttachmentUploadChunkRequest,
  type DecodedAttachmentUploadChunkRequest,
  verifyAttachmentUploadChunkIntegrity,
} from './attachmentUpload.js';
import type { BackgroundTaskRpcHost, BackgroundTaskRpcRequest } from './backgroundTaskRpc.js';
import { backgroundTaskRpcContext, dispatchBackgroundTaskRpc } from './backgroundTaskRpcHandler.js';
import { deviceConnectionGrantAllowsRpc } from './deviceGrantMessages.js';
import { readConversationAttachmentChunk } from './ensureLocalAttachment.js';
import {
  assertScheduledTaskRpcResponseOrigin,
  type ScheduledTaskRpcHandlerInput,
  type ScheduledTaskRpcValidatedHandler,
  type ScheduledTaskRpcValidatedHandlerInput,
} from './scheduledTaskRpc.js';
import type { SharedModelAccount } from './sharedModelDirectory.js';
import type { DeviceConnectionGrantStringScope, DeviceRpcHandler } from './types.js';

export interface AgentRuntimeRpcDefinitionQueryContext extends AgentRuntimeRpcReadContext {
  allowedDefinitionIds?: readonly string[];
  scopeKey: string;
}

/** Bounded readers required by the complete remote Agent/chat RPC surface. */
export interface AgentRuntimeRpcStorage extends FullAgentStorage {
  getMessagePage: NonNullable<FullAgentStorage['getMessagePage']>;
  getMessageIdentity: NonNullable<FullAgentStorage['getMessageIdentity']>;
  readMessageDetailRange: NonNullable<FullAgentStorage['readMessageDetailRange']>;
  getMessageWindowAround: NonNullable<FullAgentStorage['getMessageWindowAround']>;
  getConversationTimelinePage: NonNullable<FullAgentStorage['getConversationTimelinePage']>;
  readAttachmentRange: NonNullable<FullAgentStorage['readAttachmentRange']>;
}

export interface AgentRuntimeRpcRetryTurnResult {
  handle: Awaited<ReturnType<MemeLoopRuntime['sendMessage']>>;
  tombstone: ConversationTombstoneEvent;
  userEvent: ConversationMessageEvent;
}

export interface AgentRuntimeDeviceRpcHandlerOptions {
  runtime:
    & Pick<MemeLoopRuntime, 'createAgent' | 'sendMessage' | 'continueConversation' | 'getRunStatus' | 'cancelRun'>
    & Partial<Pick<MemeLoopRuntime, 'getConversationToolGroups'>>;
  storage: AgentRuntimeRpcStorage;
  /** Existing durable edit store; fork publication must be atomic and idempotent. */
  conversationEditing?: ConversationEditingPort;
  imageTools?: Pick<ImageToolHost, 'uploadAvatar'>;
  /** The authenticated host's existing inbox and bounded conversation search; never a separate mobile queue. */
  conversationInbox?: {
    deliver?(input: { requestId: string; sourceConversationId: string; recipientConversationIds: readonly string[]; text: string }): Promise<void>;
    send(input: ConversationInboxSend): Promise<unknown>;
    search(input: { conversationId: string; query: string; limit: number; signal?: AbortSignal }): Promise<{ conversationId: string; title: string }[]>;
  };
  promptPreview?: AgentPromptInspectionHost;
  conversationModelParameters?: ConversationModelParametersHost;
  conversationWorkflowCapabilities?: ConversationWorkflowCapabilitiesHost;
  goals?: GoalClient;
  /** Optional, independent of the legacy clock/schedule port. Requires the authenticated localNodeId. */
  backgroundTasks?: BackgroundTaskRpcHost;
  /** Read the configured stable main conversation identity, never a recency query. */
  getMainConversationId?: () => Promise<string | null>;
  /** Persist an explicit user choice of an existing conversation. */
  setMainConversationId?: (conversationId: string) => Promise<void>;
  /** Typed durable schedule handler, including execution-node target checks. */
  scheduledTaskHandler: ((input: ScheduledTaskRpcHandlerInput) => Promise<unknown>) & {
    dispatchValidatedRequest?: ScheduledTaskRpcValidatedHandler;
  };
  attachmentUploadStore?: AttachmentUploadStore;
  /** Atomic old-turn tombstone + new user event + durable run acceptance. */
  retryTurn?: (
    request: AgentDeviceRpcRetryTurnRequest,
    requestPeerId: string,
  ) => Promise<AgentRuntimeRpcRetryTurnResult>;
  /** Apply `allowedDefinitionIds` before reading definition payloads. */
  getAgentDefinitions?: (
    context: AgentRuntimeRpcDefinitionQueryContext,
  ) => AgentDefinition[] | Promise<AgentDefinition[]>;
  /** Use listExecutionModelAccounts to enforce the live local pairing and local sharing policy. */
  listExecutionModels?: (remotePeerId: string, signal?: AbortSignal) => Promise<SharedModelAccount[]>;
  localNodeId?: string;
  /**
   * Explicit opt-in for an in-process handler that can never receive an
   * untrusted remote request. Network hosts must provide a verified grant or
   * an `authorize` callback instead.
   */
  trustedLocalOnly?: boolean;
  /** Optional host policy layered on top of the authenticated RPC v2 peer/grant check. */
  authorize?: (request: AgentRuntimeRpcAuthorizationRequest) => boolean | Promise<boolean>;
}

const AGENT_RUN_LOG_CONTENT_MAX_BYTES = 32 * 1024;
const RPC_MESSAGE_PROJECTION_MAX_BYTES = 128 * 1024;
const RPC_DETAIL_CHUNK_BYTES = 256 * 1024;

export type AgentRuntimeRpcPermission = 'agent.read' | 'agent.execute' | 'agent.cancel';

export interface AgentRuntimeRpcAuthorizationRequest {
  remotePeerId: string;
  method: string;
  permission: AgentRuntimeRpcPermission;
  presentedGrant: Parameters<DeviceRpcHandler>[0]['presentedGrant'];
  conversationId?: string;
  definitionId?: string;
}

const RPC_METHOD_PERMISSION: Readonly<Record<string, AgentRuntimeRpcPermission>> = {
  [AGENT_DEVICE_RPC_METHODS.goalGet]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.goalStart]: 'agent.execute',
  [AGENT_DEVICE_RPC_METHODS.goalPause]: 'agent.cancel',
  [AGENT_DEVICE_RPC_METHODS.goalResume]: 'agent.execute',
  [AGENT_DEVICE_RPC_METHODS.goalComplete]: 'agent.execute',
  [AGENT_DEVICE_RPC_METHODS.getDefinitions]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.listExecutionModels]: 'agent.execute',
  [AGENT_DEVICE_RPC_METHODS.create]: 'agent.execute',
  [AGENT_DEVICE_RPC_METHODS.send]: 'agent.execute',
  [AGENT_DEVICE_RPC_METHODS.runTurn]: 'agent.execute',
  [AGENT_DEVICE_RPC_METHODS.continueConversation]: 'agent.execute',
  [AGENT_DEVICE_RPC_METHODS.getRunStatus]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.cancel]: 'agent.cancel',
  [AGENT_DEVICE_RPC_METHODS.deleteTurn]: 'agent.cancel',
  [AGENT_DEVICE_RPC_METHODS.retryTurn]: 'agent.execute',
  [AGENT_DEVICE_RPC_METHODS.listConversations]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.getConversationMeta]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.getMainConversation]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.setMainConversation]: 'agent.execute',
  [AGENT_DEVICE_RPC_METHODS.setConversationAvatar]: 'agent.execute',
  [AGENT_DEVICE_RPC_METHODS.deliverConversationMention]: 'agent.execute',
  [AGENT_DEVICE_RPC_METHODS.sendConversationInbox]: 'agent.execute',
  [AGENT_DEVICE_RPC_METHODS.searchMentionableConversations]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.loadConversationEditSource]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.saveConversationEditDraft]: 'agent.execute',
  [AGENT_DEVICE_RPC_METHODS.forkConversation]: 'agent.execute',
  [AGENT_DEVICE_RPC_METHODS.getConversationBranches]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.preparePromptPreviewExecutionModelRequest]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.getPromptPreviewAuditPage]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.getPromptPreviewAuditDetail]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.releasePromptPreviewAuditSession]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.cancelPromptPreview]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.getConversationWorkflowCapabilities]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.getConversationToolGroups]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.getConversationModelParameters]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.setConversationModelParameters]: 'agent.execute',
  [AGENT_DEVICE_RPC_METHODS.listTurns]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.getTurnDetail]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.getMessagePage]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.getConversationTimelinePage]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.loadAround]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.getMessageDetail]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.getAttachmentChunk]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.pullAgentRunLog]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.beginAttachmentUpload]: 'agent.execute',
  [AGENT_DEVICE_RPC_METHODS.uploadAttachmentChunk]: 'agent.execute',
  [AGENT_DEVICE_RPC_METHODS.commitAttachmentUpload]: 'agent.execute',
  [AGENT_DEVICE_RPC_METHODS.scheduleList]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.scheduleGet]: 'agent.read',
  [AGENT_DEVICE_RPC_METHODS.scheduleCreate]: 'agent.execute',
  [AGENT_DEVICE_RPC_METHODS.scheduleUpdate]: 'agent.execute',
  [AGENT_DEVICE_RPC_METHODS.scheduleDelete]: 'agent.cancel',
  [AGENT_DEVICE_RPC_METHODS.scheduleCronPreview]: 'agent.read',
};

export function createAgentRuntimeDeviceRpcHandler(options: AgentRuntimeDeviceRpcHandlerOptions): DeviceRpcHandler {
  const readers = createAgentRuntimeRpcReaders(options.storage);
  return async ({ remotePeerId, method, parameters, presentedGrant, signal }) => {
    signal?.throwIfAborted();
    if (!isAgentDeviceRpcMethod(method)) throw new Error(`rpc_method_not_found:${method}`);
    let decodedAttachmentUploadChunk: DecodedAttachmentUploadChunkRequest | undefined;
    if (method === AGENT_DEVICE_RPC_METHODS.uploadAttachmentChunk) {
      assertAgentDeviceRpcRequestEnvelope(parameters);
      decodedAttachmentUploadChunk = decodeAttachmentUploadChunkRequest(parameters);
    } else {
      assertAgentDeviceRpcRequest(method, parameters);
    }
    signal?.throwIfAborted();
    const request = parameters as AgentDeviceRpcRequest<typeof method>;
    const task = method === AGENT_DEVICE_RPC_METHODS.backgroundTask ? { ...parameters as BackgroundTaskRpcRequest } : undefined;
    const permission = task
      ? task.action === 'get' || task.action === 'list' ? 'agent.read' : task.action === 'cancel' ? 'agent.cancel' : 'agent.execute'
      : RPC_METHOD_PERMISSION[method];
    const claimedResources = getAgentDeviceRpcGrantResources(method, request);
    await authorizeRpc(options, {
      remotePeerId,
      method,
      permission,
      presentedGrant,
      conversationId: claimedResources.conversationId,
      definitionId: claimedResources.definitionId,
    }, true);
    if (method === AGENT_DEVICE_RPC_METHODS.getMainConversation) {
      const conversationId = await options.getMainConversationId?.();
      signal?.throwIfAborted();
      if (conversationId) claimedResources.conversationId = conversationId;
    }
    const durableRun = await resolveDurableRunForRequest(options, remotePeerId, claimedResources, signal, method);
    const resources = await resolveAuthorizationResources(options, method, claimedResources, durableRun, signal, task);
    await authorizeRpc(options, {
      remotePeerId,
      method,
      permission,
      presentedGrant,
      ...resources,
    });
    switch (method) {
      case AGENT_DEVICE_RPC_METHODS.backgroundTask: {
        if (!task) throw new Error('invalid_background_task_rpc');
        const context = backgroundTaskRpcContext(task, options.localNodeId, remotePeerId, presentedGrant, signal);
        signal?.throwIfAborted();
        return validatedResponse(method, await dispatchBackgroundTaskRpc(options.backgroundTasks, task, context), task);
      }
      case AGENT_DEVICE_RPC_METHODS.setConversationAvatar: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        if (!options.imageTools?.uploadAvatar) throw new Error('avatar_upload_host_unavailable');
        const { avatar } = await options.imageTools.uploadAvatar({ conversationId: request.conversationId, data: decodeBase64(request.data, { maxBytes: 2 * 1024 * 1024 }) }, {
          signal,
        });
        return validatedResponse(method, { conversationId: request.conversationId, avatar }, request);
      }
      case AGENT_DEVICE_RPC_METHODS.deliverConversationMention: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        if (!options.conversationInbox?.deliver) throw new Error('conversation_inbox_host_unavailable');
        for (const conversationId of request.recipientConversationIds) {
          await authorizeRpc(options, { remotePeerId, method, permission, presentedGrant, conversationId }, true);
          const target = await resolveAuthorizationResources(options, method, { conversationId }, undefined, signal);
          await authorizeRpc(options, { remotePeerId, method, permission, presentedGrant, ...target });
        }
        signal?.throwIfAborted();
        await options.conversationInbox.deliver({
          sourceConversationId: request.conversationId,
          requestId: request.requestId,
          recipientConversationIds: request.recipientConversationIds,
          text: request.text,
        });
        return { conversationId: request.conversationId, requestId: request.requestId };
      }
      case AGENT_DEVICE_RPC_METHODS.sendConversationInbox: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        if (!options.conversationInbox) throw new Error('conversation_inbox_host_unavailable');
        await authorizeRpc(options, { remotePeerId, method, permission, presentedGrant, conversationId: request.targetConversationId }, true);
        const target = await resolveAuthorizationResources(options, method, { conversationId: request.targetConversationId }, undefined, signal);
        await authorizeRpc(options, { remotePeerId, method, permission, presentedGrant, ...target });
        signal?.throwIfAborted();
        await options.conversationInbox.send({
          sourceConversationId: request.conversationId,
          targetConversationId: request.targetConversationId,
          deliveryId: request.deliveryId,
          messageIds: request.messageIds,
          summarize: request.summarize,
          signal,
        });
        return { conversationId: request.conversationId, targetConversationId: request.targetConversationId, deliveryId: request.deliveryId };
      }
      case AGENT_DEVICE_RPC_METHODS.searchMentionableConversations: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        if (!options.conversationInbox) throw new Error('conversation_inbox_host_unavailable');
        const limit = request.limit ?? 20;
        const candidates = await options.conversationInbox.search({ ...request, limit, signal });
        // Validate the bounded host result before inspecting any candidate resources.
        parseAgentDeviceRpcResponse(method, { conversationId: request.conversationId, items: candidates });
        const items = [];
        const seen = new Set<string>([request.conversationId]);
        for (const candidate of candidates.slice(0, limit)) {
          signal?.throwIfAborted();
          if (seen.has(candidate.conversationId)) continue;
          seen.add(candidate.conversationId);
          try {
            await authorizeRpc(options, { remotePeerId, method, permission, presentedGrant, conversationId: candidate.conversationId }, true);
            const target = await resolveAuthorizationResources(options, method, { conversationId: candidate.conversationId }, undefined, signal);
            await authorizeRpc(options, { remotePeerId, method, permission, presentedGrant, ...target });
            items.push(candidate);
          } catch (error) {
            signal?.throwIfAborted();
            if (!(error instanceof Error) || (error.message !== 'rpc_resource_not_found' && !error.message.startsWith('rpc_permission_denied:'))) throw error;
          }
        }
        return { conversationId: request.conversationId, items };
      }
      case AGENT_DEVICE_RPC_METHODS.goalGet:
      case AGENT_DEVICE_RPC_METHODS.goalStart:
      case AGENT_DEVICE_RPC_METHODS.goalPause:
      case AGENT_DEVICE_RPC_METHODS.goalResume:
      case AGENT_DEVICE_RPC_METHODS.goalComplete: {
        const goals = options.goals;
        if (!goals) throw new Error('goal_host_unavailable');
        switch (method) {
          case AGENT_DEVICE_RPC_METHODS.goalGet: {
            const request = parameters as AgentDeviceRpcRequest<typeof method>;
            return validatedResponse(method, await goals.get(request.conversationId), request);
          }
          case AGENT_DEVICE_RPC_METHODS.goalStart: {
            const request = parameters as AgentDeviceRpcRequest<typeof method>;
            return validatedResponse(method, await goals.start(request), request);
          }
          case AGENT_DEVICE_RPC_METHODS.goalPause: {
            const request = parameters as AgentDeviceRpcRequest<typeof method>;
            return validatedResponse(method, await goals.pause(request), request);
          }
          case AGENT_DEVICE_RPC_METHODS.goalResume: {
            const request = parameters as AgentDeviceRpcRequest<typeof method>;
            return validatedResponse(method, await goals.resume(request), request);
          }
          case AGENT_DEVICE_RPC_METHODS.goalComplete: {
            const request = parameters as AgentDeviceRpcRequest<typeof method>;
            return validatedResponse(method, await goals.complete(request), request);
          }
        }
        break;
      }
      case AGENT_DEVICE_RPC_METHODS.preparePromptPreviewExecutionModelRequest: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        const port = requirePromptPreview(options);
        const cancel = () => {
          void Promise.resolve(port.cancel({ conversationId: request.conversationId, requestId: request.requestId })).catch(() => undefined);
        };
        signal?.addEventListener('abort', cancel, { once: true });
        let result: Awaited<ReturnType<AgentPromptInspectionHost['prepare']>>;
        try {
          signal?.throwIfAborted();
          result = await port.prepare(request);
        } finally {
          signal?.removeEventListener('abort', cancel);
        }
        if (signal?.aborted) {
          await port.release({ sessionId: result.sessionId, expectedRevision: result.revision });
          signal.throwIfAborted();
        }
        return validatedResponse(method, result, request);
      }
      case AGENT_DEVICE_RPC_METHODS.getPromptPreviewAuditPage: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        const { conversationId: _conversationId, ...pageRequest } = request;
        const port = await scopedPromptPreview(options, request);
        const result = await port.getAuditPage(pageRequest);
        signal?.throwIfAborted();
        return validatedResponse(method, result, request);
      }
      case AGENT_DEVICE_RPC_METHODS.getPromptPreviewAuditDetail: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        const { conversationId: _conversationId, ...detailRequest } = request;
        const port = await scopedPromptPreview(options, request);
        const result = await port.getAuditDetail(detailRequest);
        signal?.throwIfAborted();
        return validatedResponse(method, encodePromptPreviewRpcDetail(result), request);
      }
      case AGENT_DEVICE_RPC_METHODS.releasePromptPreviewAuditSession: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        const { conversationId: _conversationId, ...releaseRequest } = request;
        const port = await scopedPromptPreview(options, request);
        await port.release(releaseRequest);
        return validatedResponse(method, { released: true }, request);
      }
      case AGENT_DEVICE_RPC_METHODS.cancelPromptPreview: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        await requirePromptPreview(options).cancel(request);
        return validatedResponse(method, { cancelled: true }, request);
      }
      case AGENT_DEVICE_RPC_METHODS.getConversationWorkflowCapabilities: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        const port = options.conversationWorkflowCapabilities;
        if (!port) throw new Error('rpc_handler_not_configured');
        const result = await port.get(request.conversationId);
        signal?.throwIfAborted();
        return validatedResponse(method, result, request);
      }
      case AGENT_DEVICE_RPC_METHODS.getConversationToolGroups: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        if (!options.runtime.getConversationToolGroups) throw new Error('rpc_handler_not_configured');
        const groups = await options.runtime.getConversationToolGroups(request.conversationId);
        signal?.throwIfAborted();
        return validatedResponse(method, { groups }, request);
      }
      case AGENT_DEVICE_RPC_METHODS.getConversationModelParameters: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        const result = await requireModelParameters(options).get(request.conversationId);
        signal?.throwIfAborted();
        return validatedResponse(method, result, request);
      }
      case AGENT_DEVICE_RPC_METHODS.setConversationModelParameters: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        const port = requireModelParameters(options);
        const current = await port.get(request.conversationId);
        if (!sameModelSelection(current.selection, request.selection)) {
          throw new Error('conversation_model_selection_changed');
        }
        signal?.throwIfAborted();
        const result = await port.set(request.conversationId, request.selection);
        return validatedResponse(method, result, request);
      }
      case AGENT_DEVICE_RPC_METHODS.setMainConversation: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        if (!options.setMainConversationId) throw new Error('main_conversation_selection_not_configured');
        const conversation = await options.storage.getConversationMeta(request.conversationId, { signal });
        if (!conversation) throw new Error('rpc_resource_not_found');
        signal?.throwIfAborted();
        await options.setMainConversationId(request.conversationId);
        return validatedResponse(method, { conversation: projectRpcConversation(conversation) }, request);
      }
      case AGENT_DEVICE_RPC_METHODS.getMainConversation: {
        const conversation = resources.conversationId
          ? await options.storage.getConversationMeta(resources.conversationId, { signal })
          : null;
        signal?.throwIfAborted();
        return validatedResponse(method, { conversation: conversation ? projectRpcConversation(conversation) : null }, parameters as AgentDeviceRpcRequest<typeof method>);
      }
      case AGENT_DEVICE_RPC_METHODS.loadConversationEditSource: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        const port = requireConversationEditing(options);
        const source = await port.loadConversationEditSource(request.conversationId, request.messageId);
        signal?.throwIfAborted();
        return validatedResponse(method, { source }, request);
      }
      case AGENT_DEVICE_RPC_METHODS.saveConversationEditDraft: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        const revision = await requireConversationEditing(options).saveConversationEditDraft(request);
        return validatedResponse(method, { revision }, request);
      }
      case AGENT_DEVICE_RPC_METHODS.forkConversation: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        await authorizeRpc(options, {
          remotePeerId,
          method,
          permission,
          presentedGrant,
          conversationId: request.targetConversationId,
          definitionId: resources.definitionId,
        });
        signal?.throwIfAborted();
        const conversationId = await requireConversationEditing(options).forkConversation(request);
        return validatedResponse(method, { conversationId }, request);
      }
      case AGENT_DEVICE_RPC_METHODS.getConversationBranches: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        const branches = await requireConversationEditing(options).getConversationBranches(request.conversationId, request.messageIds);
        for (const branch of branches) {
          for (const alternative of branch.alternatives) {
            const target = await options.storage.getConversationMeta(alternative.conversationId, { signal });
            if (!target) throw new Error('rpc_resource_not_found');
            await authorizeRpc(options, {
              remotePeerId,
              method,
              permission,
              presentedGrant,
              conversationId: target.conversationId,
              definitionId: target.definitionId,
            });
          }
        }
        signal?.throwIfAborted();
        return validatedResponse(method, { branches }, request);
      }
      case AGENT_DEVICE_RPC_METHODS.listExecutionModels: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        const accounts = await options.listExecutionModels?.(remotePeerId, signal) ?? [];
        signal?.throwIfAborted();
        return validatedResponse(method, { accounts }, request);
      }
      case AGENT_DEVICE_RPC_METHODS.getDefinitions: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        const scope = collectionQueryContext(presentedGrant, signal);
        if (!options.getAgentDefinitions || scope.allowedDefinitionIds?.length === 0) {
          return validatedResponse(method, { definitions: [] }, request);
        }
        const definitions = await options.getAgentDefinitions({
          allowedDefinitionIds: scope.allowedDefinitionIds,
          scopeKey: scope.scopeKey,
          ...(signal === undefined ? {} : { signal }),
        });
        signal?.throwIfAborted();
        if (!Array.isArray(definitions) || definitions.length > AGENT_DEVICE_RPC_LIMITS.definitions) throw new Error('invalid_rpc_definitions');
        assertDefinitionsWithinGrant(method, definitions, presentedGrant);
        // Validate before picking fields: silently dropping old selectors would
        // advertise an identity the execution host can no longer run.
        const directory = definitions.map(definition => {
          const { id, name, description } = validateAgentDefinition(definition);
          return { id, name, description };
        });
        return validatedResponse(method, { definitions: directory }, request);
      }
      case AGENT_DEVICE_RPC_METHODS.create: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        return validatedResponse(
          method,
          await options.runtime.createAgent({
            definitionId: request.definitionId,
            initialMessage: request.initialMessage,
            conversationId: request.conversationId,
          }),
          request,
        );
      }
      case AGENT_DEVICE_RPC_METHODS.send: {
        const request = parameters as AgentDeviceRpcSendRequest;
        const handle = await options.runtime.sendMessage({
          ...request,
          ...await pendingBranchMessage(options, request, signal),
          requestPeerId: remotePeerId,
        });
        return validatedResponse(method, { ok: true, ...handle }, request);
      }
      case AGENT_DEVICE_RPC_METHODS.continueConversation: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        const handle = await options.runtime.continueConversation({ ...request, requestPeerId: remotePeerId });
        return validatedResponse(method, { ok: true, ...handle }, request);
      }
      case AGENT_DEVICE_RPC_METHODS.runTurn: {
        // A caller's directory snapshot is never a source of execution policy.
        const { conversation: _conversation, ...request } = parameters as AgentDeviceRpcRunTurnRequest;
        await options.runtime.createAgent({
          definitionId: request.definitionId,
          conversationId: request.conversationId,
        });
        const handle = await options.runtime.sendMessage({
          ...request,
          ...await pendingBranchMessage(options, request, signal),
          requestPeerId: remotePeerId,
        });
        return validatedResponse(method, { ok: true, ...handle }, request);
      }
      case AGENT_DEVICE_RPC_METHODS.getRunStatus: {
        const request = parameters as AgentDeviceRpcGetRunStatusRequest;
        return validatedResponse(method, { status: request.includeProgress ? durableRun ?? null : withoutProgress(durableRun) }, request);
      }
      case AGENT_DEVICE_RPC_METHODS.cancel: {
        const request = parameters as AgentDeviceRpcGetRunStatusRequest;
        let pausedGoal = false;
        if (durableRun && options.goals) {
          const goal = await options.goals.get(durableRun.conversationId);
          if (goal?.status === 'active' && goal.pendingRound?.requestId === durableRun.requestId) {
            try {
              await options.goals.pause({ conversationId: goal.conversationId, expectedRevision: goal.revision });
              pausedGoal = true;
            } catch (error) {
              // A concurrent explicit goal control owns that state; Stop still cancels its scoped run.
              if (!(error instanceof Error) || error.message !== 'goal_revision_conflict') throw error;
            }
          }
        }
        const ok = durableRun ? await options.runtime.cancelRun(request.runId) || pausedGoal : false;
        const status = durableRun ? await options.runtime.getRunStatus(request.runId) ?? durableRun : null;
        return validatedResponse(method, { ok, status: withoutProgress(status) }, request);
      }
      case AGENT_DEVICE_RPC_METHODS.deleteTurn: {
        const request = parameters as AgentDeviceRpcDeleteTurnRequest;
        if (!options.storage.appendLocalEvent || !options.localNodeId) {
          throw new Error('turn_control_store_unavailable');
        }
        const tombstone = await options.storage.appendLocalEvent({
          kind: 'tombstone',
          eventId: `rpc:tombstone:${remotePeerId}:${request.requestId}`,
          conversationId: request.conversationId,
          originNodeId: options.localNodeId,
          timestamp: Date.now(),
          targetTurnId: request.turnId,
          reason: request.reason ?? 'user-delete',
        });
        if (tombstone.kind !== 'tombstone') throw new Error('turn_control_store_invalid_event');
        return validatedResponse(method, {
          ok: true,
          conversationId: request.conversationId,
          turnId: request.turnId,
          requestId: request.requestId,
          tombstone,
        }, request);
      }
      case AGENT_DEVICE_RPC_METHODS.retryTurn: {
        const request = parameters as AgentDeviceRpcRetryTurnRequest;
        if (!options.retryTurn) throw new Error('turn_retry_runtime_unavailable');
        const result = await options.retryTurn(request, remotePeerId);
        return validatedResponse(method, {
          ok: true,
          ...result.handle,
          tombstone: result.tombstone,
          userEvent: result.userEvent,
        }, request);
      }
      case AGENT_DEVICE_RPC_METHODS.listConversations:
      case AGENT_DEVICE_RPC_METHODS.listTurns:
      case AGENT_DEVICE_RPC_METHODS.getTurnDetail:
        return handleProjectionRequest(readers, method, parameters, presentedGrant, signal);
      case AGENT_DEVICE_RPC_METHODS.loadAround: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        const query: GetConversationMessageWindowAroundOptions = {
          focus: request.focus,
          expectedRevision: request.expectedRevision,
          maxMessages: request.maxMessages ?? AGENT_DEVICE_RPC_LIMITS.loadAroundMessages,
          maxBytes: request.maxBytes ?? AGENT_DEVICE_RPC_LIMITS.loadAroundDefaultBytes,
        };
        const page = await readConversationMessageWindowAround(
          options.storage,
          request.conversationId,
          query,
          { signal },
        );
        signal?.throwIfAborted();
        const response = page.reset
          ? page
          : {
            reset: false as const,
            conversationId: page.conversationId,
            revision: page.revision,
            focus: page.focus,
            recenterAnchor: page.recenterAnchor,
            items: page.items.map(item => boundConversationMessageProjectionForList(item, RPC_MESSAGE_PROJECTION_MAX_BYTES, { detailAvailable: true })),
            hasMoreBefore: page.hasMoreBefore,
            hasMoreAfter: page.hasMoreAfter,
            ...(page.hasMoreBefore && page.startCursor
              ? {
                previousCursor: encodeMessageCursor(page.startCursor, {
                  conversationId: page.conversationId,
                  revision: page.revision,
                  direction: 'backward',
                }),
              }
              : {}),
            ...(page.hasMoreAfter && page.endCursor
              ? {
                nextCursor: encodeMessageCursor(page.endCursor, {
                  conversationId: page.conversationId,
                  revision: page.revision,
                  direction: 'forward',
                }),
              }
              : {}),
          };
        return validatedResponse(method, response, request);
      }
      case AGENT_DEVICE_RPC_METHODS.getConversationTimelinePage: {
        const request = parameters as AgentDeviceRpcRequest<typeof method>;
        const normalized = {
          ...request,
          limit: request.limit ?? AGENT_DEVICE_RPC_LIMITS.timelinePage,
          maxBytes: request.maxBytes ?? AGENT_DEVICE_RPC_LIMITS.timelinePageDefaultBytes,
        };
        const { conversationId, ...query } = normalized;
        const page = await options.storage.getConversationTimelinePage(
          conversationId,
          query,
          { signal },
        );
        signal?.throwIfAborted();
        return validatedResponse(method, page, request);
      }
      case AGENT_DEVICE_RPC_METHODS.getConversationMeta: {
        const request = parameters as AgentDeviceRpcGetConversationMetaRequest;
        const meta = await options.storage.getConversationMeta(request.conversationId, { signal });
        signal?.throwIfAborted();
        return validatedResponse(method, {
          meta: meta ? projectRpcConversation(meta) : null,
        }, request);
      }
      case AGENT_DEVICE_RPC_METHODS.getMessagePage: {
        const request = parameters as AgentDeviceRpcGetMessagePageRequest;
        const keyset = decodeMessageCursor(request.cursor, {
          conversationId: request.conversationId,
          ...(request.expectedRevision === undefined ? {} : { revision: request.expectedRevision }),
          direction: request.direction ?? 'backward',
        });
        const page = await readRequiredMessagePage(
          options.storage,
          request.conversationId,
          {
            limit: request.limit ?? AGENT_DEVICE_RPC_LIMITS.messagePage,
            ...(request.direction === 'forward' ? { after: keyset } : { before: keyset }),
            direction: request.direction,
            // The stored projection is already bounded; enforce the caller's
            // smaller wire budget below without re-projecting full messages.
            maxBytes: AGENT_DEVICE_RPC_LIMITS.projectionPageMaxBytes,
            ...(request.expectedRevision === undefined ? {} : { expectedRevision: request.expectedRevision }),
            signal,
          },
        );
        if (page.reset) return validatedResponse(method, page, request);
        return validatedResponse(
          method,
          await buildBoundedMessagePageResponse(options.storage, request, page, signal),
          request,
        );
      }
      case AGENT_DEVICE_RPC_METHODS.getMessageDetail: {
        const request = parameters as AgentDeviceRpcGetMessageDetailRequest;
        if (request.page) {
          if (!options.storage.readMessageDetailPage) throw new Error('message_detail_page_unsupported');
          // Base64 expands by 4/3; reserve its envelope inside a 32 KiB RPC page.
          const presentationBudget = Math.min(request.page.maxBytes, 24 * 1024 - 256);
          const page = await options.storage.readMessageDetailPage({ ...request.page, maxBytes: presentationBudget }, { signal });
          signal?.throwIfAborted();
          if (page === null) return validatedResponse(method, { found: false }, request);
          const bytes = new TextEncoder().encode(JSON.stringify(page));
          if (bytes.byteLength > presentationBudget) throw new Error('message_detail_page_exceeds_budget');
          return validatedResponse(method, { found: true, encoding: 'base64-json', data: bytesToBase64(bytes), offset: 0, totalBytes: bytes.byteLength }, request);
        }
        const range = await options.storage.readMessageDetailRange(
          request.conversationId,
          request.messageId,
          request.offset ?? 0,
          RPC_DETAIL_CHUNK_BYTES,
          { signal },
        );
        signal?.throwIfAborted();
        assertMessageDetailRange(range, request.offset ?? 0);
        if (!range.found) return validatedResponse(method, { found: false }, request);
        const nextOffset = range.offset + range.bytes.byteLength;
        return validatedResponse(method, {
          found: true,
          encoding: 'base64-json' as const,
          data: bytesToBase64(range.bytes),
          offset: range.offset,
          totalBytes: range.totalBytes,
          ...(nextOffset < range.totalBytes ? { nextOffset } : {}),
        }, request);
      }
      case AGENT_DEVICE_RPC_METHODS.getAttachmentChunk: {
        return readConversationAttachmentChunk(options.storage, parameters as AgentDeviceRpcGetAttachmentChunkRequest, { signal });
      }
      case AGENT_DEVICE_RPC_METHODS.pullAgentRunLog: {
        const request = parameters as AgentDeviceRpcPullAgentRunLogRequest;
        const after = decodeMessageCursor(request.cursor, {
          conversationId: request.conversationId,
          direction: 'forward',
        });
        const page = await readRequiredFullContentMessagePage(options.storage, request.conversationId, {
          limit: request.limit ?? AGENT_DEVICE_RPC_LIMITS.runLogPage,
          ...(after ? { after } : {}),
          direction: 'forward',
          maxBytes: request.maxBytes ?? AGENT_DEVICE_RPC_LIMITS.runLogPageBytes,
          signal,
        });
        if (page.reset) throw new Error('conversation_message_page_unexpected_reset');
        return validatedResponse(
          method,
          buildBoundedRunLogResponse(request, page, withoutProgress(durableRun) ?? undefined),
          request,
        );
      }
      case AGENT_DEVICE_RPC_METHODS.beginAttachmentUpload: {
        if (!options.attachmentUploadStore) throw new Error('attachment_upload_store_unavailable');
        return validatedResponse(
          method,
          await options.attachmentUploadStore.beginAttachmentUpload(
            parameters as BeginAttachmentUploadRequest,
            { ownerPeerId: remotePeerId, signal },
          ),
          parameters as AgentDeviceRpcRequest<typeof method>,
        );
      }
      case AGENT_DEVICE_RPC_METHODS.uploadAttachmentChunk: {
        if (!options.attachmentUploadStore) throw new Error('attachment_upload_store_unavailable');
        if (!decodedAttachmentUploadChunk) throw new Error('invalid_rpc_params');
        const { request, data } = decodedAttachmentUploadChunk;
        await verifyAttachmentUploadChunkIntegrity(request, data);
        return validatedResponse(
          method,
          await options.attachmentUploadStore.writeAttachmentUploadChunk({
            requestId: request.requestId,
            conversationId: request.conversationId,
            uploadId: request.uploadId,
            offset: request.offset,
            byteLength: request.byteLength,
            sha256: request.sha256,
            data,
          }, { ownerPeerId: remotePeerId, signal }),
          request,
        );
      }
      case AGENT_DEVICE_RPC_METHODS.commitAttachmentUpload: {
        if (!options.attachmentUploadStore) throw new Error('attachment_upload_store_unavailable');
        return validatedResponse(
          method,
          await options.attachmentUploadStore.commitAttachmentUpload(
            parameters as CommitAttachmentUploadRequest,
            { ownerPeerId: remotePeerId, signal },
          ),
          parameters as AgentDeviceRpcRequest<typeof method>,
        );
      }
      case AGENT_DEVICE_RPC_METHODS.scheduleList:
      case AGENT_DEVICE_RPC_METHODS.scheduleGet:
      case AGENT_DEVICE_RPC_METHODS.scheduleCreate:
      case AGENT_DEVICE_RPC_METHODS.scheduleUpdate:
      case AGENT_DEVICE_RPC_METHODS.scheduleDelete:
      case AGENT_DEVICE_RPC_METHODS.scheduleCronPreview: {
        const scheduledRequest = parameters as AgentDeviceRpcRequest<typeof method>;
        const validatedInput = { remotePeerId, method, parameters: scheduledRequest, resources: claimedResources, signal } as ScheduledTaskRpcValidatedHandlerInput;
        const handle = options.scheduledTaskHandler.dispatchValidatedRequest ??
          options.scheduledTaskHandler;
        const response = validatedResponse(
          method,
          await handle(validatedInput),
          scheduledRequest,
        );
        assertScheduledTaskRpcResponseOrigin(method, response, remotePeerId);
        return response;
      }
    }
  };
}

function requireConversationEditing(options: AgentRuntimeDeviceRpcHandlerOptions): ConversationEditingPort {
  if (!options.conversationEditing) throw new Error('conversation_editing_not_configured');
  return options.conversationEditing;
}

function requirePromptPreview(options: AgentRuntimeDeviceRpcHandlerOptions): AgentPromptInspectionHost {
  if (!options.promptPreview) throw new Error('prompt_preview_not_configured');
  return options.promptPreview;
}

async function scopedPromptPreview(options: AgentRuntimeDeviceRpcHandlerOptions, request: {
  conversationId: string;
  sessionId: string;
  expectedRevision: string;
}): Promise<AgentPromptInspectionHost> {
  const port = requirePromptPreview(options);
  if (await port.getSessionConversationId(request.sessionId, request.expectedRevision) !== request.conversationId) {
    throw new Error('rpc_resource_not_found');
  }
  return port;
}

function requireModelParameters(options: AgentRuntimeDeviceRpcHandlerOptions): ConversationModelParametersHost {
  if (!options.conversationModelParameters) throw new Error('conversation_model_parameters_not_configured');
  return options.conversationModelParameters;
}

async function pendingBranchMessage(
  options: AgentRuntimeDeviceRpcHandlerOptions,
  request: AgentDeviceRpcSendRequest,
  signal?: AbortSignal,
): Promise<Pick<AgentDeviceRpcSendRequest, 'userMessage'>> {
  const replacement = await options.conversationEditing?.getPendingConversationBranchReplacement(request.conversationId);
  signal?.throwIfAborted();
  if (!replacement || request.turnId !== replacement.turnId) return {};
  if (request.message !== replacement.content) {
    throw new Error('conversation_branch_replacement_mismatch');
  }
  return { userMessage: replacement };
}

async function readRequiredFullContentMessagePage(
  storage: AgentRuntimeRpcStorage,
  conversationId: string,
  options: GetFullContentMessagePageOptions & { maxBytes: number; signal?: AbortSignal },
) {
  options.signal?.throwIfAborted();
  const { signal, ...query } = options;
  const page = await storage.getFullContentMessagePage(conversationId, query, { signal });
  options.signal?.throwIfAborted();
  assertConversationFullContentMessagePage(page, conversationId, query);
  return page;
}

function assertMessageDetailRange(
  range: Awaited<ReturnType<AgentRuntimeRpcStorage['readMessageDetailRange']>>,
  requestedOffset: number,
): void {
  if (range === null || typeof range !== 'object' || Array.isArray(range)) {
    throw new Error('invalid_message_detail_range');
  }
  if (!range.found) {
    if (Reflect.ownKeys(range).length !== 1) throw new Error('invalid_message_detail_range');
    return;
  }
  if (
    Reflect.ownKeys(range).some(key => typeof key !== 'string' || !['found', 'offset', 'totalBytes', 'bytes'].includes(key)) ||
    !Number.isSafeInteger(range.offset) || range.offset !== requestedOffset ||
    !Number.isSafeInteger(range.totalBytes) || range.totalBytes < 0 ||
    range.totalBytes > AGENT_DEVICE_RPC_LIMITS.messageDetailBytes ||
    !(range.bytes instanceof Uint8Array) ||
    range.bytes.byteLength > RPC_DETAIL_CHUNK_BYTES ||
    range.offset + range.bytes.byteLength > range.totalBytes ||
    (range.offset < range.totalBytes && range.bytes.byteLength === 0)
  ) throw new Error('invalid_message_detail_range');
}

function withoutProgress(run: MemeLoopRunStatus | null | undefined) {
  if (!run) return null;
  const { progress: _progress, ...status } = run;
  return status;
}

async function resolveDurableRunForRequest(
  options: AgentRuntimeDeviceRpcHandlerOptions,
  remotePeerId: string,
  resources: AgentDeviceRpcGrantResources,
  signal?: AbortSignal,
  method?: AgentDeviceRpcMethod,
): Promise<MemeLoopRunStatus | undefined> {
  if (!resources.runId) return undefined;
  const run = await options.runtime.getRunStatus(resources.runId);
  signal?.throwIfAborted();
  if (!run) throw new Error('rpc_resource_not_found');
  if (run.requestPeerId !== remotePeerId) {
    const goal = method === AGENT_DEVICE_RPC_METHODS.cancel ? await options.goals?.get(run.conversationId) : undefined;
    if (
      !goal || goal.executionNodeId !== options.localNodeId || run.requestPeerId !== goal.executionNodeId ||
      goal.pendingRound?.requestId !== run.requestId
    ) throw new Error('rpc_resource_not_found');
  }
  if (resources.conversationId !== undefined && run.conversationId !== resources.conversationId) {
    throw new Error('rpc_resource_not_found');
  }
  return run;
}

async function resolveAuthorizationResources(
  options: AgentRuntimeDeviceRpcHandlerOptions,
  method: AgentDeviceRpcMethod,
  claimed: AgentDeviceRpcGrantResources,
  durableRun: MemeLoopRunStatus | undefined,
  signal?: AbortSignal,
  task?: BackgroundTaskRpcRequest,
): Promise<{ conversationId?: string; definitionId?: string }> {
  if (claimed.runId) {
    return durableRun
      ? { conversationId: durableRun.conversationId, definitionId: durableRun.definitionId }
      : {};
  }
  if (!claimed.conversationId) return claimed;
  const metadata = await options.storage.getConversationMeta(claimed.conversationId, { signal });
  signal?.throwIfAborted();
  if (!metadata) {
    // Opening a new conversation includes choosing the model before its first turn.
    if (
      method === AGENT_DEVICE_RPC_METHODS.create ||
      method === AGENT_DEVICE_RPC_METHODS.listExecutionModels ||
      method === AGENT_DEVICE_RPC_METHODS.runTurn
    ) return claimed;
    throw new Error('rpc_resource_not_found');
  }
  if (claimed.definitionId !== undefined && claimed.definitionId !== metadata.definitionId) {
    throw new Error('rpc_resource_not_found');
  }
  if (task) {
    const executor = metadata.executionPeerId;
    if (
      metadata.conversationId !== task.conversationId || !metadata.definitionId ||
      (metadata.lifecycle && metadata.lifecycle.state !== 'active') ||
      (executor !== undefined && ('ownerNodeId' in task ? executor !== task.ownerNodeId : executor !== task.fromNodeId && executor !== task.toNodeId))
    ) throw new Error('rpc_resource_not_found');
  }
  if (
    method === AGENT_DEVICE_RPC_METHODS.getConversationToolGroups &&
    (metadata.conversationId !== claimed.conversationId || !metadata.definitionId ||
      (metadata.lifecycle && metadata.lifecycle.state !== 'active') ||
      (metadata.executionPeerId && options.localNodeId && metadata.executionPeerId !== options.localNodeId))
  ) throw new Error('rpc_resource_not_found');
  return { conversationId: claimed.conversationId, definitionId: metadata.definitionId };
}

async function authorizeRpc(
  options: AgentRuntimeDeviceRpcHandlerOptions,
  request: AgentRuntimeRpcAuthorizationRequest,
  preflight = false,
): Promise<void> {
  if (request.method === AGENT_DEVICE_RPC_METHODS.listExecutionModels && request.presentedGrant !== undefined) {
    throw new Error(`rpc_permission_denied:${request.method}`);
  }
  if (
    request.presentedGrant === undefined &&
    options.authorize === undefined &&
    options.trustedLocalOnly !== true
  ) throw new Error(`rpc_permission_denied:${request.method}`);
  if (
    request.presentedGrant !== undefined &&
    !deviceConnectionGrantAllowsRpc(request.presentedGrant, {
      method: request.method,
      conversationId: request.conversationId,
      definitionId: request.definitionId,
    })
  ) throw new Error(`rpc_permission_denied:${request.method}`);
  if (options.authorize && !await options.authorize(request)) {
    throw new Error(`rpc_permission_denied:${request.method}`);
  }
  if (preflight) return;
}

async function readRequiredMessagePage(
  storage: AgentRuntimeRpcStorage,
  conversationId: string,
  options: GetMessagePageOptions & { maxBytes: number; signal?: AbortSignal },
) {
  options.signal?.throwIfAborted();
  const { signal, ...query } = options;
  const page = await storage.getMessagePage(conversationId, query, { signal });
  options.signal?.throwIfAborted();
  assertConversationMessagePage(page, conversationId, query);
  return page;
}

async function handleProjectionRequest(
  readers: ReturnType<typeof createAgentRuntimeRpcReaders>,
  method:
    | typeof AGENT_DEVICE_RPC_METHODS.listConversations
    | typeof AGENT_DEVICE_RPC_METHODS.listTurns
    | typeof AGENT_DEVICE_RPC_METHODS.getTurnDetail,
  parameters: unknown,
  presentedGrant: AgentRuntimeRpcAuthorizationRequest['presentedGrant'],
  signal?: AbortSignal,
): Promise<unknown> {
  const readContext: AgentRuntimeRpcScopedReadContext = {
    scopeKey: collectionQueryContext(presentedGrant).scopeKey,
    ...(signal === undefined ? {} : { signal }),
  };
  switch (method) {
    case AGENT_DEVICE_RPC_METHODS.listConversations: {
      const request = parameters as AgentDeviceRpcRequest<typeof method>;
      const scope = collectionQueryContext(presentedGrant, signal);
      if (
        scope.allowedConversationIds?.length === 0 ||
        scope.allowedDefinitionIds?.length === 0
      ) {
        return validatedResponse(method, {
          items: [],
          hasMoreBefore: false,
          hasMoreAfter: false,
          ...(request.seenCursor === undefined ? {} : { seenCursorFound: false }),
        }, request);
      }
      const response = await readers.listConversations(request, scope);
      signal?.throwIfAborted();
      assertConversationsWithinGrant(method, response.items, presentedGrant);
      return validatedResponse(method, response, request);
    }
    case AGENT_DEVICE_RPC_METHODS.listTurns: {
      const request = parameters as AgentDeviceRpcRequest<typeof method>;
      const boundedRequest = withListTurnsProjectionBudget(request);
      return validatedProjectionResponse(
        method,
        request,
        await readers.listTurns(boundedRequest, readContext),
        signal,
      );
    }
    case AGENT_DEVICE_RPC_METHODS.getTurnDetail: {
      const request = parameters as AgentDeviceRpcRequest<typeof method>;
      const boundedRequest = withTurnDetailProjectionBudget(request);
      return validatedProjectionResponse(
        method,
        request,
        await readers.getTurnDetail(boundedRequest, readContext),
        signal,
      );
    }
  }
}

function collectionQueryContext(
  grant: AgentRuntimeRpcAuthorizationRequest['presentedGrant'],
  signal?: AbortSignal,
): AgentRuntimeRpcCollectionQueryContext {
  const conversationIds = scopeIds(grant?.conversationScope);
  const definitionIds = scopeIds(grant?.definitionScope);
  const scopeKey = bytesToBase64(canonicalJsonBytes({
    accountId: grant?.accountId ?? 'trusted-local',
    subjectPeerId: grant?.subjectPeerId ?? 'trusted-local',
    conversations: conversationIds ?? 'all',
    definitions: definitionIds ?? 'all',
  }, {
    maxBytes: 1024 * 1024,
    maxStringBytes: 1024,
    maxStringCodeUnits: 1024,
  }));
  return {
    ...(conversationIds === undefined ? {} : { allowedConversationIds: conversationIds }),
    ...(definitionIds === undefined ? {} : { allowedDefinitionIds: definitionIds }),
    scopeKey,
    ...(signal === undefined ? {} : { signal }),
  };
}

function scopeIds(
  scope: DeviceConnectionGrantStringScope | undefined,
): readonly string[] | undefined {
  if (scope === undefined || scope.mode === 'all') return undefined;
  if (scope.mode === 'none') return [];
  return [...scope.ids];
}

function assertDefinitionsWithinGrant(
  method: string,
  definitions: readonly AgentDefinition[],
  grant: AgentRuntimeRpcAuthorizationRequest['presentedGrant'],
): void {
  if (grant === undefined) return;
  for (const definition of definitions) {
    // Do not inspect an out-of-scope payload or execute a host accessor.
    const id: unknown = Object.getOwnPropertyDescriptor(definition, 'id')?.value;
    if (typeof id !== 'string' || !deviceConnectionGrantAllowsRpc(grant, { method, definitionId: id })) {
      throw new Error('rpc_collection_scope_violation');
    }
  }
}

function assertConversationsWithinGrant(
  method: string,
  conversations: readonly { conversationId: string; definitionId?: string }[],
  grant: AgentRuntimeRpcAuthorizationRequest['presentedGrant'],
): void {
  if (grant === undefined) return;
  for (const conversation of conversations) {
    if (
      !deviceConnectionGrantAllowsRpc(grant, {
        method,
        conversationId: conversation.conversationId,
        definitionId: conversation.definitionId,
      })
    ) throw new Error('rpc_collection_scope_violation');
  }
}

function withListTurnsProjectionBudget(
  request: AgentDeviceRpcListTurnsRequest,
): AgentDeviceRpcListTurnsRequest {
  return {
    ...request,
    byteBudget: request.byteBudget ?? AGENT_DEVICE_RPC_LIMITS.projectionPageDefaultBytes,
  };
}

function withTurnDetailProjectionBudget(
  request: AgentDeviceRpcGetTurnDetailRequest,
): AgentDeviceRpcGetTurnDetailRequest {
  return {
    ...request,
    limit: request.limit ?? AGENT_DEVICE_RPC_LIMITS.turnDetailPage,
    maxBytes: request.maxBytes ?? AGENT_DEVICE_RPC_LIMITS.turnDetailDefaultBytes,
  };
}

function validatedProjectionResponse<
  M extends
    | typeof AGENT_DEVICE_RPC_METHODS.listTurns
    | typeof AGENT_DEVICE_RPC_METHODS.getTurnDetail,
>(
  method: M,
  request: AgentDeviceRpcRequest<M>,
  value: AgentDeviceRpcContract[M]['response'],
  signal?: AbortSignal,
): AgentDeviceRpcContract[M]['response'] {
  signal?.throwIfAborted();
  return validatedResponse(method, value, request);
}

function validatedResponse<M extends AgentDeviceRpcMethod>(
  method: M,
  value: unknown,
  request: AgentDeviceRpcRequest<M>,
): AgentDeviceRpcContract[M]['response'] {
  const response = parseAgentDeviceRpcResponse(method, value);
  assertAgentDeviceRpcResponseCorrelation(method, request, response);
  return response;
}

interface MessageCursorEnvelope {
  version: 2;
  kind: 'message';
  conversationId: string;
  revision?: string;
  direction: 'backward' | 'forward';
  cursor: ConversationMessageCursor;
}

interface MessageCursorScope {
  conversationId: string;
  revision?: string;
  direction: 'backward' | 'forward';
}

function encodeMessageCursor(cursor: ConversationMessageCursor, scope: MessageCursorScope): string {
  return bytesToBase64(canonicalJsonBytes(
    {
      version: 2,
      kind: 'message',
      conversationId: scope.conversationId,
      ...(scope.revision === undefined ? {} : { revision: scope.revision }),
      direction: scope.direction,
      cursor,
    } satisfies MessageCursorEnvelope,
    {
      maxBytes: 4096,
      maxStringBytes: 1024,
      maxStringCodeUnits: 1024,
    },
  ));
}

function decodeMessageCursor(
  value: string | undefined,
  expected: Partial<MessageCursorScope>,
): ConversationMessageCursor | undefined {
  if (value === undefined) return undefined;
  let envelope: unknown;
  try {
    envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(base64ToBytes(value)));
  } catch {
    throw new Error('invalid_rpc_params');
  }
  if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new Error('invalid_rpc_params');
  }
  const record = envelope as Partial<MessageCursorEnvelope>;
  const cursor = record.cursor;
  if (
    Object.keys(record).some(key => !['version', 'kind', 'conversationId', 'revision', 'direction', 'cursor'].includes(key)) ||
    record.version !== 2 || record.kind !== 'message' || cursor === undefined ||
    typeof record.conversationId !== 'string' || record.conversationId.length === 0 ||
    (record.revision !== undefined && (typeof record.revision !== 'string' || record.revision.length === 0)) ||
    (record.direction !== 'backward' && record.direction !== 'forward') ||
    (expected.conversationId !== undefined && record.conversationId !== expected.conversationId) ||
    (expected.revision !== undefined && record.revision !== expected.revision) ||
    (record.revision !== undefined && expected.revision === undefined) ||
    (expected.direction !== undefined && record.direction !== expected.direction) ||
    cursor === null || typeof cursor !== 'object' || Array.isArray(cursor) ||
    Object.keys(cursor).some(key => !['timestamp', 'lamportClock', 'originNodeId', 'messageId'].includes(key)) ||
    !Number.isSafeInteger(cursor.timestamp) || cursor.timestamp < 0 ||
    !Number.isSafeInteger(cursor.lamportClock) || cursor.lamportClock < 0 ||
    typeof cursor.originNodeId !== 'string' || cursor.originNodeId.length === 0 ||
    typeof cursor.messageId !== 'string' || cursor.messageId.length === 0
  ) throw new Error('invalid_rpc_params');
  return cursor;
}

async function buildBoundedMessagePageResponse(
  storage: AgentRuntimeRpcStorage,
  request: AgentDeviceRpcGetMessagePageRequest,
  page: ConversationMessagePageSuccess,
  signal?: AbortSignal,
): Promise<AgentDeviceRpcContract[typeof AGENT_DEVICE_RPC_METHODS.getMessagePage]['response']> {
  const maximumBytes = request.maxBytes ?? AGENT_DEVICE_RPC_LIMITS.projectionPageDefaultBytes;
  const maximumItemBytes = Math.min(
    RPC_MESSAGE_PROJECTION_MAX_BYTES,
    Math.max(16 * 1024, Math.floor(maximumBytes / 4)),
  );
  const projected = page.items.map(source => ({
    source,
    // Storage already returned a lightweight projection. A remote caller may
    // request a smaller page budget, so derive a smaller projection without
    // ever materializing or casting it back to a full ChatMessage.
    item: boundConversationMessageProjectionForList(source, maximumItemBytes, { detailAvailable: true }),
  }));
  const readingForward = request.direction === 'forward';
  const seenCursorFound = request.seenCursor === undefined
    ? undefined
    : await messageCursorExists(
      storage,
      request.conversationId,
      request.seenCursor,
      request.expectedRevision,
      signal,
    );
  const selected = [...projected];
  const response = () => {
    const truncated = selected.length < projected.length;
    const first = selected[0]?.source;
    const last = selected.at(-1)?.source;
    const hasMoreBefore = page.hasMoreBefore || (!readingForward && truncated);
    const hasMoreAfter = page.hasMoreAfter || (readingForward && truncated);
    return {
      reset: false as const,
      conversationId: page.conversationId,
      revision: page.revision,
      items: selected.map(entry => entry.item),
      hasMoreBefore,
      hasMoreAfter,
      ...(first && hasMoreBefore
        ? {
          previousCursor: encodeMessageCursor(messageCursor(first), {
            conversationId: request.conversationId,
            revision: page.revision,
            direction: 'backward',
          }),
        }
        : {}),
      ...(last && hasMoreAfter
        ? {
          nextCursor: encodeMessageCursor(messageCursor(last), {
            conversationId: request.conversationId,
            revision: page.revision,
            direction: 'forward',
          }),
        }
        : {}),
      ...(seenCursorFound === undefined ? {} : { seenCursorFound }),
    };
  };
  while (selected.length > 0 && jsonUtf8ByteLength(response()) > maximumBytes) {
    if (readingForward) selected.pop();
    else selected.shift();
  }
  if (projected.length > 0 && selected.length === 0) {
    throw new Error('rpc_projection_item_exceeds_byte_budget');
  }
  return response();
}

function buildBoundedRunLogResponse(
  request: AgentDeviceRpcPullAgentRunLogRequest,
  page: ConversationFullContentMessagePageSuccess,
  durableRun: MemeLoopRunStatus | undefined,
): AgentDeviceRpcContract[typeof AGENT_DEVICE_RPC_METHODS.pullAgentRunLog]['response'] {
  const maximumBytes = request.maxBytes ?? AGENT_DEVICE_RPC_LIMITS.runLogPageBytes;
  const matching = page.items
    .filter(message => message.turnId === durableRun?.turnId)
    .map(source => ({
      source,
      item: {
        messageId: source.messageId,
        role: source.role,
        content: utf8Prefix(source.content, AGENT_RUN_LOG_CONTENT_MAX_BYTES),
      },
    }));
  const selected = [...matching];
  const response = () => {
    const truncated = selected.length < matching.length;
    const continuation = truncated
      ? selected.at(-1)?.source && messageCursor(selected.at(-1)!.source)
      : page.endCursor;
    const hasMoreAfter = truncated || page.hasMoreAfter;
    return {
      messages: selected.map(entry => entry.item),
      ...(continuation && hasMoreAfter
        ? {
          nextCursor: encodeMessageCursor(continuation, {
            conversationId: request.conversationId,
            direction: 'forward',
          }),
        }
        : {}),
      hasMoreAfter,
      runStatus: durableRun ?? null,
    };
  };
  while (selected.length > 0 && jsonUtf8ByteLength(response()) > maximumBytes) selected.pop();
  if (matching.length > 0 && selected.length === 0) {
    throw new Error('rpc_projection_item_exceeds_byte_budget');
  }
  return response();
}

async function messageCursorExists(
  storage: AgentRuntimeRpcStorage,
  conversationId: string,
  encoded: string,
  revision?: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const cursor = decodeMessageCursor(encoded, {
    conversationId,
    ...(revision === undefined ? {} : { revision }),
  });
  if (!cursor) return false;
  const message = await storage.getMessageIdentity(conversationId, cursor.messageId, { signal });
  signal?.throwIfAborted();
  return message !== null &&
    message.timestamp === cursor.timestamp &&
    message.lamportClock === cursor.lamportClock &&
    message.originNodeId === cursor.originNodeId;
}

function base64ToBytes(value: string): Uint8Array {
  try {
    return decodeBase64(value, { variant: 'standard', padding: 'required' });
  } catch {
    throw new Error('invalid_rpc_params');
  }
}

function messageCursor(
  message: Pick<ChatMessage, 'timestamp' | 'lamportClock' | 'originNodeId' | 'messageId'>,
): ConversationMessageCursor {
  return {
    timestamp: message.timestamp,
    lamportClock: message.lamportClock,
    originNodeId: message.originNodeId,
    messageId: message.messageId,
  };
}

function jsonUtf8ByteLength(value: unknown): number {
  try {
    return canonicalJsonBytes(value, {
      maxBytes: AGENT_DEVICE_RPC_LIMITS.projectionPageMaxBytes,
      maxStringBytes: AGENT_DEVICE_RPC_LIMITS.projectionPageMaxBytes,
      maxStringCodeUnits: AGENT_DEVICE_RPC_LIMITS.projectionPageMaxBytes,
    }).byteLength;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function utf8Prefix(value: string, maximumBytes: number): string {
  if (maximumBytes <= 0) return '';
  const encoded = new TextEncoder().encode(value);
  if (encoded.byteLength <= maximumBytes) return value;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (let end = Math.min(maximumBytes, encoded.byteLength); end > Math.max(0, maximumBytes - 4); end -= 1) {
    try {
      return decoder.decode(encoded.subarray(0, end));
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
  }
  throw new Error('rpc_utf8_projection_failed');
}

function bytesToBase64(bytes: Uint8Array): string {
  return encodeBase64(bytes, 'standard');
}
