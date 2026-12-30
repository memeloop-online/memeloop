import type { ConversationTurn } from '@memeloop/acp/agent';
import { ToolApprovalBroker } from 'memeloop/tools';
import { expect, it } from 'vitest';
import { forwardTurn } from './turn.js';

function fixture(choice?: string) {
  const updates: unknown[] = [];
  const requests: unknown[] = [];
  const turn: ConversationTurn = {
    sessionId: 'session',
    text: 'ask',
    signal: new AbortController().signal,
    async update(event) {
      updates.push(event);
    },
    async permission(request) {
      requests.push(request);
      return choice;
    },
  };
  return { turn, updates, requests };
}

it.each(['allow', 'deny', undefined])('binds one ACP decision (%s) to the exact broker request', async choice => {
  const { turn, requests, updates } = fixture(choice);
  const broker = new ToolApprovalBroker({ runtimeId: 'runtime' });
  const parameters = { file: 'example' };
  const toolName = 'read';
  const toolCallId = 'call';
  const reason = await forwardTurn(turn, async function*({ runId, conversationId }) {
    yield { type: 'message', data: { type: 'tool-input-start', toolName, toolCallId } };
    yield { type: 'message', data: { type: 'tool-call', toolName, toolCallId, input: parameters } };
    yield { type: 'permission_request', data: { tool: toolName, args: parameters } };
    const decision = await broker.requestApproval({
      approvalId: 'approval',
      runtimeId: 'runtime',
      runId: runId!,
      conversationId,
      agentId: conversationId,
      toolName,
      parameters,
      created: new Date(),
    }, { timeoutMs: 1000 });
    expect(decision).toBe(choice ?? 'deny');
    yield { type: 'tool', data: { toolId: toolName, parameters, result: decision, isError: decision !== 'allow' } };
  }, broker);
  expect(reason).toBe('end_turn');
  expect(requests).toMatchObject([{ toolCall: { toolCallId, rawInput: parameters } }]);
  expect(updates).toMatchObject([
    { sessionUpdate: 'tool_call', toolCallId, title: toolName },
    { sessionUpdate: 'tool_call_update', toolCallId, rawInput: parameters },
    { sessionUpdate: 'tool_call_update', toolCallId, status: choice === 'allow' ? 'completed' : 'failed' },
  ]);
  broker.dispose();
});

it.each([{ type: 'finish', finishReason: 'error' }, { status: 'blocked' }, { type: 'error' }])(
  'does not report successful completion on %o',
  async data => {
    await expect(forwardTurn(fixture().turn, async function*() {
      yield { type: 'message', data: 'partial' };
      yield { type: 'status' in data ? 'thinking' : 'message', data };
    }, undefined)).rejects.toThrow('turn failed');
  },
);
