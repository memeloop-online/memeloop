import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ConversationMessageListProjection } from 'memeloop';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { MemeLoopMessageDetailLoader, MemeLoopMessageDetailPage, MemeLoopMessageDetailRequest } from '../chat/messageDetail.js';
import { ToolCallCard } from '../chat/thread/ToolCallCard.js';
import type { ToolEntry } from '../chat/thread/workDisclosureModel.js';
import { DEFAULT_NATIVE_AGENT_CHAT_LABELS } from '../native/agentChatLabels.js';
import { NativeToolCard } from '../native/workDisclosure.js';

vi.mock('react-native', () => {
  const Container = ({ children, accessibilityLabel }: { children?: React.ReactNode; accessibilityLabel?: string }) => <div aria-label={accessibilityLabel}>{children}</div>;
  return {
    View: Container,
    Text: Container,
    ScrollView: Container,
    Pressable: ({ children, accessibilityLabel, accessibilityState, onPress, disabled }: {
      children?: React.ReactNode;
      accessibilityLabel?: string;
      accessibilityState?: { expanded?: boolean };
      onPress?: () => void;
      disabled?: boolean;
    }) => <button aria-label={accessibilityLabel} aria-expanded={accessibilityState?.expanded} onClick={onPress} disabled={disabled}>{children}</button>,
  };
});
vi.mock('react-native-paper', () => ({ useTheme: () => ({ colors: {} }) }));

function entry(id: string): ToolEntry {
  const base = { conversationId: 'chat', turnId: 'turn', timestamp: 1, lamportClock: 1, originNodeId: 'node', originSequence: 1 };
  const call: ConversationMessageListProjection = { ...base, messageId: 'input-' + id, role: 'assistant', content: '' };
  const result: ConversationMessageListProjection = {
    ...base,
    messageId: 'result-' + id,
    role: 'tool',
    content: 'Result preview',
    metadata: {
      displayTruncation: {
        truncated: true,
        contentTruncated: true,
        omittedFields: [],
        capability: 'detail',
        originalCharacterCount: 1000000,
        originalEstimatedBytes: 1000000,
        originalEstimatedRenderRows: 1000,
      },
    },
  };
  return {
    key: id,
    name: id,
    call: { row: { message: call, index: 0 }, index: 2, activity: { kind: 'call', name: id, callId: 'call-' + id, inputTruncated: true } },
    results: [{ row: { message: result, index: 1 } }],
  };
}

for (const platform of ['web', 'native'] as const) {
  describe(platform + ' selected tool details', () => {
    function cards(load: MemeLoopMessageDetailLoader) {
      return render(
        <>
          {['inspect', 'unopened'].map(id =>
            platform === 'web'
              ? <ToolCallCard key={id} entry={entry(id)} loadMessageDetail={load} isRunning={false} activeDetailMessageId='another-message' />
              : (
                <NativeToolCard
                  key={id}
                  entry={entry(id)}
                  loadMessageDetail={load}
                  labels={DEFAULT_NATIVE_AGENT_CHAT_LABELS}
                  failureLabel='Failed to load'
                  renderResult={message => <span>{message.content}</span>}
                />
              )
          )}
        </>,
      );
    }
    const toggle = () => fireEvent.click(platform === 'web' ? screen.getByText('inspect').closest('summary')! : screen.getByRole('button', { name: 'inspect' }));

    it('loads only the selected input and result first pages together, then continues only the chosen section', async () => {
      const requests: MemeLoopMessageDetailRequest[] = [];
      const load = vi.fn<MemeLoopMessageDetailLoader>(async (_message, request) => {
        requests.push(request);
        return request.toolInput
          ? { text: '{"query":"selected-input","options":{"limit":5}}', itemCount: 1, truncated: false }
          : request.cursor
          ? { text: '\nsecond-result-page', itemCount: 1, truncated: false }
          : { text: 'first-result-page', itemCount: 1, truncated: true, nextCursor: 'result-next' };
      });
      cards(load);
      expect(load).not.toHaveBeenCalled();
      toggle();
      await screen.findByText(/query: selected-input/);
      expect(await screen.findByText('first-result-page')).toBeVisible();
      expect(screen.queryByText('Command / arguments')).toBeNull();
      expect(screen.getByLabelText('Command / arguments')).toHaveTextContent('query: selected-input');
      expect(screen.getByText('Result')).toBeVisible();
      expect(load).toHaveBeenCalledTimes(2);
      expect(load.mock.calls.map(([message]) => message.messageId)).toEqual(['input-inspect', 'result-inspect']);
      expect(requests[0]).toMatchObject({ toolInput: { callId: 'call-inspect', name: 'inspect', index: 2 }, limit: 50, maxBytes: 256 * 1024 });
      expect(requests[1]).toMatchObject({ toolResult: true, limit: 50, maxBytes: 256 * 1024 });
      expect(screen.queryByRole('button', { name: /^(Show|Load) details$/ })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Load more details' }));
      expect(await screen.findByText(/second-result-page/)).toBeVisible();
      expect(screen.getByText(/query: selected-input/)).toBeVisible();
      expect(requests[2]).toMatchObject({ cursor: 'result-next', toolResult: true });
      expect(load).toHaveBeenCalledTimes(3);
    });

    it('aborts both pending sections on close, ignores late data and starts fresh on reopen', async () => {
      const pending: Array<{ request: MemeLoopMessageDetailRequest; resolve: (page: MemeLoopMessageDetailPage) => void }> = [];
      const load = vi.fn<MemeLoopMessageDetailLoader>((_message, request) => new Promise(resolve => pending.push({ request, resolve })));
      cards(load);
      toggle();
      await waitFor(() => {
        expect(pending).toHaveLength(2);
      });
      toggle();
      await waitFor(() => {
        expect(pending.every(item => item.request.signal.aborted)).toBe(true);
      });
      await act(async () => {
        for (const item of pending) item.resolve({ text: 'late hidden content', itemCount: 1, truncated: false });
      });
      expect(screen.queryByText('late hidden content')).toBeNull();
      toggle();
      await waitFor(() => {
        expect(pending).toHaveLength(4);
      });
      expect(pending[2].request.signal.aborted).toBe(false);
      expect(pending[3].request.signal.aborted).toBe(false);
      expect(load.mock.calls.every(([message]) => message.messageId.endsWith('inspect'))).toBe(true);
    });
  });
}
