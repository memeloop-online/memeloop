import type { ConversationHost, ConversationTurn } from '@memeloop/acp/agent';
import type { WorkflowContext } from 'memeloop';
import { randomUUID } from 'node:crypto';
import { assistantText } from '../chat/assistantText.js';
import type { AgentLoopRunnerFunction } from '../chat/types.js';

export async function forwardTurn(
  turn: ConversationTurn,
  run: AgentLoopRunnerFunction,
  broker: WorkflowContext['toolApprovals'],
): ReturnType<ConversationHost['prompt']> {
  const { sessionId, text, signal } = turn;
  signal.throwIfAborted();
  const runId = randomUUID();
  const pending = new Map<string, string>();
  const findCall = (name: string) => [...pending].find(([, title]) => title === name)?.[0];
  // permission_request is only a preview. The broker creates the authoritative
  // request (including its parameter digest) when the generator advances.
  const unsubscribe = broker?.onApprovalRequest(request => {
    if (request.runId !== runId || request.conversationId !== sessionId) return;
    const title = request.toolName;
    const toolCallId = findCall(title) ?? request.approvalId;
    const resolve = (choice?: string) =>
      broker.resolveApproval({
        ...request,
        decision: !signal.aborted && choice === 'allow' ? 'allow' : 'deny',
      });
    void turn.permission({
      toolCall: { toolCallId, title, rawInput: request.parameters },
      options: [
        { kind: 'reject_once', optionId: 'deny', name: 'Deny' },
        { kind: 'allow_once', optionId: 'allow', name: 'Allow once' },
      ],
    }).then(resolve, () => resolve());
  });
  try {
    for await (const step of run({ conversationId: sessionId, runId, message: text, signal })) {
      signal.throwIfAborted();
      const data = step.data && typeof step.data === 'object' ? step.data as Record<string, unknown> : {};
      if (step.type === 'permission_request') {
        if (!broker) throw new Error('Tool approvals unavailable');
        continue;
      }
      if (step.type === 'thinking' && data.status === 'cancelled') return 'cancelled';
      if (
        data.type === 'error' || data.finishReason === 'error' || data.status === 'error' ||
        data.status === 'failed' || data.status === 'blocked'
      ) throw new Error('MemeLoop turn failed');
      const chunk = assistantText(step);
      if (chunk) await turn.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } });
      const start = step.type === 'message' && (data.type === 'tool-input-start' || data.type === 'tool-call');
      const result = step.type === 'tool' || (step.type === 'message' && data.type === 'tool-result');
      if ((!start && !result) || data.hidden) continue;
      const name = data.toolName ?? data.toolId;
      const title = typeof name === 'string' ? name : 'MemeLoop tool';
      const toolCallId = typeof data.toolCallId === 'string' ? data.toolCallId : findCall(title) ?? randomUUID();
      const rawInput = data.input ?? data.parameters;
      if (!pending.has(toolCallId)) {
        await turn.update({ sessionUpdate: 'tool_call', toolCallId, title, rawInput, status: 'in_progress' });
        pending.set(toolCallId, title);
      } else if (start && rawInput !== undefined) {
        await turn.update({ sessionUpdate: 'tool_call_update', toolCallId, rawInput });
      }
      if (result) {
        pending.delete(toolCallId);
        const output = data.output as { type?: string } | undefined;
        const failed = data.isError || output?.type === 'error-text' || output?.type === 'error-json';
        await turn.update({ sessionUpdate: 'tool_call_update', toolCallId, rawOutput: data.result ?? data.output, status: failed ? 'failed' : 'completed' });
      }
    }
    return 'end_turn';
  } finally {
    unsubscribe?.();
    broker?.cancelPendingApprovals({ runId, conversationId: sessionId });
  }
}
