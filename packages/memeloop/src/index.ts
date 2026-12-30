// Loop API registry, types, and built-in loop definitions.
export * from './encoding/base64.js';
export * from './encoding/canonicalJson.js';
export * from './loopAPI/agent-agent-loop/index.js';
export { defaultWorkflowCapabilities } from './loopAPI/agent-tool-loop/defaultWorkflow.js';
export * from './loopAPI/agent-tool-loop/index.js';
export type { ContextSlice, WorkflowCompactionPolicy } from './loopAPI/agent-tool-loop/workflowCompaction.js';
export * from './loopAPI/controlStoreLoopCheckpointStore.js';
export * from './loopAPI/plugins/builtinLoopsPlugin.js';
export * from './loopAPI/plugins/index.js';
export * from './loopAPI/registry.js';
export { TokenTracker } from './loopAPI/tokenTracker.js';
export * from './loopAPI/types.js';
export { resolveWorkflowSettings } from './loopAPI/workflowCapabilities.js';
export * from './runState.js';
export * from './runtime.js';
export * from './safeError.js';
export { decodeAttachmentBlobRpc } from './sync/attachmentRpcCodec.js';
export * from './sync/chatSyncEngine.js';
export * from './sync/peerNodeAdapter.js';
export * from './types.js';
export * from './userMessageAdmission.js';
// SolidPodSyncAdapter is intentionally not public: v2 raw-event/blob semantics
// are not implemented yet. Do not expose an internal source path that package
// exports cannot resolve; hosts must use a conforming ConversationEventStore.
export { assertPersona, assertPersonaContributions, assertToolPolicy, assertWorkflowReference, type Persona, toPersona, workflowHostId } from './loopAPI/persona.js';
export { getBuiltinPersona, getBuiltinPersonas } from './personas/loadBuiltins.js';
export * from './personas/resolveCapabilities.js';
export { effectiveToolPolicy, resolvePromptSource } from './agent/promptSource.js';
export { upgradeToolExclusions } from './agent/storedToolExclusions.js';
export type { PersonaContributions } from './promptUtilities/types.js';
export * from './storage/atomicAgentRetry.js';
export { assertStorageConformance, runStorageConformance, STORAGE_CONFORMANCE_CHECKS } from './storage/conformance.js';
export type { StorageConformanceCheck, StorageConformanceReport } from './storage/conformance.js';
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
  AgentInstanceStore,
  AuditableAgentStorage,
  BlobStore,
  CompactionCandidatePage,
  ConversationAuditExportOptions,
  ConversationAuditExportStore,
  ConversationDirectoryStore,
  ConversationEventPage,
  ConversationEventStore,
  ConversationFullContentMessagePage,
  ConversationFullContentMessagePageSuccess,
  ConversationListPage,
  ConversationListPageCallOptions,
  ConversationListPageReset,
  ConversationListPageSuccess,
  ConversationListQuery,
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
  ConversationReadCallOptions,
  ConversationTimelineCompactionEntry,
  ConversationTimelineEntry,
  ConversationTimelineMessageEntry,
  ConversationTimelineMessageRole,
  ConversationTimelinePage,
  ConversationTimelinePageCallOptions,
  ConversationTimelinePageReset,
  ConversationTimelinePageSuccess,
  DefinitionStore,
  FullAgentStorage,
  GetCompactionCandidatePageOptions,
  GetConversationEventPageOptions,
  GetConversationListPageOptions,
  GetConversationMessageWindowAroundOptions,
  GetConversationTimelinePageOptions,
  GetFullContentMessagePageOptions,
  GetMessagePageOptions,
  GetRetainedCompactionControlsOptions,
  ImBindingStore,
  MessageVersionFrontier,
  MessageVersionFrontierCursor,
  MessageVersionFrontierPage,
  RetainedCompactionControlPage,
} from './storage/ports.js';
export { SessionStorage } from './storage/sessionStorage.js';
export { createCheckpointRecord, parseCheckpointRecord, serializeCheckpointRecord } from './storage/sessionStorage.js';
export type { CheckpointRecord, CheckpointStore, CheckpointSummary } from './storage/sessionStorage.js';
export { readConversationToolActivity } from './storage/toolActivity.js';
export type { ConversationToolActivity } from './storage/toolActivity.js';
export type { WorkflowContext } from './types.js';

// Agent definition/profile types
export * from './agent/agentProfileRegistry.js';
export * from './agent/agentProfiles.js';
export * from './agent/categories.js';
export { tiddlerToAgentDefinition } from './agent/tiddlerTemplateConverter.js';
export type { TiddlerFieldsForAgent } from './agent/tiddlerTemplateConverter.js';
export * from './agent/types.js';
export type { AgentInstanceModel } from './types.js';

// Headless agent management contracts (host-neutral interfaces for UI layer)
export * from './agent-management/index.js';
// Keep the public paging result explicit: TypeScript consumer resolution can
// otherwise lose these two type-only names behind the nested export-star.
export type { ScheduledTaskPage, ScheduledTaskPageSource } from './agent-management/types.js';

// LLM providers
export * from './llm/collectTextResponse.js';
export * from './llm/fetchProvider.js';
export * from './llm/prepareModelRequest.js';
export * from './llm/providerAccount.js';
export * from './llm/providerRegistry.js';
export * from './llm/request.js';
export * from './llm/response.js';
export * from './modelCatalog/index.js';

// Network utilities not tied to peer transport
export { gitProxyTargetBlockReason } from './network/gitProxyUrlPolicy.js';
export { buildMemeloopFileUri, parseMemeloopUri } from './network/uri.js';

// Portable declarative orchestration contracts
export * from './orchestration/index.js';

// Device network abstraction (libp2p-first)
export * from './device-network/index.js';
export * from './network/terminalNotifications.js';

// IM bridge types + implementation
export * from './im/index.js';

// Sync types
export * from './sync/protocol.js';

// Conversation message and attachment types
export * from './conversation/index.js';

export * from './loopAPI/hooks/registry.js';
export * from './loopAPI/hooks/types.js';
export * from './permission/index.js';
export * from './plugin/index.js';
export { findPromptById, flattenPrompts, promptConcatStream } from './promptUtilities/promptConcat.js';
export type { PromptConcatPluginPreview, PromptConcatStreamState } from './promptUtilities/promptConcat.js';
export * from './promptUtilities/responsePatternUtility.js';
export type { PromptNode, PromptSource, ToolPolicy } from './promptUtilities/types.js';
export { type AgentDelegateParameters, agentDelegateToolSchema, formatAgentDelegatePrompt } from './tools/builtins/agentToolContracts.js';
export { type AskQuestionConfig, durableAskQuestionSchema } from './tools/builtins/askQuestion.js';
export * from './tools/index.js';

export { lightweightToolListProjectionSql } from './storage/toolListProjection.js';

export * from './tools/toolRegistration.js';
export { RuntimeToolRegistry } from './tools/runtimeToolRegistry.js';
