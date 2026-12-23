import { type ChatMessage, conversationEventToMessage, type ConversationMessagePayload } from '../../conversation/index.js';
import type { AgentFrameworkContext } from '../../types.js';
import { normalizeGeneratedConversationMessageForAdmission } from '../../userMessageAdmission.js';

/** Carried by context spreads into script children; installed only for a reviewed turn. */
export const turnToolActivity = Symbol('turnToolActivity');
export type ToolActivity = Map<string, { name: string; succeeded: number; failed: number }>;

export function requireLocalNodeId(context: AgentFrameworkContext): string {
  const localNodeId = context.localNodeId?.trim();
  if (!localNodeId) {
    throw new Error('Local conversation events require a stable AgentFrameworkContext.localNodeId');
  }
  return localNodeId;
}

/** Atomically append and project one locally originated message event. */
export async function appendLocalMessageEvent(
  context: AgentFrameworkContext & { [turnToolActivity]?: ToolActivity },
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
  if (activity && saved.role === 'tool') {
    for (const part of saved.parts) {
      if (part.type !== 'tool-result') continue;
      const summary = activity.get(part.toolName) ?? { name: part.toolName, succeeded: 0, failed: 0 };
      if (part.isError) summary.failed++;
      else summary.succeeded++;
      activity.set(part.toolName, summary);
    }
  }
  return saved;
}
