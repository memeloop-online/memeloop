import { type ChatMessage, conversationEventToMessage, type ConversationMessagePayload } from '../../conversation/index.js';
import type { WorkflowContext } from '../../types.js';
import { normalizeGeneratedConversationMessageForAdmission } from '../../userMessageAdmission.js';
import type { WorkflowCompactionPolicy } from './workflowCompaction.js';

/** Carried by context spreads into script children; installed only for a reviewed turn. */
export const turnToolActivity = Symbol('turnToolActivity');
/** Private to the executing workflow. Never send result bodies to Wiki hook subscribers. */
export const observeToolResult = Symbol('observeToolResult');
export type ToolActivity = Map<string, { name: string; succeeded: number; failed: number }>;

export function requireLocalNodeId(context: WorkflowContext): string {
  const localNodeId = context.localNodeId?.trim();
  if (!localNodeId) {
    throw new Error('Local conversation events require a stable WorkflowContext.localNodeId');
  }
  return localNodeId;
}

/** Atomically append and project one locally originated message event. */
export async function appendLocalMessageEvent(
  context: WorkflowContext & { [turnToolActivity]?: ToolActivity; [observeToolResult]?: WorkflowCompactionPolicy['onToolResult'] },
  input: {
    conversationId: string;
    timestamp?: number;
    message: ConversationMessagePayload;
  },
): Promise<ChatMessage> {
  const originNodeId = requireLocalNodeId(context);
  const timestamp = input.timestamp ?? Date.now();
  const message = normalizeGeneratedConversationMessageForAdmission({
    conversationId: input.conversationId,
    originNodeId,
    timestamp,
    message: input.message,
  });
  const event = await context.storage.appendLocalEvent({
    kind: 'message',
    eventId: message.messageId,
    conversationId: input.conversationId,
    originNodeId,
    timestamp,
    message,
  });
  if (event.kind !== 'message') {
    throw new Error(`storage.appendLocalEvent returned ${event.kind} for a message draft`);
  }
  const saved = conversationEventToMessage(event);
  const activity = context[turnToolActivity];
  if (saved.role === 'tool' && (activity || context[observeToolResult])) {
    for (const part of saved.parts) {
      if (part.type !== 'tool-result') continue;
      context[observeToolResult]?.(part);
      if (!activity) continue;
      const summary = activity.get(part.toolName) ?? { name: part.toolName, succeeded: 0, failed: 0 };
      if (part.isError) summary.failed++;
      else summary.succeeded++;
      activity.set(part.toolName, summary);
    }
  }
  return saved;
}
