/**
 * React Native entry: fetch-based LLM access and direct agent/tool execution.
 *
 * First-party loop implementations are statically bundled. Runtime-selected
 * external/source modules require a host-provided finite module importer
 * through the script policy port, matching Metro's static import model.
 */
export * from './agent-management/index.js';
export type { ScheduledTaskPage, ScheduledTaskPageSource } from './agent-management/types.js';
export type * from './agent/agentProfiles.js';
export { effectiveToolPolicy, resolvePromptSource } from './agent/promptSource.js';
export { upgradeToolExclusions } from './agent/storedToolExclusions.js';
export type * from './agent/types.js';
export { assertAgentModelConfig, reasoningEfforts, resolveAgentModelConfig, sameModelSelection } from './agent/types.js';
export { effectiveConversationHistory, getContextCompactionBoundary, isContextCompactionSummary } from './conversation/compactionBoundary.js';
export type * from './conversation/events.js';
export {
  assertCanonicalChatMessageProjection,
  assertCanonicalConversationEvent,
  assertCanonicalConversationEventDraft,
  assertCanonicalConversationEventDrafts,
  assertCanonicalConversationEvents,
  canonicalConversationEventBytes,
  compareConversationLoopCheckpointEvents,
  normalizeCanonicalConversationEvent,
  normalizeCanonicalConversationEvents,
} from './conversation/events.js';
export * from './conversation/lifecycle.js';
export type * from './conversation/types.js';
export * from './device-network/agentDeviceRpc.js';
export * from './device-network/agentDeviceRpcClient.js';
export * from './device-network/artifactStream.js';
export { ATTACHMENT_UPLOAD_LIMITS, buildAttachmentUploadChunkRequest } from './device-network/attachmentUpload.js';
export type { BuildAttachmentUploadChunkRequestInput, UploadAttachmentChunkRequest } from './device-network/attachmentUpload.js';
export * from './device-network/deviceHeartbeat.js';
export * from './device-network/deviceModel.js';
export * from './device-network/mutableDeviceAuthorizer.js';
export * from './device-network/scheduledTaskCursor.js';
export * from './device-network/scheduledTaskRpc.js';
export * from './device-network/settingsSelection.js';
export * from './device-network/settingsTransfer.js';
export * from './device-network/sharedModelDirectory.js';
export type * from './device-network/types.js';
export * from './encoding/canonicalJson.js';
export * from './llm/collectTextResponse.js';
export { prepareModelRequest, resolveAgentModelRoute } from './llm/prepareModelRequest.js';
export type { ResolvedAgentModelRoute } from './llm/prepareModelRequest.js';
export * from './llm/providerAccount.js';
export * from './llm/providerRegistry.js';
export * from './llm/request.js';
export * from './llm/response.js';
export { BOUNDED_MODEL_CONTEXT_LIMITS, BoundedModelContextError, loadBoundedModelContext } from './loopAPI/agent-tool-loop/boundedModelContext.js';
export type { BoundedModelContext, ContextCompactionWorkBudget, LoadBoundedModelContextOptions } from './loopAPI/agent-tool-loop/boundedModelContext.js';
export { defaultWorkflowCapabilities } from './loopAPI/agent-tool-loop/defaultWorkflow.js';
export { loadAgentExecutionModelContext, prepareAgentExecutionModelRequest, prepareLoadedAgentExecutionModelRequest } from './loopAPI/agent-tool-loop/executionModelContext.js';
export type {
  AgentExecutionModelContext,
  LoadAgentExecutionModelContextOptions,
  PrepareAgentExecutionModelRequestOptions,
  PreparedAgentExecutionModelRequest,
  PrepareLoadedAgentExecutionModelRequestOptions,
} from './loopAPI/agent-tool-loop/executionModelContext.js';
export { prepareAgentModelRequest } from './loopAPI/agent-tool-loop/modelMessages.js';
export { resolveAgentToolLoopTerminalState, runAgentToolLoopTurn, type RunAgentToolLoopTurnCallbacks, type RunAgentToolLoopTurnResult } from './loopAPI/agent-tool-loop/runner.js';
export type { ContextSlice, WorkflowCompactionPolicy } from './loopAPI/agent-tool-loop/workflowCompaction.js';
export { AgentLoopModuleImportUnavailableError } from './loopAPI/mobileAgentLoopModuleImporter.js';
export { assertPersona, assertPersonaContributions, assertToolPolicy, assertWorkflowReference, type Persona, toPersona, workflowHostId } from './loopAPI/persona.js';
export type * from './loopAPI/types.js';
export { resolveWorkflowSettings } from './loopAPI/workflowCapabilities.js';
export { getBuiltinPersona, getBuiltinPersonas } from './personas/loadBuiltins.js';
export * from './personas/resolveCapabilities.js';
export type * from './promptUtilities/types.js';
export * from './runState.js';
export { createMemeLoopRuntime, resolveAgentLoopCapabilities } from './runtime.js';
export type {
  CreateAgentOptions,
  CreateMemeLoopRuntimeOptions,
  MemeLoopRetryTurnResult,
  MemeLoopRunHandle,
  MemeLoopRunState,
  MemeLoopRunStatus,
  MemeLoopRuntime,
  MemeLoopRuntimeUpdate,
  RetryTurnOptions,
  SendMessageOptions,
} from './runtime.js';
export * from './safeError.js';
export * from './storage/atomicAgentRetry.js';
export {
  assertConversationFullContentMessagePage,
  assertConversationMessageProjection,
  assertConversationMessageWindowResult,
  assertConversationTimelinePage,
  assertConversationTimelinePageEnvelope,
  boundConversationMessageProjectionForList,
  boundConversationTimelineMessageEntry,
  buildConversationFullContentMessagePage,
  buildConversationMessagePage,
  buildConversationMessageWindowAround,
  buildConversationTimelinePage,
  compareMessageCursor,
  DEFAULT_MESSAGE_PAGE_SIZE,
  MAX_CONVERSATION_MESSAGE_PRESENTATION_BYTES,
  MAX_CONVERSATION_MESSAGE_WINDOW_BYTES,
  MAX_CONVERSATION_MESSAGE_WINDOW_SIZE,
  MAX_CONVERSATION_TIMELINE_PAGE_BYTES,
  MAX_CONVERSATION_TIMELINE_PAGE_SIZE,
  MAX_CONVERSATION_TIMELINE_PREVIEW_LENGTH,
  MAX_MESSAGE_PAGE_SIZE,
  messageCursor,
  normalizeMessagePageLimit,
  projectConversationMessageForList,
  projectTransientConversationMessageForList,
  readConversationFullContentMessagePage,
  readConversationMessagePage,
  readConversationMessageWindowAround,
  readConversationTimelinePage,
} from './storage/conversationPaging.js';
export type {
  AskQuestionPresentationOption,
  AskQuestionPresentationPayload,
  ConversationMessageDisplayTruncation,
  ConversationMessageListProjection,
  ConversationMessageListProjectionOptions,
  ConversationMessagePresentationProjection,
  ConversationMessagePresentationProjector,
  ConversationMessageReasoningProjection,
} from './storage/conversationPaging.js';
export { validateAskQuestionPresentationPayload } from './storage/conversationPaging.js';
export * from './storage/conversationProjectionCursor.js';
export type {
  ConversationFullContentMessagePage,
  ConversationFullContentMessagePageSuccess,
  ConversationMessageCursor,
  ConversationMessageDetailRange,
  ConversationMessageIdentity,
  ConversationMessagePage,
  ConversationMessageWindowCompactionFocus,
  ConversationMessageWindowFocus,
  ConversationMessageWindowMessageFocus,
  ConversationMessageWindowRecenterAnchor,
  ConversationMessageWindowReset,
  ConversationMessageWindowResolvedFocus,
  ConversationMessageWindowResult,
  ConversationMessageWindowSuccess,
  ConversationTimelineCompactionEntry,
  ConversationTimelineEntry,
  ConversationTimelineMessageEntry,
  ConversationTimelineMessageRole,
  ConversationTimelinePage,
  ConversationTimelinePageCallOptions,
  ConversationTimelinePageReset,
  ConversationTimelinePageSuccess,
  GetConversationMessageWindowAroundOptions,
  GetConversationTimelinePageOptions,
  GetFullContentMessagePageOptions,
  GetMessagePageOptions,
} from './storage/ports.js';
export { readConversationToolActivity } from './storage/toolActivity.js';
export type { ConversationToolActivity } from './storage/toolActivity.js';
export { conversationGetTool, conversationUpdateTool } from './tools/conversationSettings.js';
export type { WorkflowContext } from './types.js';
export type * from './types.js';
export * from './userMessageAdmission.js';

export { createAttachmentImageToolHost } from './tools/attachmentImageToolHost.js';
export type { AttachmentImageToolHostOptions, ImageGenerationProviderInput } from './tools/attachmentImageToolHost.js';

export { isConversationInboxDisabled } from './tools/defaultToolCapabilities.js';

export * from './conversation/messageDetail.js';
export * from './conversation/sqliteMessageDetail.js';

export * from './conversation/turnConclusion.js';

export { lightweightToolListProjectionSql } from './storage/toolListProjection.js';
