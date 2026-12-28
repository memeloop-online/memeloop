import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { type ConversationMessageListProjection, projectConversationMessageForList } from 'memeloop';
import React from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { AgentChatView } from '../agent/AgentChatView.js';
import { AgentSessionProvider } from '../agent/AgentSessionProvider.js';
import { useAgentSessionCoreAdapter } from '../agent/useAgentSessionCoreAdapter.js';
import type { MemeLoopMessageDetailRequest } from '../chat/messageDetail.js';
import { ToolCallCard } from '../chat/thread/ToolCallCard.js';
import { buildWorkDisclosure, toolConversationReferences } from '../chat/thread/workDisclosureModel.js';
import type { MemeLoopChatAdapter } from '../chat/types.js';
import { pagedToolConversation } from './fixtures/pagedToolConversation.js';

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
const tool = (id: string, name = 'inspect') => message(id, 'tool', `Result ${id}`, { metadata: { toolActivity: [{ kind: 'result', name, callId: id, input: '{"query":"test"}' }] } });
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
  it('keeps a captionless assistant attachment visible between a tool call and its result', async () => {
    const attachment = { contentHash: `sha256:${'a'.repeat(64)}`, filename: 'movie.mp4', mimeType: 'video/mp4', size: 48 * 1024 * 1024 };
    const delivery = projectConversationMessageForList({
      ...message('delivery', 'assistant', ''),
      parts: [{ type: 'attachment', attachment }],
      attachments: [attachment],
    }, 8192);
    const call = message('call', 'assistant', '', { metadata: { toolActivity: [{ kind: 'call', name: 'artifact-submit', callId: 'submit' }] } });
    const openAttachment = vi.fn(async () => {});
    const chat = adapter(false, [user, call, delivery, tool('submit', 'artifact-submit'), final]);
    chat.loadVisibleAttachments = async ({ identity, revision }) => ({ identity, revision, attachments: [], files: [attachment] });
    chat.openAttachment = openAttachment;
    const { container } = render(<AgentChatView adapter={chat} />);
    const file = await screen.findByTestId('message-file-attachment');
    expect(file.closest('[data-testid="assistant-message"]')).not.toBeNull();
    expect(file.closest('[data-testid="assistant-message"]')).not.toHaveTextContent('…');
    expect(file).toHaveTextContent('48 MiB');
    expect(container.querySelector('video')).toBeNull();
    expect(openAttachment).not.toHaveBeenCalled();
    fireEvent.click(within(file).getByRole('button', { name: /movie.mp4/ }));
    await waitFor(() => {
      expect(openAttachment).toHaveBeenCalledWith(expect.objectContaining({
        reference: attachment,
        identity: expect.objectContaining({ messageId: 'delivery', conversationId: 'conversation' }),
      }));
    });
  });

  it('keeps a workflow reminder and the preliminary reply inside the work for that turn', () => {
    const review = message('review', 'agent', 'Check the sources.', { metadata: { workflowInput: 'research.verify@1' } });
    const result = tree([user, process, review, final]);
    expect(result.map(node => node.kind)).toEqual(['message', 'work', 'message']);
    expect(result[1]).toMatchObject({ steps: 2, children: [{ row: { message: process } }, { row: { message: review } }] });
    expect(result[2]).toMatchObject({ row: { message: final } });
  });

  it('folds process through the last tool, keeping all trailing summaries visible', () => {
    const result = tree([...messages, message('final2', 'assistant', 'More conclusions')]);
    expect(result.map(node => node.kind)).toEqual(['message', 'work', 'message', 'message']);
    expect(result[1]).toMatchObject({ steps: 3, children: [{ kind: 'message' }, { kind: 'tool' }, { kind: 'tool' }] });
  });

  it('does not wrap a single tool or plain text conversation in a tool group', () => {
    expect(tree([user, tool('a'), final]).map(node => node.kind)).toEqual(['message', 'tool', 'message']);
    expect(tree([user, final]).map(node => node.kind)).toEqual(['message', 'message']);
  });

  it('keeps live and clipped turns unfolded', () => {
    expect(tree(messages, true).some(node => node.kind === 'work')).toBe(false);
    expect(tree(messages, false, true).some(node => node.kind === 'work')).toBe(false);
    expect(tree(messages.slice(1)).some(node => node.kind === 'work')).toBe(false);
  });

  it('counts command/result pairs once and separates groups at commentary', () => {
    const call = message('call', 'assistant', '', { metadata: { toolActivity: [{ kind: 'call', name: 'inspect', callId: 'a' }] } });
    expect(tree([user, call, tool('a'), final]).map(node => node.kind)).toEqual(['message', 'tool', 'message']);
    expect(tree([user, tool('a'), process, tool('b')], true).map(node => node.kind)).toEqual(['message', 'tool', 'message', 'tool']);
    const agent = { ...call, role: 'agent' as const, content: 'Inspecting the wiki' };
    expect(tree([user, agent, tool('a'), tool('b')], true)[1]).toMatchObject({ kind: 'message', row: { message: agent } });
  });

  it('keeps unanswered questions visible and folds tool failures into completed work', () => {
    const question = message('question', 'tool', '', { presentations: [{ kind: 'tool-result', toolName: 'ask-question', detailAvailable: false }] });
    expect(tree([user, tool('a'), question]).map(node => node.kind)).toEqual(['message', 'tool', 'tool']);
    const failed = message('failed', 'tool', 'Failed', { metadata: { toolActivity: [{ kind: 'result', name: 'wiki-search', isError: true }] } });
    expect(tree([user, failed, final])[1]).toMatchObject({ kind: 'tool', entry: { results: [{ row: { message: failed } }] } });
    const error = message('run-error', 'error', 'Failed');
    expect(tree([user, failed, error]).at(-1)).toMatchObject({ kind: 'message', row: { message: error } });
  });

  it('pairs a result with its call across intervening commentary', () => {
    const call = message('call', 'assistant', '', { metadata: { toolActivity: [{ kind: 'call', name: 'inspect', callId: 'a' }] } });
    const result = tree([user, call, process, tool('a'), final]);
    expect(result[1]).toMatchObject({
      kind: 'work',
      steps: 2,
      children: [
        { kind: 'tool', entry: { results: [{ row: { message: { messageId: 'a' } } }] } },
        { kind: 'message', row: { message: process } },
      ],
    });
  });

  it('keeps a projected question interactive when the raw tool output is paged', async () => {
    const question = message('question', 'tool', 'bounded raw question', {
      presentations: [{
        kind: 'tool-result',
        toolName: 'ask-question',
        detailAvailable: true,
        payload: { type: 'ask-question', questionId: 'q', question: 'Choose', inputType: 'single-select', options: [{ label: 'Alpha' }, { label: 'Beta' }] },
      }],
      metadata: {
        toolActivity: [{ kind: 'result', name: 'ask-question', callId: 'q', input: '{"query":"raw arguments"}' }],
        displayTruncation: {
          truncated: true,
          contentTruncated: true,
          originalCharacterCount: 437,
          originalEstimatedBytes: 437,
          originalEstimatedRenderRows: 1,
          omittedFields: ['parts'],
          capability: 'detail',
        },
      },
    });
    const loadMessageDetail = vi.fn(async () => ({ text: 'raw JSON', itemCount: 1, truncated: false }));
    const resolveAskQuestion = vi.fn(async () => {});
    render(<AgentChatView adapter={{ ...adapter(false, [user, tool('a'), question]), resolveAskQuestion, loadMessageDetail }} />);
    expect(await screen.findByTestId('ask-question-option-0')).toBeEnabled();
    expect(screen.queryByText(/raw arguments|bounded raw question/)).toBeNull();
    expect(loadMessageDetail).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('ask-question'));
    expect(await screen.findByText('raw JSON')).toBeVisible();
    expect(screen.getByTestId('tool-call-input')).toHaveTextContent('raw arguments');
    expect(screen.getAllByTestId('ask-question-container')).toHaveLength(1);
    fireEvent.click(screen.getByText('ask-question'));
    await waitFor(() => {
      expect(screen.queryByText('raw JSON')).toBeNull();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }));
    expect(await screen.findByText('Answered')).toBeVisible();
    expect(resolveAskQuestion).toHaveBeenCalledWith('q', 'Alpha');
    expect(screen.getByRole('button', { name: 'Beta' })).toBeDisabled();
    expect(screen.queryByTestId('tool-call-input')).toBeNull();
    expect(loadMessageDetail).toHaveBeenCalledTimes(1);
  });

  it('keeps a question visible when an answered projection arrives and on history reload', async () => {
    const question = message('question', 'tool', 'raw question', {
      presentations: [{
        kind: 'tool-result',
        toolName: 'ask-question',
        detailAvailable: false,
        payload: { type: 'ask-question', questionId: 'q', question: 'Explain', inputType: 'text' },
      }],
    });
    const resolveAskQuestion = vi.fn();
    const chat = (answered: boolean) => (
      <AgentChatView adapter={{ ...adapter(false, [user, process, tool('a'), { ...question, metadata: { askQuestionAnswered: answered } }, final]), resolveAskQuestion }} />
    );
    const view = render(chat(false));
    const input = await screen.findByRole('textbox', { name: '' });
    fireEvent.change(input, { target: { value: 'draft' } });
    fireEvent.click(screen.getByText('ask-question'));
    expect(await screen.findByText('raw question')).toBeVisible();
    fireEvent.click(screen.getByText('ask-question'));
    await waitFor(() => {
      expect(screen.queryByText('raw question')).toBeNull();
    });
    expect(input).toHaveValue('draft');
    view.rerender(chat(true));
    expect(await screen.findByText('Answered')).toBeVisible();
    expect(input).toBeDisabled();
    view.unmount();
    render(chat(true));
    expect(await screen.findByText('Explain')).toBeVisible();
    expect(screen.getByText('Answered')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Submit' })).toBeDisabled();
    expect(screen.queryByText('raw question')).toBeNull();
    expect(resolveAskQuestion).not.toHaveBeenCalled();
  });

  it('keeps nested host presentations actionable across work and raw disclosure toggles', async () => {
    const calls = message('call', 'assistant', '', {
      metadata: {
        toolActivity: [
          { kind: 'call', name: 'script', callId: 'parent', input: '{"command":"private script"}' },
          { kind: 'call', name: 'chart', callId: 'child', parentCallId: 'parent', input: '{"title":"private title"}' },
        ],
      },
    });
    const result = message('result', 'tool', 'raw points', {
      metadata: { toolActivity: [{ kind: 'result', name: 'chart', callId: 'child' }] },
      presentations: [{ kind: 'tool-result', toolName: 'chart', payload: { count: 2 }, detailAvailable: false }],
    });
    const action = vi.fn();
    const renderers = { chart: () => <button onClick={action}>Inspect points</button> };
    const chat = (running: boolean) => <AgentChatView adapter={adapter(running, [user, tool('a'), calls, result, final])} toolResultRenderers={renderers} />;
    const view = render(chat(true));
    expect(await screen.findByRole('button', { name: 'Inspect points' })).toBeVisible();
    view.rerender(chat(false));
    expect(screen.queryByText(/private title|private script|raw points/)).toBeNull();
    fireEvent.click(screen.getByText('chart'));
    expect(await screen.findByText('raw points')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Inspect points' }));
    expect(action).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/private script/)).toBeNull();
  });

  it('shows live tool target identity while preserving the stored title and message anchor', async () => {
    const reference = Object.freeze({ conversationId: 'target', messageId: 'anchor', title: 'Historical title' });
    const entry = {
      key: 'target-call',
      name: 'sendMessage',
      results: [],
      call: { row: { message: user, index: 0 }, index: 0, activity: { kind: 'call' as const, name: 'sendMessage', conversationRef: reference } },
    };
    const release = vi.fn();
    const observeConversation = vi.fn(() => release);
    const navigate = vi.fn();
    const participants = { observeConversation, byConversationId: { target: { id: 'target', name: 'Live title', avatarUrl: 'https://example.test/old.png' } } };
    const view = render(<ToolCallCard entry={entry} isRunning={false} participants={participants} onOpenToolConversation={navigate} />);
    expect(observeConversation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('sendMessage'));
    expect(await screen.findByRole('button', { name: 'Open Live title' })).toBeVisible();
    expect(screen.getByRole('img', { name: 'Live title' })).toHaveAttribute('src', 'https://example.test/old.png');
    view.rerender(
      <ToolCallCard
        entry={entry}
        isRunning={false}
        participants={{ ...participants, byConversationId: { target: { id: 'target', name: 'Renamed', avatarUrl: 'https://example.test/new.png' } } }}
        onOpenToolConversation={navigate}
      />,
    );
    expect(screen.getByRole('img', { name: 'Renamed' })).toHaveAttribute('src', 'https://example.test/new.png');
    fireEvent.click(screen.getByRole('button', { name: 'Open Renamed' }));
    await waitFor(() => {
      expect(navigate).toHaveBeenCalledWith(reference);
    });
    expect(reference.title).toBe('Historical title');
    expect(observeConversation).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('sendMessage'));
    await waitFor(() => {
      expect(release).toHaveBeenCalledTimes(1);
    });
  });

  it('keeps nested results beside their own call, navigating by stable conversation ID', async () => {
    const call = message('calls', 'assistant', '', {
      metadata: {
        toolActivity: [
          { kind: 'call', name: 'script', callId: 'parent' },
          { kind: 'call', name: 'wiki-search', callId: 'a', parentCallId: 'parent', conversationRef: { conversationId: 'child-id', title: 'Child chat' } },
        ],
      },
    });
    const result = tree([user, call, { ...tool('a', 'wiki-search'), content: '**Result a**' }, final]);
    const node = result[1];
    expect(node.kind).toBe('tool');
    if (node.kind !== 'tool') throw new Error('Expected parent call');
    expect(node.entry.results).toHaveLength(0);
    expect(node.entry.children).toHaveLength(1);
    const navigate = vi.fn();
    const loadMessageDetail = vi.fn();
    const view = render(<ToolCallCard entry={node.entry} isRunning={false} onOpenToolConversation={navigate} loadMessageDetail={loadMessageDetail} />);
    expect(view.getByText('wiki-search')).toBeVisible();
    expect(view.getByText('Result a')).toBeVisible();
    expect(loadMessageDetail).not.toHaveBeenCalled();
    fireEvent.click(await view.findByRole('button', { name: 'Open Child chat' }));
    await waitFor(() => {
      expect(navigate).toHaveBeenCalledWith({ conversationId: 'child-id', title: 'Child chat' });
    });
    fireEvent.click(view.getByText('wiki-search'));
    expect(await view.findByTestId('tool-call-result')).toHaveTextContent('**Result a**');
    fireEvent.click(view.getByText('wiki-search'));
    await waitFor(() => {
      expect(view.queryByTestId('tool-call-result')).toBeNull();
    });
    expect(view.getByText('Result a')).toBeVisible();
    expect(loadMessageDetail).not.toHaveBeenCalled();
  });

  it('keeps missing parents and cyclic ancestry visible without inventing calls outside the resident page', () => {
    const calls = message('calls', 'assistant', '', {
      metadata: {
        toolActivity: [
          { kind: 'call', name: 'one', callId: 'a', parentCallId: 'b' },
          { kind: 'call', name: 'two', callId: 'b', parentCallId: 'a' },
          { kind: 'call', name: 'three', callId: 'c', parentCallId: 'outside-page' },
        ],
      },
    });
    const node = tree([user, calls, final])[1];
    expect(node).toMatchObject({ kind: 'work', steps: 3 });
    if (node.kind !== 'work') throw new Error('Expected work');
    expect(node.children.slice(0, 2).every(child => child.kind === 'tool' && !child.entry.children)).toBe(true);
    expect(node.children[2]).toMatchObject({ kind: 'tool', entry: { unloadedCallId: 'outside-page', children: [{ name: 'three' }] } });
  });

  it('rejects oversized navigation metadata and does not parse result text as a reference', () => {
    const result = tree([
      user,
      message('tool', 'tool', '{"conversationId":"untrusted"}', {
        metadata: {
          toolActivity: [
            { kind: 'result', name: 'task', conversationRef: { conversationId: 'x'.repeat(513) } },
          ],
        },
      }),
      final,
    ])[1];
    if (result.kind !== 'tool') throw new Error('Expected tool');
    expect(toolConversationReferences(result.entry)).toEqual([]);
  });

  it('navigates to the question without creating extra markers for work in the same turn', async () => {
    const call = message('call', 'assistant', '', { metadata: { toolActivity: [{ kind: 'call', name: 'inspect', callId: 'b', input: '{"query":"second"}' }] } });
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

  it('gives completed work one summary and renders each tool result when opened', async () => {
    const view = render(<AgentChatView adapter={adapter(true)} />);
    expect(screen.queryByTestId('work-disclosure')).toBeNull();
    expect(screen.getByTestId('assistant-run-status')).toBeVisible();
    expect(screen.getByTestId('assistant-run-status')).not.toHaveClass('MuiPaper-root');
    expect(screen.getByTestId('tool-group-disclosure')).not.toHaveAttribute('open');
    view.rerender(<AgentChatView adapter={adapter()} />);
    const work = screen.getByTestId('work-disclosure');
    expect(work).not.toHaveAttribute('open');
    expect(within(work).queryByText(process.content)).toBeNull();
    expect(within(work).queryAllByTestId('tool-disclosure')).toHaveLength(0);
    expect(screen.getByText(final.content)).toBeVisible();
    fireEvent.click(within(work).getByText('Worked 3 steps'));
    expect(work).toHaveAttribute('open');
    expect(within(work).queryByTestId('tool-group-disclosure')).toBeNull();
    expect(within(work).getByText(process.content)).toBeVisible();
    const individual = within(work).getAllByTestId('tool-disclosure')[0];
    expect(individual).not.toHaveAttribute('open');
    expect(within(individual).queryByTestId('tool-call-result')).toBeNull();
    fireEvent.click(individual.querySelector('summary')!);
    expect(individual).toHaveAttribute('open');
    expect(await within(individual).findByTestId('tool-call-input')).toHaveTextContent('query: test');
    expect(within(individual).getByText('Result a')).toBeVisible();
  });
  it('keeps the first question in a server-bounded page and pairs results from a batch in call order', async () => {
    const call = message('batch', 'assistant', '', {
      metadata: {
        toolActivity: ['a', 'b'].map(id => ({ kind: 'call', name: 'inspect', callId: id, input: JSON.stringify({ query: id }) })),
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
    fireEvent.click(within(work).getByText('9 tool calls'));
    const [first, second] = within(work).getAllByTestId('tool-disclosure');
    fireEvent.click(first.querySelector('summary')!);
    fireEvent.click(second.querySelector('summary')!);
    expect(await within(first).findByTestId('tool-call-input')).toHaveTextContent('query: a');
    expect(await within(second).findByTestId('tool-call-result')).toHaveTextContent('Second result');
    expect(within(first).queryByRole('button', { name: 'Show details' })).toBeNull();
    expect(await within(first).findByText('Complete first result')).toBeVisible();
    expect(within(first).queryByText('Preview of large output')).toBeNull();
  });
  it('measures lazy residency and aborts hidden detail reads for a million-byte tool result', async () => {
    // Reuse this suite's bounded row/adapter fixtures; the full value belongs
    // to the host detail store and is never passed to the renderer adapter.
    const storedOutput = 'z'.repeat(1_000_000);
    const calls = Array.from({ length: 23 }, (_, index) =>
      message(`call-${index}`, 'assistant', '', {
        metadata: { toolActivity: [{ kind: 'call', name: index === 0 ? 'script' : 'inspect', callId: String(index), ...(index === 0 ? {} : { parentCallId: '0' }) }] },
      }));
    const results = calls.map((_, index) =>
      message(`result-${index}`, 'tool', `Bounded result ${index}`, {
        metadata: {
          toolActivity: [{ kind: 'result', name: index === 0 ? 'script' : 'inspect', callId: String(index) }],
          ...(index !== 1
            ? {}
            : {
              displayTruncation: {
                truncated: true,
                originalCharacterCount: storedOutput.length,
                originalEstimatedBytes: storedOutput.length,
                originalEstimatedRenderRows: 1000,
                contentTruncated: true,
                omittedFields: [],
                capability: 'detail',
              },
            }),
        },
      })
    );
    const rows = [user, process, ...calls, ...results, final];
    const requests: MemeLoopMessageDetailRequest[] = [];
    let readBytes = 0;
    const loadMessageDetail = vi.fn(async (_message, request: MemeLoopMessageDetailRequest) => {
      requests.push(request);
      if (request.cursor) {
        return new Promise<never>((_resolve, reject) => {
          request.signal.addEventListener('abort', () => {
            reject(new DOMException('Hidden', 'AbortError'));
          }, { once: true });
        });
      }
      const text = storedOutput.slice(0, Math.min(request.maxBytes, 32 * 1024));
      readBytes += new TextEncoder().encode(text).byteLength;
      return { text, itemCount: 1, truncated: true, nextCursor: String(text.length) };
    });
    const view = render(<AgentChatView adapter={{ ...adapter(false, rows), loadMessageDetail }} />);
    const work = screen.getByTestId('work-disclosure');
    const metrics = {
      hostBytes: storedOutput.length,
      residentRows: rows.length,
      collapsedCards: within(work).queryAllByTestId('tool-disclosure').length,
      rootCards: 0,
      expandedCards: 0,
      expandedResultsBeforeRead: 0,
      hiddenCards: -1,
    };
    expect(rows).toHaveLength(49);
    expect(within(work).queryAllByTestId('tool-disclosure')).toHaveLength(0);
    expect(loadMessageDetail).not.toHaveBeenCalled();
    fireEvent.click(work.querySelector('summary')!);
    metrics.rootCards = within(work).getAllByTestId('tool-disclosure').length;
    expect(metrics.rootCards).toBe(1);
    fireEvent.click(within(work).getByText('Run tool script'));
    await waitFor(() => {
      expect(within(work).getAllByTestId('tool-disclosure')).toHaveLength(23);
    });
    metrics.expandedCards = within(work).getAllByTestId('tool-disclosure').length;
    expect(within(work).queryAllByTestId('tool-call-result')).toHaveLength(1);
    const child = work.querySelector('[data-tool-call-id="1"]') as HTMLElement;
    fireEvent.click(child.querySelector('summary')!);
    metrics.expandedResultsBeforeRead = 2;
    expect(within(child).queryByRole('button', { name: 'Show details' })).toBeNull();
    const more = await within(child).findByRole('button', { name: 'Load more details' });
    expect(readBytes).toBe(32 * 1024);
    expect(requests[0]).toMatchObject({ limit: 50, maxBytes: 256 * 1024, toolResult: true });
    expect(loadMessageDetail).toHaveBeenCalledTimes(1);
    expect(view.container.textContent?.includes(storedOutput)).toBe(false);
    fireEvent.click(more);
    expect(loadMessageDetail).toHaveBeenCalledTimes(2);
    const pendingSignal = requests[1].signal;
    expect(pendingSignal.aborted).toBe(false);
    fireEvent.click(work.querySelector('summary')!);
    await waitFor(() => {
      expect(pendingSignal.aborted).toBe(true);
    });
    metrics.hiddenCards = within(work).queryAllByTestId('tool-disclosure').length;
    expect(metrics.hiddenCards).toBe(0);
    expect(within(work).queryAllByTestId('tool-call-result')).toHaveLength(0);
    expect(view.container.textContent?.includes('z'.repeat(100))).toBe(false);
    fireEvent.click(work.querySelector('summary')!);
    expect(within(work).getAllByTestId('tool-disclosure')).toHaveLength(1);
    expect(loadMessageDetail).toHaveBeenCalledTimes(2);
    console.info('tool-tree residency', { ...metrics, detailRequests: requests.length, completedReadBytes: readBytes, abortedHiddenRead: pendingSignal.aborted });
  });

  it('routes tool conversation links through the shared web adapter', async () => {
    const navigate = vi.fn();
    const result = message('result', 'tool', 'Task launched', {
      metadata: { toolActivity: [{ kind: 'result', name: 'task', conversationRef: { conversationId: 'child', messageId: 'opening', title: 'Child task' } }] },
    });
    render(<AgentChatView adapter={{ ...adapter(false, [user, result, final]), onOpenToolConversation: navigate }} />);
    fireEvent.click(screen.getByText('task'));
    fireEvent.click(await screen.findByRole('button', { name: 'Open Child task' }));
    await waitFor(() => {
      expect(navigate).toHaveBeenCalledWith({ conversationId: 'child', messageId: 'opening', title: 'Child task' });
    });
  });
  it('retains the missing parent relationship across a real 50-row Core page', async () => {
    const fixture = pagedToolConversation();
    await fixture.controller.start({ agentId: 'agent', conversationId: fixture.conversationId });
    try {
      const snapshot = fixture.controller.getSnapshot();
      expect(snapshot.error).toBeNull();
      expect(snapshot.messages).toHaveLength(50);
      expect(fixture.messages).toHaveLength(68);
      const nodes = tree(snapshot.messages, false, snapshot.hasMoreAfter);
      expect(nodes[0]).toMatchObject({ kind: 'tool', entry: { unloadedCallId: 'script' } });
    } finally {
      fixture.controller.stop();
    }
  });

  it('loads one bounded earlier or later page from a clipped tool-tree scroll gesture', async () => {
    // Sixteen older rows exactly match one incremental page while retaining 34 rows.
    const fixture = pagedToolConversation(31);
    await fixture.controller.start({ agentId: 'agent', conversationId: fixture.conversationId });
    function Harness() {
      const live = useAgentSessionCoreAdapter({ conversationId: fixture.conversationId, createId: () => 'id' });
      return <AgentChatView adapter={live} />;
    }
    const view = render(
      <AgentSessionProvider controller={fixture.controller}>
        <Harness />
      </AgentSessionProvider>,
    );
    try {
      expect(fixture.getMessagePage).toHaveBeenCalledTimes(1);
      expect(screen.getByText('View parent call')).toBeVisible();
      fireEvent.click(screen.getByText('View parent call'));
      const earlier = (await screen.findAllByTestId('tool-history-controls'))[0];
      expect(fixture.getMessagePage).toHaveBeenCalledTimes(1);
      fireEvent.wheel(earlier, { deltaY: -100 });
      await waitFor(() => {
        expect(fixture.controller.getSnapshot().hasMoreBefore).toBe(false);
      });
      expect(fixture.controller.getSnapshot().messages).toHaveLength(50);
      expect(fixture.getMessagePage).toHaveBeenCalledTimes(2);
      expect(screen.queryByText('View parent call')).toBeNull();
      expect(screen.getByText(/24 loaded direct calls/)).toBeVisible();
      const parent = view.container.querySelector('[data-tool-call-id="script"]') as HTMLElement;
      expect(parent).toHaveAttribute('open');
      const later = (await within(parent).findAllByTestId('tool-history-controls'))[0];
      expect(await within(parent).findByTestId('tool-call-input')).toHaveTextContent('bounded loop');
      expect(fixture.getMessagePage).toHaveBeenCalledTimes(2);
      await waitFor(() => {
        expect(later).toHaveAttribute('aria-busy', 'false');
      });
      fireEvent.wheel(later, { deltaY: 100 });
      await waitFor(() => {
        expect(fixture.controller.getSnapshot().hasMoreAfter).toBe(false);
      });
      expect(fixture.controller.getSnapshot().messages).toHaveLength(50);
      expect(fixture.getMessagePage).toHaveBeenCalledTimes(3);
      expect(screen.getByText('View parent call')).toBeVisible();
      expect(fixture.getMessagePage.mock.calls.map(([, options]) => options.limit)).toEqual([50, 16, 16]);
      for (const [, options] of fixture.getMessagePage.mock.calls) expect(options.maxBytes).toBeLessThanOrEqual(256 * 1024);
      console.info('paged tool tree', {
        canonicalRows: fixture.messages.length,
        residentRows: fixture.controller.getSnapshot().messages.length,
        pageRequests: fixture.getMessagePage.mock.calls.length,
        requestDirections: fixture.getMessagePage.mock.calls.map(([, options]) => options.direction),
      });
    } finally {
      view.unmount();
      fixture.controller.stop();
    }
  });

  it('keeps a parent placeholder when both the parent call and result are outside the window', async () => {
    const fixture = pagedToolConversation(32, false);
    await fixture.controller.start({ agentId: 'agent', conversationId: fixture.conversationId });
    try {
      const snapshot = fixture.controller.getSnapshot();
      expect(snapshot.error).toBeNull();
      const [parent] = tree(snapshot.messages);
      expect(parent).toMatchObject({ kind: 'tool', entry: { unloadedCallId: 'script', results: [] } });
      if (parent.kind !== 'tool') throw new Error('Expected placeholder');
      expect(parent.entry.children?.[0]).toMatchObject({ results: [{ activity: { parentCallId: 'script' } }] });
      expect(parent.entry.children?.[0].call).toBeUndefined();
    } finally {
      fixture.controller.stop();
    }
  });
});

it('keeps the live host empty and tool-prefix phases free of an assistant identity', () => {
  const liveAdapter = (content: string, extra: Partial<ConversationMessageListProjection> = {}) => ({
    ...adapter(true, [user, message('live', 'assistant', content, extra)]),
    isMessageStreaming: (id: string) => id === 'live',
  });
  const view = render(<AgentChatView adapter={liveAdapter('')} />);
  for (const prefix of ['', '<', '<tool_', '<tool_use name="wiki-search">']) {
    view.rerender(<AgentChatView adapter={liveAdapter(prefix)} />);
    expect(screen.getAllByTestId('message-participant')).toHaveLength(1);
    expect(screen.queryByTestId('assistant-streaming-text')).not.toBeInTheDocument();
  }
  view.rerender(<AgentChatView adapter={liveAdapter('', { metadata: { toolActivity: [{ kind: 'call', name: 'wiki-search', callId: 'live-tool' }] } })} />);
  expect(screen.getAllByTestId('message-participant')).toHaveLength(1);
  expect(screen.getByText('wiki-search')).toBeVisible();
  view.rerender(<AgentChatView adapter={liveAdapter('The answer is ready.')} />);
  expect(screen.getAllByTestId('message-participant')).toHaveLength(2);
  expect(screen.getByText('The answer is ready.')).toBeVisible();
});
