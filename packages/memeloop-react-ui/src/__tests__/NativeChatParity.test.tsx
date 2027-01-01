import '@testing-library/jest-dom/vitest';
import { act, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ConversationEditingAdapter, ConversationMessageListProjection } from 'memeloop';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeAgentChatView, type NativeMemeLoopChatAdapter } from '../native/AgentChatView.js';
import { twentyToolHistory } from './fixtures/twentyToolHistory.js';

const nativeBack = vi.hoisted(() => ({
  platform: { OS: 'web' },
  historyList: {} as { onScrollBeginDrag?: () => void; onStartReached?: () => void; onEndReached?: () => void; maintainVisibleContentPosition?: { minIndexForVisible: number } },
  colors: { onSurface: '#202020', onPrimaryContainer: '#ffffff' },
  addEventListener: vi.fn(),
  remove: vi.fn(),
}));

beforeEach(() => {
  nativeBack.platform.OS = 'web';
  nativeBack.addEventListener.mockReset().mockReturnValue({ remove: nativeBack.remove });
  nativeBack.remove.mockReset();
});

vi.mock('react-native', () => {
  const View = ({ children, testID, style, accessibilityElementsHidden, pointerEvents, onPointerEnter, onPointerLeave, onFocus }: {
    children?: React.ReactNode;
    testID?: string;
    style?: React.CSSProperties;
    accessibilityElementsHidden?: boolean;
    pointerEvents?: 'auto' | 'none';
    onPointerEnter?: (event: React.PointerEvent<HTMLDivElement>) => void;
    onPointerLeave?: (event: React.PointerEvent<HTMLDivElement>) => void;
    onFocus?: () => void;
  }) => (
    <div
      data-testid={testID}
      style={{ ...Object.assign({}, ...[style].flat().filter(Boolean)), pointerEvents }}
      aria-hidden={accessibilityElementsHidden}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onFocus={onFocus}
    >
      {children}
    </div>
  );
  return {
    Platform: nativeBack.platform,
    BackHandler: { addEventListener: nativeBack.addEventListener },
    View,
    Text: View,
    ScrollView: View,
    Image: View,
    StyleSheet: { create: (styles: object) => styles },
    TouchableWithoutFeedback: ({ children, onPress, onLongPress }: {
      children?: React.ReactNode;
      onPress?: () => void;
      onLongPress?: () => void;
    }) => <div onClick={onPress} onContextMenu={onLongPress}>{children}</div>,
    FlatList: () => null,
    I18nManager: { isRTL: false },
    useWindowDimensions: () => ({ width: 400, height: 800, scale: 1, fontScale: 1 }),
    Pressable: ({ children, accessibilityLabel, accessibilityState, disabled, onPress, onHoverIn, onHoverOut, testID }: {
      children?: React.ReactNode;
      accessibilityLabel?: string;
      accessibilityState?: { expanded?: boolean };
      disabled?: boolean;
      onPress?: () => void;
      onHoverIn?: () => void;
      onHoverOut?: () => void;
      testID?: string;
    }) =>
      onPress
        ? <button aria-label={accessibilityLabel} aria-expanded={accessibilityState?.expanded} disabled={disabled} onClick={onPress}>{children}</button>
        : <div data-testid={testID} onMouseEnter={onHoverIn} onMouseLeave={onHoverOut}>{children}</div>,
    Modal: ({ children, visible, onRequestClose }: { children?: React.ReactNode; visible?: boolean; onRequestClose?: () => void }) =>
      visible
        ? (
          <div>
            <button onClick={onRequestClose}>Native back</button>
            {children}
          </div>
        )
        : null,
    TextInput: ({ accessibilityLabel, value, editable, onChangeText, onKeyPress }: {
      accessibilityLabel?: string;
      value?: string;
      editable?: boolean;
      onChangeText?: (value: string) => void;
      onKeyPress?: (event: { nativeEvent: { key: string } }) => void;
    }) => (
      <textarea
        aria-label={accessibilityLabel}
        value={value}
        disabled={editable === false}
        onChange={event => onChangeText?.(event.target.value)}
        onKeyDown={event => onKeyPress?.({ nativeEvent: { key: event.key } })}
      />
    ),
  };
});
vi.mock('react-native-paper', async () => ({
  ...(await import('./nativePaperMock.js')).nativePaperControls,
  useTheme: () => ({ colors: nativeBack.colors }),
}));
// Use the real Bubble renderer below; unrelated media leaves are native-only.
vi.mock('react-native-gifted-chat/src/QuickReplies', () => ({ QuickReplies: () => null }));
vi.mock('react-native-gifted-chat/src/MessageText', () => ({ MessageText: () => null }));
vi.mock('react-native-gifted-chat/src/MessageImage', () => ({ MessageImage: () => null }));
vi.mock('react-native-gifted-chat/src/MessageVideo', () => ({ MessageVideo: () => null }));
vi.mock('react-native-gifted-chat/src/MessageAudio', () => ({ MessageAudio: () => null }));
vi.mock('react-native-gifted-chat/src/Time', () => ({ Time: () => null }));
vi.mock('react-native-gifted-chat', async () => {
  const { memo } = await import('react');
  const { default: ActualBubble } = await vi.importActual<{ default: React.ComponentType<Record<string, unknown>> }>(
    'react-native-gifted-chat/src/Bubble/index.tsx',
  );
  type RowProps = {
    currentMessage: { _id: string };
    renderMessageText?: (props: { currentMessage: { _id: string } }) => React.ReactNode;
    renderCustomView?: (props: { currentMessage: { _id: string } }) => React.ReactNode;
    renderBubble?: (props: unknown) => React.ReactNode;
    extraData?: object;
    shouldUpdateMessage?: (previous: { extraData?: object }, next: { extraData?: object }) => boolean;
  };
  // GiftedChat's real Message memo ignores changed rendering callbacks unless
  // its explicit shouldUpdateMessage hook opts this row into an update.
  const Row = memo(
    (props: RowProps) => <div>{props.renderBubble?.(props)}</div>,
    (previous, next) => !next.shouldUpdateMessage?.(previous, next) && previous.currentMessage === next.currentMessage,
  );
  return {
    Bubble: (
      props: {
        currentMessage: { _id: string };
        onPress?: () => void;
        onLongPress?: () => void;
        renderMessageText?: (props: unknown) => React.ReactNode;
        renderCustomView?: (props: unknown) => React.ReactNode;
      },
    ) => (
      <div data-testid={`bubble-${props.currentMessage._id}`} onClick={props.onPress} onContextMenu={props.onLongPress}>
        <ActualBubble {...props} position='left' />
      </div>
    ),
    GiftedChat: ({ messages, ...props }: {
      messages: { _id: string }[];
      renderMessageText?: (props: { currentMessage: { _id: string } }) => React.ReactNode;
      renderCustomView?: (props: { currentMessage: { _id: string } }) => React.ReactNode;
      renderBubble?: (props: unknown) => React.ReactNode;
      extraData?: object;
      listViewProps?: typeof nativeBack.historyList;
      shouldUpdateMessage?: RowProps['shouldUpdateMessage'];
    }) => {
      nativeBack.historyList = props.listViewProps ?? {};
      return <div>{messages.map(currentMessage => <Row key={currentMessage._id} currentMessage={currentMessage} {...props} />)}</div>;
    },
  };
});

function movePointer(target: HTMLElement, type: 'over' | 'out', pointerType = 'mouse', relatedTarget: EventTarget | null = null) {
  // jsdom lacks PointerEvent; retain the native pointerType used by RN's handlers.
  const event = type === 'over'
    ? createEvent.pointerOver(target, { relatedTarget })
    : createEvent.pointerOut(target, { relatedTarget });
  Object.defineProperties(event, { pointerType: { value: pointerType }, relatedTarget: { value: relatedTarget } });
  fireEvent(target, event);
}

function message(
  id: string,
  role: ConversationMessageListProjection['role'],
  content: string,
  metadata?: ConversationMessageListProjection['metadata'],
): ConversationMessageListProjection {
  return { messageId: id, conversationId: 'chat', turnId: 'turn', originNodeId: 'node', originSequence: 1, timestamp: 1, lamportClock: 1, role, content, metadata };
}
function fixture(messages = [message('user', 'user', 'Preview')]) {
  let draft: { text: string | null; revision: number } | null = null;
  const editing: ConversationEditingAdapter = {
    loadSource: vi.fn(async () => ({ text: 'Full original message', sourceRevision: 'source', draft })),
    saveDraft: vi.fn(async (_id: string, text: string | null, revision: number) => {
      if (revision !== (draft?.revision ?? 0)) throw new Error('conflict');
      draft = { text, revision: revision + 1 };
      return draft.revision;
    }),
    submit: vi.fn(async () => {}),
    branches: [{ messageId: 'user', selected: 0, alternatives: [{ conversationId: 'chat', messageId: 'user' }, { conversationId: 'branch', messageId: 'variant' }] }],
    switchBranch: vi.fn(async () => {}),
  };
  const adapter: NativeMemeLoopChatAdapter = {
    conversationId: 'chat',
    messages,
    editing,
    isRunning: false,
    isLoading: false,
    error: null,
    sendMessage: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    deleteTurn: vi.fn(async () => {}),
    retryTurn: vi.fn(async () => {}),
  };
  const view = () => <NativeAgentChatView adapter={adapter} resolveErrorPresentation={() => null} genericErrorPresentation={{ title: 'Failed', message: 'Retry' }} />;
  return { adapter, editing, view, draft: () => draft };
}

describe('native shared chat parity', () => {
  it('keeps actions mounted while the mouse enters a child control so edit receives its click', async () => {
    const f = fixture();
    render(f.view());
    const boundary = screen.getByTestId('message-actions-user');
    movePointer(boundary, 'over');
    const toolbar = screen.getByTestId('message-actions-toolbar');
    const edit = screen.getByRole('button', { name: 'Edit and branch' });
    movePointer(boundary, 'out', 'mouse', edit);
    movePointer(edit, 'over', 'mouse', boundary);
    expect(screen.getByTestId('message-actions-toolbar')).toBe(toolbar);
    fireEvent.click(edit);
    await screen.findByRole('textbox');
    expect(f.editing.loadSource).toHaveBeenCalled();
  });

  it('ignores touch boundary events but hides actions when the mouse leaves the outer boundary', () => {
    render(fixture().view());
    const boundary = screen.getByTestId('message-actions-user');
    movePointer(boundary, 'over', 'touch');
    expect(screen.queryByTestId('message-actions-toolbar')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('bubble-user'));
    movePointer(boundary, 'out', 'touch');
    expect(screen.getByTestId('message-actions-toolbar')).toBeVisible();
    movePointer(boundary, 'out', 'mouse');
    expect(screen.queryByTestId('message-actions-toolbar')).not.toBeInTheDocument();
  });

  it('reveals actions when focus reaches the message boundary', () => {
    render(fixture().view());
    fireEvent.focus(screen.getByTestId('message-actions-user'));
    expect(screen.getByTestId('message-actions-toolbar')).toBeVisible();
  });

  it('subscribes to Android back only while actions are visible and removes the handler on close or unmount', () => {
    nativeBack.platform.OS = 'android';
    const mounted = render(fixture().view());
    expect(nativeBack.addEventListener).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('bubble-user'));
    expect(nativeBack.addEventListener).toHaveBeenCalledTimes(1);
    expect(nativeBack.addEventListener).toHaveBeenCalledWith('hardwareBackPress', expect.any(Function));
    const handler = nativeBack.addEventListener.mock.calls[0][1] as () => boolean;
    act(() => {
      expect(handler()).toBe(true);
    });
    expect(screen.queryByTestId('message-actions-toolbar')).not.toBeInTheDocument();
    expect(nativeBack.remove).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('bubble-user'));
    expect(nativeBack.addEventListener).toHaveBeenCalledTimes(2);
    mounted.unmount();
    expect(nativeBack.remove).toHaveBeenCalledTimes(2);
  });

  it.each(['web', 'ios'])('does not subscribe to hardware back on %s while preserving hover and explicit close', platform => {
    nativeBack.platform.OS = platform;
    render(fixture().view());
    movePointer(screen.getByTestId('message-actions-user'), 'over');
    expect(screen.getByTestId('message-actions-toolbar')).toBeVisible();
    movePointer(screen.getByTestId('message-actions-user'), 'out');
    expect(screen.queryByTestId('message-actions-toolbar')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('bubble-user'));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByTestId('message-actions-toolbar')).not.toBeInTheDocument();
    expect(nativeBack.addEventListener).not.toHaveBeenCalled();
    expect(nativeBack.remove).not.toHaveBeenCalled();
  });

  it('reveals assistant copy and explicit retry on long press without starting a retry or loading an editor', async () => {
    const f = fixture([message('assistant', 'assistant', 'Full assistant response')]);
    const copy = vi.fn(async () => {});
    render(
      <NativeAgentChatView
        adapter={f.adapter}
        onCopyMessage={copy}
        labels={{ copyMessage: '复制', retryTurn: '重试' }}
        resolveErrorPresentation={() => null}
        genericErrorPresentation={{ title: 'Failed', message: 'Retry' }}
      />,
    );
    expect(screen.queryByTestId('message-actions-toolbar')).not.toBeInTheDocument();
    fireEvent.contextMenu(screen.getByTestId('bubble-assistant'));
    fireEvent.contextMenu(screen.getByTestId('bubble-assistant'));
    const toolbar = screen.getByTestId('message-actions-toolbar');
    expect(toolbar).toHaveStyle({ opacity: '1', alignSelf: 'flex-start' });
    expect(f.adapter.retryTurn).not.toHaveBeenCalled();
    expect(f.editing.loadSource).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Edit and branch' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    await waitFor(() => {
      expect(copy).toHaveBeenCalledWith(f.adapter.messages[0]);
    });
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => {
      expect(f.adapter.retryTurn).toHaveBeenCalledWith('turn');
    });
  });

  it('reveals actions below the bubble on hover or tap without retrying the turn', () => {
    const f = fixture();
    render(f.view());
    expect(screen.queryByRole('button', { name: 'Edit and branch' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('message-actions-toolbar')).not.toBeInTheDocument();
    movePointer(screen.getByTestId('message-actions-user'), 'over');
    const toolbar = screen.getByTestId('message-actions-toolbar');
    expect(toolbar).toContainElement(screen.getByRole('button', { name: 'Edit and branch' }));
    expect(screen.getByTestId('bubble-user')).not.toContainElement(toolbar);
    movePointer(screen.getByTestId('message-actions-user'), 'out');
    expect(screen.queryByTestId('message-actions-toolbar')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('bubble-user'));
    expect(screen.getByRole('button', { name: 'Edit and branch' })).toBeVisible();
    expect(f.adapter.retryTurn).not.toHaveBeenCalled();
  });

  it('renders asynchronously loaded branches through GiftedChat memo without replacing the message or losing an open draft', async () => {
    const f = fixture();
    const branches = f.editing.branches;
    f.editing.branches = [];
    const mounted = render(f.view());
    fireEvent.click(screen.getByTestId('bubble-user'));
    fireEvent.click(screen.getByRole('button', { name: 'Edit and branch' }));
    const editor = await screen.findByRole('textbox');
    fireEvent.change(editor, { target: { value: 'retain draft' } });
    f.adapter.editing = { ...f.editing, branches };
    mounted.rerender(f.view());
    expect(screen.getByRole('button', { name: 'Next history' })).toBeVisible();
    expect(screen.getByRole('textbox')).toBe(editor);
    expect(editor).toHaveValue('retain draft');
  });

  it('delegates copy from the outside toolbar to the host full-content handler', async () => {
    const f = fixture();
    const copy = vi.fn(async () => {});
    render(
      <NativeAgentChatView
        adapter={f.adapter}
        resolveErrorPresentation={() => null}
        genericErrorPresentation={{ title: 'Failed', message: 'Retry' }}
        onCopyMessage={copy}
        labels={{ copyMessage: '复制' }}
      />,
    );
    fireEvent.click(screen.getByTestId('bubble-user'));
    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    await waitFor(() => {
      expect(copy).toHaveBeenCalledWith(f.adapter.messages[0]);
    });
    expect(f.editing.loadSource).not.toHaveBeenCalled();
  });

  it('autosaves full-source edits, flushes on back/Escape, discards, sends and switches branches', async () => {
    const f = fixture();
    render(f.view());
    fireEvent.click(screen.getByTestId('bubble-user'));
    fireEvent.click(screen.getByRole('button', { name: 'Edit and branch' }));
    const input = await screen.findByRole('textbox', { name: 'Edit message' });
    expect(input).toHaveValue('Full original message');
    fireEvent.change(input, { target: { value: 'draft text' } });
    await waitFor(() => {
      expect(f.draft()?.text).toBe('draft text');
    });
    fireEvent.change(input, { target: { value: 'back draft' } });
    fireEvent.click(screen.getByText('Native back'));
    await waitFor(() => expect(screen.queryByRole('textbox')).not.toBeInTheDocument());
    expect(f.draft()?.text).toBe('back draft');
    fireEvent.click(screen.getByRole('button', { name: 'Edit and branch' }));
    expect(await screen.findByRole('textbox')).toHaveValue('back draft');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'escape draft' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('textbox')).not.toBeInTheDocument());
    expect(f.draft()?.text).toBe('escape draft');
    fireEvent.click(screen.getByRole('button', { name: 'Edit and branch' }));
    await screen.findByRole('textbox');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'discard me' } });
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.queryByRole('textbox')).not.toBeInTheDocument());
    expect(f.draft()?.text).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Edit and branch' }));
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'new branch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(f.editing.submit).toHaveBeenCalledWith('user', 'new branch', 'source', f.draft()?.revision);
    });
    await waitFor(() => expect(screen.queryByRole('textbox')).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Next history' }));
    await waitFor(() => {
      expect(f.editing.switchBranch).toHaveBeenCalledWith('branch', 'variant');
    });
  });

  it('shows live status and folds completed calls under a single summary', () => {
    const f = fixture();
    f.adapter.isRunning = true;
    const mounted = render(f.view());
    expect(screen.getByText('Working…')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('bubble-user'));
    expect(screen.getByRole('button', { name: 'Edit and branch' })).toBeDisabled();
    f.adapter.isRunning = false;
    f.adapter.messages = [
      message('user', 'user', 'Question'),
      message('tool1', 'tool', 'first result', { toolActivity: [{ kind: 'result', name: 'search', callId: 'one', input: 'query one' }] }),
      message('tool2', 'tool', 'second result', { toolActivity: [{ kind: 'result', name: 'read', callId: 'two', input: 'path two' }] }),
      message('reply', 'assistant', 'Final answer'),
    ];
    mounted.rerender(f.view());
    expect(screen.queryByText('Working…')).not.toBeInTheDocument();
    expect(screen.getByText('Final answer')).toBeInTheDocument();
    expect(screen.queryByText('first result')).not.toBeInTheDocument();
    const tools = screen.getByRole('button', { name: '2 tool calls' });
    expect(tools).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(tools);
    expect(screen.getAllByRole('button', { name: '2 tool calls' })).toHaveLength(1);
    expect(screen.queryByText('query one')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'search' }));
    expect(screen.getByText('query one')).toBeInTheDocument();
    expect(screen.getByText('first result')).toBeInTheDocument();
    expect(screen.queryByText('second result')).not.toBeInTheDocument();
    fireEvent.click(tools);
    expect(tools).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: 'search' })).not.toBeInTheDocument();
    expect(screen.queryByText('first result')).not.toBeInTheDocument();
    expect(screen.getByText('Final answer')).toBeInTheDocument();
  });

  it.each([false, true])('keeps native presentations outside raw details (answered=%s)', answered => {
    const question = message('question', 'tool', 'raw question', {
      askQuestionAnswered: answered,
      toolActivity: [{ kind: 'result', name: 'ask-question', input: 'raw arguments' }],
    });
    question.presentations = [{
      kind: 'tool-result',
      toolName: 'ask-question',
      detailAvailable: false,
      payload: { type: 'ask-question', question: 'Choose', questionId: 'q' },
    }];
    const f = fixture([message('user', 'user', 'Question'), message('other', 'tool', 'other result'), question]);
    const select = vi.fn();
    render(
      <NativeAgentChatView
        adapter={f.adapter}
        resolveErrorPresentation={() => null}
        genericErrorPresentation={{ title: 'Failed', message: 'Retry' }}
        renderMessageContent={row =>
          row.messageId === 'question'
            ? <button disabled={row.metadata?.askQuestionAnswered === true} onClick={select}>Choose</button>
            : <span>{row.content}</span>}
      />,
    );
    const action = screen.getByRole('button', { name: 'Choose' });
    expect(action).toBeVisible();
    fireEvent.click(action);
    expect(select).toHaveBeenCalledTimes(answered ? 0 : 1);
    expect(screen.queryByText(/raw question|raw arguments/)).toBeNull();
    const toggle = screen.getByRole('button', { name: 'ask-question' });
    fireEvent.click(toggle);
    expect(screen.getByText('raw arguments')).toBeVisible();
    expect(screen.getByText('raw question')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Choose' })).toBe(action);
    fireEvent.click(toggle);
    expect(action).toBeVisible();
  });

  it('keeps an isolated failure in its tool card', () => {
    const f = fixture([
      message('user', 'user', 'Question'),
      message('failure', 'tool', 'Permission required', { toolActivity: [{ kind: 'result', name: 'read', isError: true }] }),
      message('reply', 'assistant', 'Please authorize access'),
    ]);
    render(f.view());
    expect(screen.getByText('Please authorize access')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^read ·/ }));
    expect(screen.getByText('Permission required')).toBeInTheDocument();
  });

  it('shows empty-content tool calls through the real Bubble custom-view path', () => {
    const f = fixture([
      message('user', 'user', 'Question'),
      message('call', 'assistant', '', { toolActivity: [{ kind: 'call', name: 'wiki-search', input: '{"filter":"[title[$:/language]]"}' }] }),
    ]);
    f.adapter.isRunning = true;
    render(f.view());
    const toggle = screen.getByRole('button', { name: 'wiki-search' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('{"filter":"[title[$:/language]]"}')).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(screen.getByText('filter: [title[$:/language]]')).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(screen.queryByText('{"filter":"[title[$:/language]]"}')).not.toBeInTheDocument();
  });

  it.each([false, true])('only labels shortened content, not omitted structured fields (contentTruncated=%s)', contentTruncated => {
    const f = fixture([
      message('reply', 'assistant', 'Short answer', {
        displayTruncation: {
          truncated: true,
          contentTruncated,
          originalCharacterCount: contentTruncated ? 100 : 12,
          originalEstimatedBytes: 300,
          originalEstimatedRenderRows: 2,
          omittedFields: ['parts', 'toolCalls'],
          capability: 'export',
        },
      }),
    ]);
    f.adapter.exportMessage = vi.fn(async () => {});
    render(f.view());
    const warning = screen.queryByText(/Message shortened for display/);
    if (contentTruncated) {
      expect(warning).toHaveTextContent('Short answer');
      expect(warning).toHaveTextContent('Message shortened for display (100 characters).');
    } else {
      expect(warning).not.toBeInTheDocument();
      expect(screen.getByText('Short answer')).toBeInTheDocument();
    }
    expect(screen.getAllByRole('button', { name: 'Export full message' })).toHaveLength(1);
  });
});

it('wires participant navigation and updated names through native message rows', async () => {
  const f = fixture([message('user', 'user', 'Hi'), message('reply', 'assistant', 'Hello')]);
  const onOpen = vi.fn();
  f.adapter.participants = { user: { id: 'self', name: 'Alice' }, agent: { id: 'agent', name: 'Researcher' }, onOpen };
  const view = render(f.view());
  fireEvent.click(screen.getByRole('button', { name: 'Open Researcher' }));
  await waitFor(() => {
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining(f.adapter.participants!.agent!), expect.objectContaining({ conversationId: 'chat' }));
  });
  expect(screen.getByText('Alice')).toBeInTheDocument();
  f.adapter.participants = { ...f.adapter.participants, agent: { id: 'agent', name: 'Reviewer' } };
  view.rerender(f.view());
  expect(screen.getByRole('button', { name: 'Open Reviewer' })).toBeInTheDocument();
  expect(screen.queryByText('Researcher')).not.toBeInTheDocument();
});

it('routes tool conversation links through the shared native adapter', async () => {
  const f = fixture([
    message('user', 'user', 'Launch task'),
    message('result', 'tool', 'Task launched', {
      toolActivity: [{ kind: 'result', name: 'task', conversationRef: { conversationId: 'child', messageId: 'opening', title: 'Child task' } }],
    }),
  ]);
  f.adapter.onOpenToolConversation = vi.fn();
  render(f.view());
  fireEvent.click(screen.getByRole('button', { name: 'task' }));
  fireEvent.click(screen.getByRole('button', { name: 'Open Child task' }));
  await waitFor(() => {
    expect(f.adapter.onOpenToolConversation).toHaveBeenCalledWith({ conversationId: 'child', messageId: 'opening', title: 'Child task' });
  });
});

it('renders incoming conversation model-user turns as source messages without a local editor', () => {
  const f = fixture([
    message('inbox', 'user', 'A source message', { conversationInbox: { references: [{ sourceConversationId: 'source', sourceTitle: 'Source conversation' }] } }),
  ]);
  render(f.view());
  expect(screen.getByText('Source conversation')).toBeInTheDocument();
  fireEvent.contextMenu(screen.getByTestId('bubble-inbox'));
  expect(screen.queryByRole('button', { name: 'Edit and branch' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  expect(f.editing.loadSource).not.toHaveBeenCalled();
});

for (const [mode, foreground] of [['light', '#202020'], ['dark', '#eeeeee']]) {
  it('uses native surface foreground for incoming model-user text in ' + mode, () => {
    nativeBack.colors.onSurface = foreground;
    const incoming = message('inbox-color', 'user', 'Incoming readable text', { conversationInbox: { references: [{ sourceConversationId: 'source' }] } });
    const f = fixture([incoming]);
    render(f.view());
    expect(screen.getByText('Incoming readable text')).toHaveStyle({ color: foreground });
    expect(incoming.role).toBe('user');
  });
}

it('formats only assistant prose and forwards the streaming flag', () => {
  const f = fixture([message('question', 'user', 'Original question'), message('stream', 'assistant', 'Answer')]);
  f.adapter.isMessageStreaming = id => id === 'stream';
  render(
    <NativeAgentChatView
      adapter={f.adapter}
      renderAssistantText={(row, streaming) => <span>{`${streaming ? 'Live' : 'Done'}: ${row.content}`}</span>}
      resolveErrorPresentation={() => null}
      genericErrorPresentation={{ title: 'Failed', message: 'Retry' }}
    />,
  );
  expect(screen.getByText('Original question')).toBeVisible();
  expect(screen.getByText('Live: Answer')).toBeVisible();
});

it('does not flash a native speaker for empty output or fragmented tool protocol', () => {
  const f = fixture([message('stream', 'assistant', '')]);
  f.adapter.isRunning = true;
  f.adapter.isMessageStreaming = id => id === 'stream';
  const view = render(f.view());
  for (const content of ['', '<', '<function_', '<function_call name="search">']) {
    f.adapter.messages = [message('stream', 'assistant', content)];
    view.rerender(f.view());
    expect(screen.queryByTestId('message-participant')).not.toBeInTheDocument();
  }
  f.adapter.messages = [message('stream', 'assistant', '', { toolActivity: [{ kind: 'call', name: 'search', callId: 'call' }] })];
  view.rerender(f.view());
  expect(screen.queryByTestId('message-participant')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'search' })).toBeVisible();
  f.adapter.messages = [message('stream', 'assistant', 'Actual answer')];
  view.rerender(f.view());
  expect(screen.getByTestId('message-participant')).toBeVisible();
  expect(screen.getByText('Actual answer')).toBeVisible();
});

describe('native history paging', () => {
  it('keeps a twenty-call group expanded across a partial-to-complete Core projection', () => {
    const data = twentyToolHistory();
    const f = fixture(data.latest.items);
    f.adapter.hasMoreBefore = true;
    const view = render(f.view());
    const toggle = screen.getByRole('button', { name: '20 loaded direct calls' });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const tool = screen.getAllByRole('button', { name: 'inspect' })[0];
    fireEvent.click(tool);
    expect(screen.getByText('Checked document 20')).toBeVisible();
    f.adapter.messages = data.earlier.items;
    view.rerender(f.view());
    expect(screen.getByRole('button', { name: '20 tool calls' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByRole('button', { name: 'inspect' }).some(node => node.getAttribute('aria-expanded') === 'true')).toBe(true);
  });

  it('uses the inverted list edge for one cancellable request and enables native anchoring', async () => {
    const f = fixture();
    const load = vi.fn((_signal?: AbortSignal) => new Promise<void>(() => {}));
    f.adapter.hasMoreBefore = true;
    f.adapter.loadMoreBefore = load;
    const view = render(f.view());
    expect(nativeBack.historyList.maintainVisibleContentPosition).toEqual({ minIndexForVisible: 0 });
    expect(screen.queryByRole('button', { name: 'Load earlier messages' })).toBeNull();
    act(() => {
      nativeBack.historyList.onScrollBeginDrag?.();
      for (let index = 0; index < 12; index++) nativeBack.historyList.onEndReached?.();
    });
    await waitFor(() => {
      expect(load).toHaveBeenCalledTimes(1);
    });
    const signal = load.mock.calls[0][0];
    f.adapter.conversationId = 'other';
    view.rerender(f.view());
    expect(signal?.aborted).toBe(true);
    act(() => {
      nativeBack.historyList.onScrollBeginDrag?.();
      nativeBack.historyList.onEndReached?.();
    });
    await waitFor(() => {
      expect(load).toHaveBeenCalledTimes(2);
    });
    view.unmount();
    expect(load.mock.calls[1][0]?.aborted).toBe(true);
  });
  it('bounds both inverted edges to one page per gesture and exposes direct tail return', async () => {
    const f = fixture();
    const before = vi.fn(async () => {});
    const after = vi.fn(async () => {});
    const jump = vi.fn(async () => {});
    Object.assign(f.adapter, { hasMoreBefore: true, hasMoreAfter: true, isAtLiveTail: false, loadMoreBefore: before, loadMoreAfter: after, jumpToLatest: jump });
    const view = render(f.view());
    act(() => {
      nativeBack.historyList.onEndReached?.();
      nativeBack.historyList.onStartReached?.();
    });
    expect(before).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Load later messages' })).toBeNull();
    act(() => {
      nativeBack.historyList.onScrollBeginDrag?.();
      nativeBack.historyList.onStartReached?.();
      nativeBack.historyList.onEndReached?.();
    });
    await waitFor(() => {
      expect(after).toHaveBeenCalledTimes(1);
    });
    await act(async () => {});
    act(() => {
      for (let index = 0; index < 12; index++) {
        nativeBack.historyList.onStartReached?.();
        nativeBack.historyList.onEndReached?.();
      }
    });
    expect(after).toHaveBeenCalledTimes(1);
    expect(before).not.toHaveBeenCalled();
    act(() => {
      nativeBack.historyList.onScrollBeginDrag?.();
      nativeBack.historyList.onEndReached?.();
    });
    await waitFor(() => {
      expect(before).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole('button', { name: 'Back to latest' })).toBeNull();
    f.adapter.pendingNewMessageCount = 1;
    await act(async () => {
      view.rerender(f.view());
    });
    fireEvent.click(screen.getByRole('button', { name: '1 new message' }));
    await waitFor(() => {
      expect(jump).toHaveBeenCalledTimes(1);
    });
    expect(after).toHaveBeenCalledTimes(1);
    expect(before).toHaveBeenCalledTimes(1);
  });
});

it('automatically loads selected tool parameters only after opening the card', async () => {
  const f = fixture([
    message('user', 'user', 'Question'),
    message('call', 'assistant', '', { toolActivity: [{ kind: 'call', name: 'inspect', callId: 'call-id', inputTruncated: true }] }),
  ]);
  const load = vi.fn(async () => ({ text: 'private parameter', itemCount: 1, truncated: false }));
  f.adapter.loadMessageDetail = load;
  render(f.view());
  expect(load).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'inspect' }));
  await waitFor(() => {
    expect(load).toHaveBeenCalledTimes(1);
  });
  expect(load).toHaveBeenCalledWith(
    expect.objectContaining({ messageId: 'call' }),
    expect.objectContaining({ toolInput: { name: 'inspect', callId: 'call-id', index: 0 }, limit: 50, signal: expect.any(AbortSignal) }),
  );
  expect(await screen.findByText('private parameter')).toBeInTheDocument();
});
