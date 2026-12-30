export type { ConversationMentionPort, MentionableConversation } from './conversationMentions.js';
export {
  createAgentRunLogDetailLoader,
  createMessageTextDetailLoader,
  formatMessageDetailPage,
  MEMELOOP_MESSAGE_DETAIL_DISPLAY_CHARACTERS,
  MEMELOOP_MESSAGE_DETAIL_LIMIT,
  MEMELOOP_MESSAGE_DETAIL_MAX_BYTES,
  validateMessageDetailPage,
} from './messageDetail.js';
export type {
  AgentRunLogDetailItem,
  AgentRunLogDetailLoaderOptions,
  AgentRunLogDetailPullPage,
  AgentRunLogDetailPullRequest,
  MemeLoopMessageDetailLoader,
  MemeLoopMessageDetailPage,
  MemeLoopMessageDetailRequest,
} from './messageDetail.js';
export { MEMELOOP_REASONING_PAGE_MAX_BYTES, messageReasoningProjection, validateMessageReasoningPage } from './messageReasoning.js';
export type { MemeLoopMessageReasoningLoader, MemeLoopMessageReasoningPage, MemeLoopMessageReasoningRequest } from './messageReasoning.js';
export { readMessageConversationSources } from './participants.js';
export type { MemeLoopMessageCopyRequest, MemeLoopParticipant, MemeLoopParticipantActionContext, MemeLoopParticipantLabels, MemeLoopParticipants } from './participants.js';
export { formatToolArguments } from './toolArguments.js';
export type {
  AgentExecutionTarget,
  ConversationTimelineCompactionEntry,
  ConversationTimelineEntry,
  ConversationTimelineLabels,
  ConversationTimelineMessageEntry,
  ConversationTimelineMessageRole,
  ConversationTimelinePage,
  ConversationTimelinePageReset,
  ConversationTimelinePageSuccess,
  DroppedAttachmentResolver,
  DroppedAttachmentSnapshot,
  MemeLoopAttachmentSelectionContext,
  MemeLoopChatAdapter,
  MemeLoopComposerLabels,
  MemeLoopComposerProps,
  MemeLoopMessageProps,
  MemeLoopSelectedAttachmentBatch,
  MemeLoopThreadProps,
  MessageDetailLoader,
  SetExecutionTargetOptions,
  WebMemeLoopChatAdapter,
  WebMemeLoopSendMessageInput,
  WebSelectedAttachmentBatch,
  WikiTiddlerAttachment,
  WikiTiddlerClickData,
  WikiTiddlerContentProjection,
} from './types.js';
export { useConversationParticipantTargets } from './useConversationParticipantTargets.js';
export { type ConversationPresentationOptions, useConversationPresentation } from './useConversationPresentation.js';

export {
  imageAttachmentReferences,
  imageAttachmentReferencesFromFullMessage,
  MEMELOOP_VISIBLE_ATTACHMENT_CHUNK_BYTES,
  MEMELOOP_VISIBLE_ATTACHMENT_MAX_BYTES,
  MEMELOOP_VISIBLE_ATTACHMENT_MAX_COUNT,
  MemeLoopVisibleAttachmentHydrationError,
  messageHydrationIdentity,
  messageHydrationRevision,
  messageNeedsVisibleAttachmentHydration,
  sameMessageHydrationIdentity,
  validateVisibleAttachmentHydrationResult,
} from './visibleAttachmentHydration.js';
export type {
  MemeLoopAttachmentOpener,
  MemeLoopAttachmentOpenRequest,
  MemeLoopMessageHydrationIdentity,
  MemeLoopVisibleAttachment,
  MemeLoopVisibleAttachmentHydrationRequest,
  MemeLoopVisibleAttachmentHydrationResult,
  MemeLoopVisibleAttachmentLoader,
  MemeLoopVisibleAttachmentSource,
} from './visibleAttachmentHydration.js';

export {
  clearMemeLoopObserverFailures,
  getMemeLoopObserverFailures,
  notifyMemeLoopObserver,
  recordMemeLoopObserverFailure,
  reportMemeLoopObserverFailure,
} from './observerErrors.js';
export type { MemeLoopObserverErrorHandler, MemeLoopObserverFailure } from './observerErrors.js';
export { useMemeLoopChatContext } from './runtime/MemeLoopChatContext.js';
export { MemeLoopRuntimeProvider } from './runtime/MemeLoopRuntimeProvider.js';
export { useMemeLoopRuntime } from './runtime/useMemeLoopRuntime.js';

export { resolveAgentRunErrorPresentation } from './agentRunErrorPresentation.js';
export type { AgentRunErrorLocalizedText, AgentRunErrorPresentation, AgentRunErrorPresentationOptions } from './agentRunErrorPresentation.js';
export {
  DEFAULT_MAX_ATTACHMENT_FILE_BYTES,
  DEFAULT_MAX_DROP_FORMATS,
  DEFAULT_MAX_DROP_PAYLOAD_BYTES,
  DEFAULT_MAX_SELECTED_ATTACHMENTS,
  DEFAULT_MAX_TIDDLER_TITLE_BYTES,
  DEFAULT_MAX_WORKSPACE_NAME_BYTES,
  MemeLoopAttachmentValidationError,
  validateMemeLoopAttachmentSelection,
  validateWebFileAttachment,
  validateWikiTiddlerAttachment,
} from './attachmentValidation.js';
export type { MemeLoopAttachmentPolicy, MemeLoopAttachmentValidationErrorCode, MemeLoopFileAttachment } from './attachmentValidation.js';
export { MemeLoopComposer } from './composer/MemeLoopComposer.js';
export { AskQuestionContent } from './content/AskQuestionContent.js';
export type { AskQuestionContentLabels, AskQuestionContentProps } from './content/AskQuestionContent.js';
export { MessageContent } from './content/MessageContent.js';
export type {
  MessageContentLabels,
  MessageContentPresentation,
  MessageContentProps,
  MessageContentToolRenderer,
  MessageContentToolRendererContext,
} from './content/MessageContent.js';
export { ConversationTimelineWindowController, validateConversationTimelineResult } from './ConversationTimelineWindowController.js';
export type {
  ConversationTimelinePageClient,
  ConversationTimelinePageRequest,
  ConversationTimelineWindowControllerOptions,
  ConversationTimelineWindowSnapshot,
} from './ConversationTimelineWindowController.js';
export {
  boundMessageForDisplay,
  DEFAULT_RESIDENT_CONTENT_BYTE_LIMIT,
  DEFAULT_RESIDENT_RENDER_ROW_LIMIT,
  estimateMessageDisplay,
  estimateMessageDisplayBytes,
  estimateMessageRenderRows,
  getDisplayTruncation,
  MAX_DISPLAY_MESSAGE_CHARACTERS,
  MAX_DISPLAY_MESSAGE_RENDER_ROWS,
  MAX_RESIDENT_CONTENT_BYTE_LIMIT,
  MAX_RESIDENT_RENDER_ROW_LIMIT,
} from './displayBounds.js';
export {
  boundedResidentMessages,
  DEFAULT_RESIDENT_MESSAGE_LIMIT,
  MAX_RESIDENT_MESSAGE_LIMIT,
  MEMELOOP_INITIAL_MESSAGE_PAGE_LIMIT,
  MEMELOOP_MESSAGE_PAGE_MAX_BYTES,
} from './residentWindow.js';
export { ConversationTimelineRail } from './thread/ConversationTimelineRail.js';
export { MemeLoopMessage } from './thread/MemeLoopMessage.js';
export type { MemeLoopMessageLabels } from './thread/MemeLoopMessage.js';
export { MemeLoopThread } from './thread/MemeLoopThread.js';
export {
  boundedTimelinePageItems,
  MAX_RESIDENT_TIMELINE_ENTRIES,
  MEMELOOP_TIMELINE_PAGE_LIMIT,
  MEMELOOP_TIMELINE_PAGE_MAX_BYTES,
  TIMELINE_MARKER_HEIGHT,
  timelineEntryOffset,
  timelineMarkerOffsets,
  timelineScrollHeight,
} from './timelineSampling.js';
export { snapshotDroppedAttachments } from './webAttachmentDrop.js';

// Re-export assistant-ui runtime hooks so hosts don't need a direct dependency.
// eslint-disable-next-line @typescript-eslint/no-deprecated -- The no-argument hook remains current; assistant-ui marks only its configuration overload deprecated.
export { useAui, useAuiState } from '@assistant-ui/react';

// Re-export core chat types for consumers.
export type { ChatMessage, ChatRole } from 'memeloop';
export type { MessageLinks } from './content/messageLinks.js';
export { RenderedMessageContent } from './content/RenderedMessageContent.js';
export type { MessageRenderFormat, RenderedMessageContentProps } from './content/RenderedMessageContent.js';

export { conversationBindingLabels, getConversationBindingLabels } from './conversationBindings.js';
export type { ConversationBindingDialogProps, ConversationBindingLabels, ConversationBindingPort, ConversationBindingReadOptions, ConversationBindingState, ConversationBindingTarget, ConversationBindingWorkspace, ConversationEntryBinding } from './conversationBindings.js';
export { useConversationBindings } from './useConversationBindings.js';
export { ConversationBindingDialog } from './ConversationBindingDialog.js';
