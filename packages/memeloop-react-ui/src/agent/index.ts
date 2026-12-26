/**
 * @memeloop/react-ui/agent — React bindings for headless agent management controllers.
 *
 * Provides:
 * - AgentSessionProvider / useAgentSession — Subscribe to an active agent conversation
 *   session via the headless AgentSessionController.
 * Usage:
 * ```tsx
 * import { AgentSessionProvider, useAgentSession } from "@memeloop/react-ui/agent";
 *
 * function ChatView() {
 *   const { snapshot } = useAgentSession();
 *   // render snapshot.agent, snapshot.messages, etc.
 * }
 * ```
 */

export { AgentSessionContext, useAgentSessionContext } from './AgentSessionContext.js';
export type { AgentSessionContextValue } from './AgentSessionContext.js';
export { getBackgroundTaskLabels } from './backgroundTaskLabels.js';
export { BackgroundTasks } from './BackgroundTasks.js';
export type { BackgroundTaskViewerClient, BackgroundTaskViewerProps } from './backgroundTaskView.js';
export { GoalDialog, GoalPanel } from './GoalPanel.js';
export { defaultGoalPanelLabels, getGoalPanelLabels } from './goals.js';
export type { GoalPanelLabels, GoalPanelProps } from './goals.js';
export { ModelParameterFields } from './ModelParameterFields.js';
export { defaultModelParameterLabels, getModelParameterFields, getReasoningEffortLabels, updateModelParameter } from './modelParameters.js';
export type { ModelParameterField, ModelParameterFieldsProps, ModelParameterLabels, ReasoningEffortLabels } from './modelParameters.js';

export { AgentSessionProvider } from './AgentSessionProvider.js';
export type { AgentSessionProviderProps } from './AgentSessionProvider.js';

export { useAgentSession } from './useAgentSession.js';
export { useAgentSessionChatAdapter } from './useAgentSessionChatAdapter.js';
export type { AgentSessionChatAdapterOptions } from './useAgentSessionChatAdapter.js';
export { useAgentSessionCoreAdapter } from './useAgentSessionCoreAdapter.js';
export type { AgentSessionCoreAdapterOptions, AgentSessionCoreChatAdapter, AgentSessionPreparedMessage, AgentSessionSendContext } from './useAgentSessionCoreAdapter.js';

// Reusable chat view
export { AgentChatConfigError, AgentChatHeader, AgentChatShell, AgentChatToolbar } from './AgentChatShell.js';
export type { AgentChatConfigErrorProps, AgentChatErrorPresentation, AgentChatHeaderProps, AgentChatShellProps, AgentChatToolbarProps } from './AgentChatShell.js';
export { AgentChatView } from './AgentChatView.js';
export type { AgentChatActionLabels, AgentChatViewProps } from './AgentChatView.js';
export { ComposerSelector } from './ComposerSelector.js';
export type { ComposerSelectorProps } from './ComposerSelector.js';
export { ExecutionTargetSelector } from './ExecutionTargetSelector.js';
export type { ExecutionTargetSelectorLabels, ExecutionTargetSelectorProps } from './ExecutionTargetSelector.js';
export { DataStream } from './SelectorRings/DataStream.js';
export { arcGeometry, pickerGeometry } from './SelectorRings/geometry.js';
export type { PickerGeometry } from './SelectorRings/geometry.js';
export { RingLayoutContext, SelectorRings } from './SelectorRings/SelectorRings.js';
export type { SelectorRingsLabels, SelectorRingsProps } from './SelectorRings/SelectorRings.js';
export { SelectorWheel } from './SelectorRings/SelectorWheel.js';
export type { ComposerSelectorLabels, SelectorWheelProps, WheelOptions } from './SelectorRings/SelectorWheel.js';
export { useWheelInput, wrapIndex } from './SelectorRings/useWheelInput.js';
export { WikiAttachmentSelector } from './WikiAttachmentSelector.js';
export type { ComposerAction, WikiAttachmentOption, WikiAttachmentSelectorLabels, WikiAttachmentSelectorProps } from './WikiAttachmentSelector.js';
