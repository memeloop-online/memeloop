import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ConversationMessageListProjection } from 'memeloop';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { AgentSessionProvider } from '../agent/AgentSessionProvider.js';
import { useAgentSessionCoreAdapter } from '../agent/useAgentSessionCoreAdapter.js';
import { buildWorkDisclosure } from '../chat/thread/workDisclosureModel.js';
import { DEFAULT_NATIVE_AGENT_CHAT_LABELS } from '../native/agentChatLabels.js';
import { NativeToolCard } from '../native/workDisclosure.js';
import { pagedToolConversation } from './fixtures/pagedToolConversation.js';

vi.mock('react-native', () => {
  const Container = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    Image: ({ source, accessibilityLabel }: { source: { uri: string }; accessibilityLabel: string }) => <img src={source.uri} alt={accessibilityLabel} />,
    View: Container,
    Text: Container,
    ScrollView: (
      { children, testID, accessibilityState, onScrollBeginDrag, onScroll }: {
        children?: React.ReactNode;
        testID?: string;
        accessibilityState?: { busy?: boolean };
        onScrollBeginDrag?: () => void;
        onScroll?: (event: { nativeEvent: { contentOffset: { y: number }; contentSize: { height: number }; layoutMeasurement: { height: number } } }) => void;
      },
    ) => (
      <div
        data-testid={testID}
        aria-busy={accessibilityState?.busy}
        onMouseDown={onScrollBeginDrag}
        onScroll={event => {
          onScroll?.({ nativeEvent: { contentOffset: { y: event.currentTarget.scrollTop }, contentSize: { height: 260 }, layoutMeasurement: { height: 260 } } });
        }}
      >
        {children}
      </div>
    ),
    Pressable: ({ children, accessibilityLabel, accessibilityState, onPress }: {
      children?: React.ReactNode;
      accessibilityLabel?: string;
      accessibilityState?: { expanded?: boolean };
      onPress?: () => void;
    }) => <button aria-label={accessibilityLabel} aria-expanded={accessibilityState?.expanded} onClick={onPress}>{children}</button>,
  };
});
vi.mock('react-native-paper', () => ({ useTheme: () => ({ colors: {} }), Menu: Object.assign(({ anchor }: { anchor: React.ReactNode }) => <>{anchor}</>, { Item: () => null }) }));

const message = (id: string, role: ConversationMessageListProjection['role'], activity: object[]): ConversationMessageListProjection => ({
  messageId: id,
  conversationId: 'chat',
  turnId: 'turn',
  role,
  content: id,
  timestamp: 1,
  lamportClock: 1,
  originNodeId: 'node',
  originSequence: 1,
  metadata: { toolActivity: activity },
});

describe('native tool tree', () => {
  it('pages a clipped native tool tree explicitly within the controller row budget', async () => {
    // Sixteen older rows exactly match one incremental page while retaining 34 rows.
    const fixture = pagedToolConversation(31);
    await fixture.controller.start({ agentId: 'agent', conversationId: fixture.conversationId });
    function Harness() {
      const adapter = useAgentSessionCoreAdapter({ conversationId: fixture.conversationId, createId: () => 'id' });
      const nodes = buildWorkDisclosure(adapter.messages.map((message, index) => ({ message, index })), { isRunning: false, hasMoreAfter: adapter.hasMoreAfter === true });
      return (
        <>
          {nodes.map(node =>
            node.kind === 'tool'
              ? (
                <NativeToolCard
                  key={node.key}
                  entry={node.entry}
                  history={adapter}
                  labels={DEFAULT_NATIVE_AGENT_CHAT_LABELS}
                  failureLabel='Error'
                  renderResult={message => <span>{message.content}</span>}
                />
              )
              : null
          )}
        </>
      );
    }
    const view = render(
      <AgentSessionProvider controller={fixture.controller}>
        <Harness />
      </AgentSessionProvider>,
    );
    try {
      expect(screen.getByText(/View parent call/)).toBeVisible();
      const parentToggle = screen.getByRole('button', { name: /^(View parent call|Run tool script)/ });
      fireEvent.click(parentToggle);
      expect(fixture.getMessagePage).toHaveBeenCalledTimes(1);
      const window = screen.getAllByTestId('native-tool-history-window')[0];
      fireEvent.mouseDown(window);
      fireEvent.scroll(window, { target: { scrollTop: -1 } });
      await waitFor(() => {
        expect(fixture.controller.getSnapshot().hasMoreBefore).toBe(false);
      });
      expect(fixture.controller.getSnapshot().messages).toHaveLength(50);
      expect(fixture.getMessagePage).toHaveBeenCalledTimes(2);
      expect(screen.queryByText(/View parent call/)).toBeNull();
      expect(screen.getByRole('button', { name: /^Run tool script/ })).toBe(parentToggle);
      expect(parentToggle).toHaveAttribute('aria-expanded', 'true');
      await waitFor(() => { expect(window).toHaveAttribute('aria-busy', 'false'); });
      fireEvent.mouseDown(window);
      fireEvent.scroll(window, { target: { scrollTop: 1 } });
      await waitFor(() => {
        expect(fixture.controller.getSnapshot().hasMoreAfter).toBe(false);
      });
      expect(fixture.controller.getSnapshot().messages).toHaveLength(50);
      expect(fixture.getMessagePage).toHaveBeenCalledTimes(3);
      expect(screen.getByText(/View parent call/)).toBeVisible();
    } finally {
      view.unmount();
      fixture.controller.stop();
    }
  });

  it('refreshes a visible target avatar and title without changing its historical anchor', async () => {
    const reference = Object.freeze({ conversationId: 'target', messageId: 'anchor', title: 'Historical title' });
    const rows = [{ ...message('call', 'assistant', [{ kind: 'call', name: 'readConversation', conversationRef: reference }]), content: '' }];
    const [node] = buildWorkDisclosure(rows.map((message, index) => ({ message, index })), { isRunning: false, hasMoreAfter: false });
    const tool = node.kind === 'tool' ? node : undefined;
    if (!tool) throw new Error('Expected tool');
    const release = vi.fn();
    const observeConversation = vi.fn(() => release);
    const navigate = vi.fn();
    const props = { entry: tool.entry, labels: DEFAULT_NATIVE_AGENT_CHAT_LABELS, failureLabel: 'Error', renderResult: () => null, onOpenToolConversation: navigate };
    const participants = { observeConversation, byConversationId: { target: { id: 'target', name: 'Live title', avatarUrl: 'https://example.test/old.png' } } };
    const view = render(<NativeToolCard {...props} participants={participants} />);
    expect(observeConversation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'readConversation' }));
    expect(screen.getByRole('img', { name: 'Live title' })).toHaveAttribute('src', 'https://example.test/old.png');
    view.rerender(
      <NativeToolCard {...props} participants={{ ...participants, byConversationId: { target: { id: 'target', name: 'Renamed', avatarUrl: 'https://example.test/new.png' } } }} />,
    );
    expect(screen.getByRole('img', { name: 'Renamed' })).toHaveAttribute('src', 'https://example.test/new.png');
    fireEvent.click(screen.getByRole('button', { name: 'Open Renamed' }));
    await waitFor(() => {
      expect(navigate).toHaveBeenCalledWith(reference);
    });
    expect(reference.title).toBe('Historical title');
    expect(observeConversation).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'readConversation' }));
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('mounts child results only after expansion and routes an explicit conversation reference', async () => {
    const rows = [
      {
        ...message('calls', 'assistant', [
          { kind: 'call', name: 'script', callId: 'parent' },
          { kind: 'call', name: 'search', callId: 'child', parentCallId: 'parent' },
        ]),
        content: '',
      },
      message('child-result', 'tool', [{ kind: 'result', name: 'search', callId: 'child', conversationRef: { conversationId: 'target', title: 'Result conversation' } }]),
      message('parent-result', 'tool', [{ kind: 'result', name: 'script', callId: 'parent' }]),
    ];
    const [node] = buildWorkDisclosure(rows.map((message, index) => ({ message, index })), { isRunning: false, hasMoreAfter: false });
    if (node.kind !== 'tool') throw new Error('Expected a call tree');
    const renderResult = vi.fn((message: ConversationMessageListProjection) => <span>{message.content}</span>);
    const navigate = vi.fn();
    const view = render(
      <NativeToolCard entry={node.entry} labels={DEFAULT_NATIVE_AGENT_CHAT_LABELS} failureLabel='Error' renderResult={renderResult} onOpenToolConversation={navigate} />,
    );
    expect(renderResult).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'search' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Run tool script/ }));
    expect(screen.getByText('parent-result')).toBeVisible();
    expect(screen.queryByText('child-result')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'search' }));
    expect(screen.getByText('child-result')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Open Result conversation' }));
    await waitFor(() => {
      expect(navigate).toHaveBeenCalledWith({ conversationId: 'target', title: 'Result conversation' });
    });
    fireEvent.click(screen.getByRole('button', { name: /^Run tool script/ }));
    expect(screen.queryByText('child-result')).toBeNull();
    view.rerender(<NativeToolCard entry={node.entry} labels={DEFAULT_NATIVE_AGENT_CHAT_LABELS} failureLabel='Error' renderResult={renderResult} revealMessageId='child-result' />);
    expect(screen.getByText('child-result')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /^Run tool script/ }));
    expect(screen.queryByText('child-result')).toBeNull();
  });
});
