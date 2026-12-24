import { readMessageConversationSources } from '../chat/participants.js';
import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { ConversationMessageListProjection } from 'memeloop';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { boundMessageForDisplay } from '../chat/displayBounds.js';
import { createParticipantIdenticon } from '../chat/participantIdenticon.js';
import { resolveMessageParticipant, resolveMessageParticipants } from '../chat/participants.js';
import type { MemeLoopMessageCopyRequest, MemeLoopParticipantActionContext, MemeLoopParticipants } from '../chat/participants.js';
import { MemeLoopMessage } from '../chat/thread/MemeLoopMessage.js';
import { ParticipantIdentity } from '../chat/thread/ParticipantIdentity.js';
import { useConversationPresentation } from '../chat/useConversationPresentation.js';
import { NativeParticipantIdentity } from '../native/ParticipantIdentity.js';

vi.mock('react-native', () => ({
  View: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
  Image: ({ source, accessibilityLabel }: { source: { uri: string }; accessibilityLabel: string }) => <img src={source.uri} alt={accessibilityLabel} />,
  Pressable: ({
    children,
    onPress,
    onLongPress,
    accessibilityLabel,
    disabled,
  }: {
    children?: React.ReactNode;
    onPress?: () => void;
    onLongPress?: () => void;
    accessibilityLabel?: string;
    disabled?: boolean;
  }) => (
    <button onClick={onPress} onContextMenu={onLongPress} aria-label={accessibilityLabel} disabled={disabled}>
      {children}
    </button>
  ),
}));
vi.mock('react-native-paper', async () => ({ ...(await import('./nativePaperMock.js')).nativePaperControls, useTheme: () => ({ colors: {} }) }));
const participant = { id: 'agent-7', name: 'Research assistant', avatarUrl: 'https://example.test/assistant.png' };
const message: ConversationMessageListProjection = {
  messageId: 'm',
  conversationId: 'chat',
  turnId: 't',
  role: 'assistant',
  content: 'Hello',
  contentType: 'text/plain',
  timestamp: 1,
  lamportClock: 1,
  originNodeId: 'node',
  originSequence: 1,
};

describe.each(
  [
    ['web', ParticipantIdentity],
    ['native', NativeParticipantIdentity],
  ] as const,
)('%s participant controls', (_platform, Component) => {
  it('shows the current avatar and routes the exact identity and conversation', async () => {
    const onOpen = vi.fn();
    const view = render(<Component conversationId='chat' participant={participant} participants={{ onOpen }} />);
    expect(screen.getByRole('img', { name: participant.name })).toHaveAttribute('src', participant.avatarUrl);
    fireEvent.click(screen.getByRole('button', { name: 'Open Research assistant' }));
    await waitFor(() => {
      expect(onOpen).toHaveBeenCalledWith(participant, expect.objectContaining({ conversationId: 'chat', signal: expect.any(AbortSignal) }));
    });
    view.rerender(
      <Component
        conversationId='chat'
        participant={{ ...participant, name: 'Updated', avatarUrl: 'https://example.test/new.png' }}
        participants={{ onOpen }}
      />,
    );
    expect(screen.getByRole('img', { name: 'Updated' })).toHaveAttribute('src', 'https://example.test/new.png');
  });
  it('offers only supported localized actions and reports failures', async () => {
    let reject: (error: Error) => void = () => {};
    const uploadAvatar = vi.fn(
      () =>
        new Promise<void>((_resolve, rejectPromise) => {
          reject = rejectPromise;
        }),
    );
    const onError = vi.fn();
    render(
      <Component conversationId='chat' participant={participant} participants={{ uploadAvatar, labels: { uploadAvatar: '选择头像' } }} onError={onError} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Change avatar for Research assistant' }));
    expect(screen.queryByText('Generate avatar')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: '选择头像' }));
    await waitFor(() => {
      expect(uploadAvatar).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole('button', { name: 'Change avatar for Research assistant' })).toBeDisabled();
    const failure = new Error('picker unavailable');
    await act(async () => {
      reject(failure);
    });
    expect(onError).toHaveBeenCalledWith(failure, 'upload-avatar');
    expect(screen.getByRole('button', { name: 'Change avatar for Research assistant' })).not.toBeDisabled();
  });
  it('aborts generation on conversation changes and ignores late errors', async () => {
    let context: MemeLoopParticipantActionContext | undefined;
    let reject: (error: Error) => void = () => {};
    const generateAvatar: NonNullable<MemeLoopParticipants['generateAvatar']> = vi.fn((_participant, nextContext) => {
      context = nextContext;
      return new Promise<void>((_resolve, rejectPromise) => {
        reject = rejectPromise;
      });
    });
    const onError = vi.fn();
    const view = render(<Component conversationId='first' participant={participant} participants={{ generateAvatar }} onError={onError} />);
    fireEvent.click(screen.getByRole('button', { name: 'Change avatar for Research assistant' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Generate avatar' }));
    await waitFor(() => {
      expect(context?.conversationId).toBe('first');
    });
    view.rerender(<Component conversationId='second' participant={participant} participants={{ generateAvatar }} onError={onError} />);
    expect(context?.signal.aborted).toBe(true);
    await act(async () => {
      reject(new Error('old generation failed'));
    });
    expect(onError).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Change avatar for Research assistant' })).not.toBeDisabled();
  });
});
it('uses host identities on web rows, per-message overrides and localized fallbacks', () => {
  const participants: MemeLoopParticipants = {
    agent: participant,
    user: { id: 'self', name: 'Alice' },
    byMessageId: { delegated: { id: 'delegate', name: 'Reviewer' } },
  };
  render(
    <>
      <MemeLoopMessage message={message} participants={participants} />
      <MemeLoopMessage message={{ ...message, messageId: 'u', role: 'user' }} participants={participants} />
    </>,
  );
  expect(screen.getByText('Research assistant')).toBeInTheDocument();
  expect(screen.getByText('Alice')).toBeInTheDocument();
  expect(resolveMessageParticipant({ ...message, messageId: 'delegated' }, participants).name).toBe('Reviewer');
  expect(resolveMessageParticipant(message, { agent: { id: 'empty', name: ' ' }, labels: { agent: '助手' } }).name).toBe('助手');
});

it('creates reproducible mirrored identicons using conversation identity rather than a shared role', () => {
  const a = resolveMessageParticipant({ ...message, conversationId: 'first' });
  const b = resolveMessageParticipant({ ...message, conversationId: 'second' });
  expect(a.id).not.toBe(b.id);
  const icon = createParticipantIdenticon(a.id);
  expect(icon).toEqual(createParticipantIdenticon(a.id));
  expect(icon).not.toEqual(createParticipantIdenticon(b.id));
  for (let row = 0; row < 5; row += 1) {
    expect(icon.cells[row * 5]).toBe(icon.cells[row * 5 + 4]);
    expect(icon.cells[row * 5 + 1]).toBe(icon.cells[row * 5 + 3]);
  }
});
it('uses all inbox senders from metadata even when the message has the user model role', () => {
  const identities = resolveMessageParticipants({
    ...message,
    role: 'user',
    metadata: {
      conversationInbox: {
        references: [
          { sourceConversationId: 'source-a', sourceTitle: 'Researcher', messageId: 'original-message' },
          { sourceConversationId: 'source-b', sourceTitle: 'Reviewer' },
        ],
      },
    },
  });
  expect(identities.map(identity => identity.id)).toEqual(['source-a', 'source-b']);
  expect(identities.map(identity => identity.name)).toEqual(['Researcher', 'Reviewer']);
  expect(identities[0].messageId).toBe('original-message');
});
it('opens web actions with right-click', () => {
  render(<ParticipantIdentity conversationId='chat' participant={participant} participants={{ generateAvatar: vi.fn() }} />);
  fireEvent.contextMenu(screen.getByTestId('message-participant'));
  expect(screen.getByRole('menuitem', { name: 'Generate avatar' })).toBeInTheDocument();
});

describe('web message avatar copy actions', () => {
  const labels = { copyConversationLink: '复制当前会话深度链接', copyMessageLink: '复制这句话的深度链接', copyMessage: '复制这句话', copyName: '复制名字' };
  function presentation() {
    const onCopyMessageAction = vi.fn<(request: MemeLoopMessageCopyRequest) => void>();
    const openConversation = vi.fn(async () => {});
    const { result } = renderHook(() =>
      useConversationPresentation({
        conversationId: 'chat',
        title: 'Astra',
        userLabel: 'Me',
        createId: () => 'draft',
        labels,
        onCopyMessageAction,
        openConversation,
        uploadAvatar: vi.fn(async () => {}),
        onError: vi.fn(),
      })
    );
    return { participants: result.current.participants, openConversation, onCopyMessageAction };
  }

  it('keeps the current assistant passive and separates localized copy actions from avatar editing', async () => {
    const { participants, openConversation, onCopyMessageAction } = presentation();
    render(<MemeLoopMessage message={message} participants={participants} />);
    const avatar = screen.getByRole('group', { name: 'Astra' });
    expect(avatar).toHaveStyle({ cursor: 'default' });
    expect(avatar).toHaveAttribute('tabindex', '0');
    fireEvent.click(screen.getByText('Astra'));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    fireEvent.contextMenu(avatar);
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Upload avatar', 'Generate avatar', ...Object.values(labels)]);
    expect(screen.getByRole('separator').nextElementSibling).toHaveTextContent(labels.copyConversationLink);
    expect(onCopyMessageAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('menuitem', { name: labels.copyConversationLink }));
    await waitFor(() => {
      expect(onCopyMessageAction).toHaveBeenCalledWith({ action: 'copy-conversation-link', conversationId: 'chat', messageId: 'm', signal: expect.any(AbortSignal) });
    });
    expect(openConversation).not.toHaveBeenCalled();
  });

  it('opens the local user menu by keyboard and copies exactly one row, including whitespace', async () => {
    const { participants, openConversation, onCopyMessageAction } = presentation();
    const content = '  Markdown **source**\n';
    render(<MemeLoopMessage message={{ ...message, role: 'user', content }} participants={participants} />);
    const avatar = screen.getByRole('group', { name: 'Me' });
    expect(avatar).toHaveStyle({ cursor: 'default' });
    avatar.focus();
    fireEvent.keyDown(avatar, { key: 'ContextMenu' });
    expect(screen.queryByRole('separator')).not.toBeInTheDocument();
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(Object.values(labels));
    fireEvent.click(screen.getByRole('menuitem', { name: labels.copyMessage }));
    await waitFor(() => {
      expect(onCopyMessageAction).toHaveBeenCalledWith({ action: 'copy-message', conversationId: 'chat', messageId: 'm', text: content, signal: expect.any(AbortSignal) });
    });
    expect(openConversation).not.toHaveBeenCalled();
  });

  it('opens the inbox source but copies the displayed conversation and delivery ID', async () => {
    const { participants, openConversation, onCopyMessageAction } = presentation();
    const metadata = { conversationInbox: { references: [{ sourceConversationId: 'other', sourceTitle: 'Scout', messages: [{ messageId: 'source-id' }] }] } };
    render(<MemeLoopMessage conversationId='chat' message={{ ...message, role: 'user', messageId: 'delivery', metadata }} participants={participants} />);
    const avatar = screen.getByRole('button', { name: 'Open Scout' });
    expect(avatar).toHaveStyle({ cursor: 'pointer' });
    fireEvent.click(avatar);
    await waitFor(() => {
      expect(openConversation).toHaveBeenCalledWith('other', 'source-id', expect.any(AbortSignal));
      expect(avatar).toBeEnabled();
    });
    fireEvent.keyDown(avatar, { key: 'F10', shiftKey: true });
    fireEvent.click(screen.getByRole('menuitem', { name: labels.copyMessageLink }));
    await waitFor(() => {
      expect(onCopyMessageAction).toHaveBeenCalledWith({ action: 'copy-message-link', conversationId: 'chat', messageId: 'delivery', signal: expect.any(AbortSignal) });
    });
    expect(openConversation).toHaveBeenCalledTimes(1);
  });

  it('copies the selected inbox sender’s visible name instead of a snapshot title or message text', async () => {
    const { participants, openConversation, onCopyMessageAction } = presentation();
    const references = [
      { sourceConversationId: 'first', sourceTitle: 'Scout' },
      { sourceConversationId: 'second', sourceTitle: 'Old title', messages: [{ messageId: 'source-id' }] },
    ];
    const metadata = { conversationInbox: { references } };
    render(
      <MemeLoopMessage
        message={{ ...message, role: 'user', messageId: 'delivery', metadata }}
        participants={{ ...participants, byConversationId: { second: { id: 'second', name: '小柚' } } }}
      />,
    );
    fireEvent.contextMenu(screen.getByText('小柚'));
    fireEvent.click(screen.getByRole('menuitem', { name: labels.copyName }));
    await waitFor(() => {
      expect(onCopyMessageAction).toHaveBeenCalledWith({ action: 'copy-name', conversationId: 'chat', messageId: 'delivery', text: '小柚', signal: expect.any(AbortSignal) });
    });
    expect(openConversation).not.toHaveBeenCalled();
  });

  it.each(
    [
      ['missing', { ...message, role: 'user', content: '' }],
      ['truncated', boundMessageForDisplay({ ...message, content: 'preview'.repeat(200) }, 1_024)],
    ] as const,
  )('delegates %s content to the host only on selection and reports failures', async (_kind, row) => {
    const failure = new Error('read failed');
    const onCopyMessageAction = vi.fn().mockRejectedValue(failure);
    const onError = vi.fn();
    render(<MemeLoopMessage message={row} participants={{ onCopyMessageAction }} onOperationError={onError} />);
    const avatar = screen.getByTestId('message-participant');
    fireEvent.click(avatar);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    fireEvent.keyDown(avatar, { key: 'Enter' });
    expect(onCopyMessageAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy this message' }));
    await waitFor(() => {
      expect(onError).toHaveBeenCalledWith(failure, 'copy-message');
    });
    expect(onCopyMessageAction).toHaveBeenCalledWith({ action: 'copy-message', conversationId: 'chat', messageId: 'm', signal: expect.any(AbortSignal) });
  });

  it('cancels pending host reads when the displayed message changes', async () => {
    let rejectRead: (error: Error) => void = () => {};
    const onCopyMessageAction = vi.fn((_request: MemeLoopMessageCopyRequest) =>
      new Promise<void>((_resolve, reject) => {
        rejectRead = reject;
      })
    );
    const participants = { onCopyMessageAction };
    const onError = vi.fn();
    const row = { ...message, role: 'user' as const, content: '' };
    const view = render(<MemeLoopMessage message={row} participants={participants} onOperationError={onError} />);
    fireEvent.contextMenu(screen.getByTestId('message-participant'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy this message' }));
    await waitFor(() => {
      expect(onCopyMessageAction).toHaveBeenCalledTimes(1);
    });
    view.rerender(<MemeLoopMessage message={{ ...row, messageId: 'next' }} participants={participants} onOperationError={onError} />);
    expect(onCopyMessageAction.mock.calls[0][0].signal.aborted).toBe(true);
    await act(async () => {
      rejectRead(new Error('late read failure'));
    });
    expect(onError).not.toHaveBeenCalled();
  });
});
it('opens native actions with long-press', () => {
  render(<NativeParticipantIdentity conversationId='chat' participant={participant} participants={{ generateAvatar: vi.fn() }} />);
  fireEvent.contextMenu(screen.getByRole('button', { name: 'Change avatar for Research assistant' }));
  expect(screen.getByRole('menuitem', { name: 'Generate avatar' })).toBeInTheDocument();
});

it('renders inbox user-role messages as incoming sources without local edit or retry controls', () => {
  const renderTurnActions = vi.fn(() => <button>Retry local turn</button>);
  render(
    <MemeLoopMessage
      message={{ ...message, role: 'user', metadata: { conversationInbox: { references: [{ sourceConversationId: 'source', sourceTitle: 'Source conversation' }] } } }}
      renderTurnActions={renderTurnActions}
    />,
  );
  expect(screen.getByTestId('incoming-conversation-message')).toBeInTheDocument();
  expect(screen.queryByTestId('user-message-surface')).not.toBeInTheDocument();
  expect(screen.getByText('Source conversation')).toBeInTheDocument();
  expect(renderTurnActions).not.toHaveBeenCalled();
});
it('keeps avatar actions off the resting layout and opens its menu with Shift+F10', () => {
  render(<ParticipantIdentity conversationId='chat' participant={participant} participants={{ onOpen: vi.fn(), generateAvatar: vi.fn() }} />);
  expect(screen.getAllByRole('button')).toHaveLength(1);
  expect(screen.queryByTestId('MoreVertIcon')).not.toBeInTheDocument();
  fireEvent.keyDown(screen.getByRole('button', { name: 'Open Research assistant' }), { key: 'F10', shiftKey: true });
  expect(screen.getByRole('menuitem', { name: 'Generate avatar' })).toBeInTheDocument();
});

it('reads canonical inbox message anchors and preserves legacy snapshots', () => {
  const canonical = {
    metadata: { conversationInbox: { references: [{ sourceConversationId: 'source', sourceTitle: 'Snapshot', messages: [{ messageId: 'first' }, { messageId: 'second' }] }] } },
  };
  const original = JSON.stringify(canonical);
  expect(readMessageConversationSources(canonical)).toEqual([{ id: 'source', conversationId: 'source', name: 'Snapshot', messageId: 'first' }]);
  expect(JSON.stringify(canonical)).toBe(original);
  expect(readMessageConversationSources({ metadata: { conversationInbox: { references: [{ sourceConversationId: 'source', sourceTitle: 'Legacy', messageId: 'old' }] } } }))
    .toEqual([{ id: 'source', conversationId: 'source', name: 'Legacy', messageId: 'old' }]);
});

it('uses the full card width for target titles while retaining the message column layout', () => {
  const title = 'A complete child conversation title that must remain readable in a wide tool card';
  const participant = { id: 'child', conversationId: 'child', name: title };
  const participants = { onOpen: vi.fn() };
  const view = render(<ParticipantIdentity variant='card' conversationId='child' participant={participant} participants={participants} />);
  expect(screen.getByRole('button', { name: 'Open ' + title })).toHaveStyle({ flexDirection: 'row' });
  expect(screen.getByText(title)).not.toHaveClass('MuiTypography-noWrap');
  view.rerender(<ParticipantIdentity conversationId='child' participant={participant} participants={participants} />);
  expect(screen.getByRole('button', { name: 'Open ' + title })).toHaveStyle({ flexDirection: 'column' });
  expect(screen.getByText(title)).toHaveClass('MuiTypography-noWrap');
});

it('waits for actual assistant prose across empty, fragmented tool prefix and structured tool activity', () => {
  const view = render(<MemeLoopMessage message={{ ...message, content: '' }} isStreaming />);
  for (const content of ['', '<', '<tool_', '<tool_use name="search">', '<tool_use name="search">{}</tool_use>']) {
    view.rerender(<MemeLoopMessage message={{ ...message, content }} isStreaming />);
    expect(screen.queryByTestId('message-participant')).not.toBeInTheDocument();
    expect(screen.queryByTestId('assistant-streaming-text')).not.toBeInTheDocument();
  }
  view.rerender(<MemeLoopMessage message={{ ...message, content: '', metadata: { toolActivity: [{ kind: 'call', name: 'search', callId: 'call' }] } }} isStreaming />);
  expect(screen.queryByTestId('message-participant')).not.toBeInTheDocument();
  view.rerender(<MemeLoopMessage message={{ ...message, content: 'Found the answer.' }} isStreaming />);
  expect(screen.getByTestId('message-participant')).toBeVisible();
  expect(screen.getByText('Found the answer.')).toBeVisible();
  view.rerender(<MemeLoopMessage message={{ ...message, content: '<tool_' }} />);
  expect(screen.getByTestId('message-participant')).toBeVisible();
});
it('uses a square geometric avatar without an outer ring and circular uploaded images', () => {
  const view = render(<ParticipantIdentity conversationId='chat' participant={{ id: 'agent', name: 'Agent' }} />);
  const icon = screen.getByTestId('participant-identicon');
  expect(icon.parentElement).toHaveClass('MuiAvatar-square');
  expect(icon.parentElement).toHaveStyle({ width: '32px', height: '32px', backgroundColor: 'rgba(0, 0, 0, 0)' });
  view.rerender(<ParticipantIdentity conversationId='chat' participant={participant} />);
  expect(screen.getByRole('img', { name: participant.name }).parentElement).toHaveClass('MuiAvatar-circular');
});
