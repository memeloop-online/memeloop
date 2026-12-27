import type { AgentLoopStep } from 'memeloop';

/** A message step can contain any provider stream part, not just visible text. */
export function assistantText(step: AgentLoopStep): string | undefined {
  if (step.type !== 'message') return;
  const { data } = step;
  if (typeof data === 'string') return data;
  if (
    !data || typeof data !== 'object' || ('hidden' in data && data.hidden) ||
    ('role' in data && data.role !== 'assistant') || 'toolCalls' in data || 'toolCallId' in data
  ) return;
  if ('type' in data) {
    return data.type === 'text-delta' && 'text' in data && typeof data.text === 'string' ? data.text : undefined;
  }
  return 'content' in data && typeof data.content === 'string' ? data.content : undefined;
}
