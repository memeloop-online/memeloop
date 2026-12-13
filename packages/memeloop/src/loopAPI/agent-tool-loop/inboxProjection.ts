import { persistConversationInboxBatch } from '../../agent-management/conversationInboxMessage.js';
import { isConversationInboxDisabled } from '../../tools/defaultToolCapabilities.js';
import type { AgentFrameworkContext } from '../../types.js';
import type { AgentLoopInput } from '../types.js';
import type { AgentToolLoopState } from './contracts.js';
import { requireLocalNodeId } from './localMessageEvent.js';

const frozenBoundaries = new WeakMap<object, { runId: string; iteration: number }>();

/** Claim references at a safe request boundary; persist each tail once so later requests retain their exact prefix. */
export async function freezeConversationInbox(
  context: AgentFrameworkContext,
  input: AgentLoopInput,
  state: Pick<AgentToolLoopState, 'iteration'> & Partial<Pick<AgentToolLoopState, 'definition'>>,
): Promise<void> {
  if (!context.conversationInbox || (state.definition && isConversationInboxDisabled(state.definition))) return;
  input.signal?.throwIfAborted();
  if (context.runCancellation?.has(input.runId ?? '') || context.conversationCancellation?.has(input.conversationId)) return;
  if (!input.runId) throw new Error('conversation_inbox_run_identity_required');
  const frozen = frozenBoundaries.get(state);
  if (frozen?.runId === input.runId && frozen.iteration === state.iteration) return;
  const batchId = JSON.stringify([input.runId, state.iteration + 1]);
  const batch = await context.conversationInbox.freeze({ conversationId: input.conversationId, batchId });
  if (batch.deliveries.length === 0) {
    frozenBoundaries.set(state, { runId: input.runId, iteration: state.iteration });
    return;
  }
  const messageId = `inbox:${JSON.stringify([input.conversationId, batchId])}`;
  if (await context.storage.getMessageById?.(input.conversationId, messageId)) {
    frozenBoundaries.set(state, { runId: input.runId, iteration: state.iteration });
    return;
  }
  await persistConversationInboxBatch(context.storage, batch, messageId, requireLocalNodeId(context));
  frozenBoundaries.set(state, { runId: input.runId, iteration: state.iteration });
}
