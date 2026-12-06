import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { ConversationMessageListProjection } from 'memeloop';
import React from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { AgentChatView } from '../agent/AgentChatView.js';
import { buildWorkDisclosure } from '../chat/thread/workDisclosureModel.js';
import type { MemeLoopChatAdapter } from '../chat/types.js';

function message(
  id: string,
  role: ConversationMessageListProjection['role'],
  content: string,
  extra: Partial<ConversationMessageListProjection> = {},
): ConversationMessageListProjection {
  return { messageId: id, turnId: 'user', conversationId: 'conversation', originNodeId: 'node', originSequence: 1, timestamp: 1, lamportClock: 1, role, content, ...extra };
}
const user = message('user', 'user', 'Find the answer');
const process = message('process', 'assistant', 'I will inspect the wiki.');
const tool = (id: string) => message(id, 'tool', `Result ${id}`, { metadata: { toolActivity: [{ kind: 'result', name: 'wiki-search', callId: id, input: '{"query":"test"}' }] } });
const final = message('final', 'assistant', 'Here is the final answer.');
const messages = [user, process, tool('a'), tool('b'), final];
const tree = (rows: readonly ConversationMessageListProjection[], running = false, more = false) =>
  buildWorkDisclosure(rows.map((value, index) => ({ message: value, index })), { isRunning: running, hasMoreAfter: more });
const adapter = (running = false, rows = messages): MemeLoopChatAdapter => ({
  conversationId: 'conversation',
  messages: rows,
  isRunning: running,
  isLoading: false,
  error: null,
  sendMessage: vi.fn(async () => {}),
  cancel: vi.fn(async () => {}),
  deleteTurn: vi.fn(async () => {}),
  retryTurn: vi.fn(async () => {}),
});

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
});
afterAll(() => vi.unstubAllGlobals());

describe('work disclosure', () => {
  it('folds process through the last tool, keeping all trailing summaries visible', () => {
    const result = tree([...messages, message('final2', 'assistant', 'More conclusions')]);
    expect(result.map(node => node.kind)).toEqual(['message', 'work', 'message', 'message']);
    expect(result[1]).toMatchObject({ steps: 2, children: [{ kind: 'message' }, { kind: 'tools', steps: 2 }] });
  });

  it('does not wrap a single tool or plain text conversation in a tool group', () => {
    expect(tree([user, tool('a'), final])[1]).toMatchObject({ kind: 'work', children: [{ kind: 'tool' }] });
    expect(tree([user, final]).map(node => node.kind)).toEqual(['message', 'message']);
  });

  it('keeps live and clipped turns unfolded', () => {
    expect(tree(messages, true).some(node => node.kind === 'work')).toBe(false);
    expect(tree(messages, false, true).some(node => node.kind === 'work')).toBe(false);
    expect(tree(messages.slice(1)).some(node => node.kind === 'work')).toBe(false);
  });

  it('counts command/result pairs once and separates groups at commentary', () => {
    const call = message('call', 'assistant', '', { metadata: { toolActivity: [{ kind: 'call', name: 'wiki-search', callId: 'a' }] } });
    expect(tree([user, call, tool('a'), final])[1]).toMatchObject({ steps: 1 });
    expect(tree([user, tool('a'), process, tool('b')], true).map(node => node.kind)).toEqual(['message', 'tool', 'message', 'tool']);
    const agent = { ...call, role: 'agent' as const, content: 'Inspecting the wiki' };
    expect(tree([user, agent, tool('a'), tool('b')], true)[1]).toMatchObject({ kind: 'message', row: { message: agent } });
  });

  it('keeps unanswered questions visible and folds tool failures into completed work', () => {
    const question = message('question', 'tool', '', { presentations: [{ kind: 'tool-result', toolName: 'ask-question', detailAvailable: false }] });
    expect(tree([user, tool('a'), question]).map(node => node.kind)).toEqual(['message', 'tool', 'tool']);
    const failed = message('failed', 'tool', 'Failed', { metadata: { toolActivity: [{ kind: 'result', name: 'wiki-search', isError: true }] } });
    expect(tree([user, failed, final])[1]).toMatchObject({ kind: 'work', children: [{ kind: 'tool', entry: { results: [{ row: { message: failed } }] } }] });
    const error = message('run-error', 'error', 'Failed');
    expect(tree([user, failed, error]).at(-1)).toMatchObject({ kind: 'message', row: { message: error } });
  });

  it('navigates to the question without creating extra markers for work in the same turn', async () => {
    const call = message('call', 'assistant', '', { metadata: { toolActivity: [{ kind: 'call', name: 'wiki-search', callId: 'b', input: '{"query":"second"}' }] } });
    const rows = [user, process, tool('a'), call, tool('b'), final];
    const items = rows.filter(row => row.role === 'user' || row.role === 'assistant').map((row, index) => ({
      kind: 'message' as const,
      entryId: row.messageId,
      messageId: row.messageId,
      turnId: row.turnId,
      conversationId: row.conversationId,
      cursor: row.messageId,
      timestamp: 1,
      lamportClock: 1,
      originNodeId: 'node',
      entryIndex: index,
      turnIndex: 0,
      role: row.role as 'user' | 'assistant',
      actorId: row.role,
      actorLabel: row.role,
      preview: row.content,
    }));
    render(
      <AgentChatView
        adapter={{
          ...adapter(false, rows),
          timeline: { reset: false, revision: 'r', items, totalMessages: items.length, totalTurns: 1, totalEntries: items.length, hasMoreBefore: false, hasMoreAfter: false },
        }}
      />,
    );
    const work = screen.getByTestId('work-disclosure');
    const rail = screen.getByTestId('conversation-timeline');
    const markers = rail.querySelectorAll('[data-timeline-message-id]');
    expect(markers).toHaveLength(1);
    fireEvent.click(markers[0]);
    await waitFor(() => {
      expect(document.activeElement).toHaveAttribute('data-memeloop-message-id', user.messageId);
    });
    expect(work).not.toHaveAttribute('open');
  });

  it('transitions from live tools to collapsed work and supports all disclosure layers', () => {
    const view = render(<AgentChatView adapter={adapter(true)} />);
    expect(screen.queryByTestId('work-disclosure')).toBeNull();
    expect(screen.getByTestId('assistant-run-status')).toBeVisible();
    expect(screen.getByTestId('tool-group-disclosure')).not.toHaveAttribute('open');
    view.rerender(<AgentChatView adapter={adapter()} />);
    const work = screen.getByTestId('work-disclosure');
    expect(work).not.toHaveAttribute('open');
    expect(screen.getByText(final.content)).toBeVisible();
    fireEvent.click(within(work).getByText('Worked 2 steps'));
    expect(work).toHaveAttribute('open');
    const group = within(work).getByTestId('tool-group-disclosure');
    expect(group).not.toHaveAttribute('open');
    fireEvent.click(within(group).getByText('2 tool calls'));
    expect(group).toHaveAttribute('open');
    const individual = within(group).getAllByTestId('tool-disclosure')[0];
    expect(individual).not.toHaveAttribute('open');
    fireEvent.click(individual.querySelector('summary')!);
    expect(individual).toHaveAttribute('open');
    expect(within(individual).getByTestId('tool-call-input')).toHaveTextContent('query: test');
    expect(within(individual).getByText('Result a')).toBeVisible();
  });
  it('keeps the first question in a server-bounded page and pairs results from a batch in call order', async () => {
    const call = message('batch', 'assistant', '', {
      metadata: {
        toolActivity: ['a', 'b'].map(id => ({ kind: 'call', name: 'wiki-search', callId: id, input: JSON.stringify({ query: id }) })),
      },
    });
    const large = '\n'.repeat(950).concat('Preview of large output');
    const rows = [
      user,
      call,
      { ...tool('b'), content: 'Second result' },
      {
        ...tool('a'),
        content: 'Preview of large output',
        metadata: {
          ...tool('a').metadata,
          displayTruncation: {
            truncated: true,
            originalCharacterCount: 10000,
            originalEstimatedBytes: 10000,
            originalEstimatedRenderRows: 1000,
            contentTruncated: true,
            omittedFields: [],
            capability: 'detail',
          },
        },
      },
      ...Array.from({ length: 7 }, (_, index) => message(`extra-${index}`, 'tool', large)),
      final,
    ];
    render(
      <AgentChatView
        adapter={{
          ...adapter(false, rows),
          loadMoreBefore: vi.fn(),
          loadMoreAfter: vi.fn(),
          loadMessageDetail: vi.fn(async () => ({ text: 'Complete first result', itemCount: 1, truncated: false })),
        }}
      />,
    );
    expect(screen.getByText(user.content)).toBeVisible();
    const work = screen.getByTestId('work-disclosure');
    fireEvent.click(work.querySelector('summary')!);
    const group = within(work).getByTestId('tool-group-disclosure');
    fireEvent.click(group.querySelector('summary')!);
    const [first, second] = within(group).getAllByTestId('tool-disclosure');
    fireEvent.click(first.querySelector('summary')!);
    fireEvent.click(second.querySelector('summary')!);
    expect(within(first).getByTestId('tool-call-input')).toHaveTextContent('query: a');
    expect(within(second).getByTestId('tool-call-result')).toHaveTextContent('Second result');
    expect(within(first).getByText('Preview of large output')).toBeVisible();
    fireEvent.click(within(first).getByRole('button', { name: 'Show details' }));
    expect(await within(first).findByText('Complete first result')).toBeVisible();
    expect(within(first).queryByText('Preview of large output')).toBeNull();
  });
});
