import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../../conversation/types.js';
import { boundConversationMessageProjectionForList, projectConversationMessageForList } from '../conversationPaging.js';
import { projectConversationToolActivity, readConversationToolActivity } from '../toolActivity.js';

describe('bounded tool activity', () => {
  it.each(
    [
      ['agent-delegate', { summary: 'Child answer' }, 'Child answer'],
      ['conversation-send', { delivery: { messages: [{ preview: 'Question' }] } }, 'Question'],
      ['conversation-read-messages', { items: [{ content: 'Question' }, { content: 'Answer' }] }, 'Question\n\nAnswer'],
    ] as const,
  )('separates %s display text from the model result and anchor', (toolName, output, expected) => {
    const conversationRef = { conversationId: 'target', title: 'Project', messageId: 'anchor' };
    const payload = { ...output, conversationRef };
    const content = JSON.stringify(payload);
    const source: ChatMessage = {
      messageId: 'result',
      conversationId: 'source',
      turnId: 'turn',
      originNodeId: 'node',
      originSequence: 1,
      timestamp: 1,
      lamportClock: 1,
      role: 'tool',
      content,
      parts: [{ type: 'tool-result', toolName, toolCallId: 'call', result: content, payload }],
    };
    const row = projectConversationMessageForList(source, 48000);
    expect(row.content).toBe(expected);
    expect(readConversationToolActivity(row.metadata?.toolActivity)[0].conversationRef).toEqual(conversationRef);
    expect(source.content).toBe(content);
  });
  it('projects commands and results with stable invocation identity', () => {
    expect(projectConversationToolActivity([
      { type: 'tool-call', toolCallId: 'one', parentCallId: 'script', toolName: 'read', arguments: { title: 'p' } },
      {
        type: 'tool-result',
        toolCallId: 'one',
        parentCallId: 'script',
        toolName: 'read',
        parameters: { title: 'p' },
        result: 'output',
        payload: { conversationRef: { conversationId: 'b', messageId: 'm', title: 'Research' } },
        isError: true,
      },
    ])).toEqual([
      { kind: 'call', name: 'read', callId: 'one', parentCallId: 'script', input: '{"title":"p"}' },
      {
        kind: 'result',
        name: 'read',
        callId: 'one',
        parentCallId: 'script',
        input: '{"title":"p"}',
        isError: true,
        conversationRef: { conversationId: 'b', messageId: 'm', title: 'Research' },
      },
    ]);
  });
  it('bounds large arguments, excessive calls, and malformed metadata', () => {
    const parts = Array.from({ length: 100 }, (_, index) => ({
      type: 'tool-call' as const,
      toolCallId: String(index),
      toolName: 'exec',
      arguments: { value: 'x'.repeat(10000) },
    }));
    const result = projectConversationToolActivity(parts);
    expect(result).toHaveLength(16);
    expect(result[0]).toMatchObject({ inputTruncated: true });
    expect(result[0]).not.toHaveProperty('input');
    expect(readConversationToolActivity([{ kind: 'unknown', name: 'exec' }])).toEqual([]);
  });
  it('survives re-projection and drops optional activity when a smaller budget requires it', () => {
    const source: ChatMessage = {
      messageId: 'm',
      turnId: 't',
      conversationId: 'c',
      originNodeId: 'n',
      originSequence: 1,
      lamportClock: 1,
      timestamp: 1,
      role: 'tool',
      content: 'result',
      parts: [{ type: 'tool-result', toolName: 'exec', parameters: { command: 'x'.repeat(1000) }, result: 'result' }],
    };
    const projected = projectConversationMessageForList(source, 48000);
    expect(readConversationToolActivity(projected.metadata?.toolActivity)).toHaveLength(1);
    expect(boundConversationMessageProjectionForList(projected, 48000)).toEqual(projected);
    const bounded = boundConversationMessageProjectionForList(projected, 700);
    expect(new TextEncoder().encode(JSON.stringify(bounded)).length).toBeLessThanOrEqual(700);
    expect(bounded.metadata?.toolActivity).toBeUndefined();
    const error = { ...source, parts: [{ type: 'tool-result' as const, toolName: 'exec', parameters: { value: 'x'.repeat(1000) }, result: 'failed', isError: true }] };
    expect(boundConversationMessageProjectionForList(projectConversationMessageForList(error, 48000), 700).metadata?.isError).toBe(true);
    const spoofed = projectConversationMessageForList({
      ...source,
      parts: [],
      metadata: { toolActivity: [{ kind: 'call', name: 'fake' }], unknownPrivatePayload: 'must not enter the list' },
    }, 48000);
    expect(spoofed.metadata).toBeUndefined();
  });
});

it('keeps only tool metadata when the host supports bounded detail reads', () => {
  const source: ChatMessage = {
    messageId: 'm',
    turnId: 't',
    conversationId: 'c',
    originNodeId: 'n',
    originSequence: 1,
    timestamp: 1,
    lamportClock: 1,
    role: 'tool',
    content: 'private-output'.repeat(100000),
    parts: [{ type: 'tool-result', toolName: 'inspect', toolCallId: 'call', result: 'private-output'.repeat(100000), parameters: { query: 'private-input' } }],
  };
  const row = projectConversationMessageForList(source, 256 * 1024, { detailAvailable: true });
  expect(row.content).toBe('');
  expect(JSON.stringify(row)).not.toContain('private-');
  expect(Buffer.byteLength(JSON.stringify(row))).toBeLessThan(2048);
  expect(row.metadata?.displayTruncation).toMatchObject({ contentTruncated: true, capability: 'detail' });
  expect(readConversationToolActivity(row.metadata?.toolActivity)).toEqual([{ kind: 'result', name: 'inspect', callId: 'call', inputTruncated: true }]);
});
