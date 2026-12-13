import { act, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { ConversationMessageListProjection, ConversationTimelineMessageEntry } from 'memeloop';
import React from 'react';
import type { GiftedChatProps, SendProps } from 'react-native-gifted-chat';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { MemeLoopChatAdapter } from '../chat/coreTypes.js';
import { NativeAgentChatView } from '../native/AgentChatView.js';

const nativeCapture = vi.hoisted(() => ({
  dimensions: { width: 1_024, height: 768, scale: 1, fontScale: 1 },
  giftedMessageCount: 0,
  isRTL: false,
  styles: [] as unknown[],
  timelineEntryCount: 0,
  timelineList: {} as { onScrollBeginDrag?: () => void; onStartReached?: () => void; onEndReached?: () => void },
  send: vi.fn(),
  scrollToIndex: vi.fn(),
  scrollToOffset: vi.fn(),
  giftedMessageIds: [] as (string | number)[],
  listViewProps: undefined as GiftedChatProps['listViewProps'],
  composerProps: {} as Pick<GiftedChatProps, 'textInputProps' | 'textInputStyle'>,
}));

const themeColors = vi.hoisted(() => ({
  backdrop: 'paper-backdrop',
  error: 'paper-error',
  inverseOnSurface: 'paper-inverse-on-surface',
  inverseSurface: 'paper-inverse-surface',
  onPrimary: 'paper-on-primary',
  onPrimaryContainer: 'paper-on-primary-container',
  onSurface: 'paper-on-surface',
  onSurfaceVariant: 'paper-on-surface-variant',
  outline: 'paper-outline',
  primary: 'paper-primary',
  primaryContainer: 'paper-primary-container',
  surface: 'paper-surface',
  surfaceVariant: 'paper-surface-variant',
}));

vi.mock('react-native', async () => {
  const ReactModule = await import('react');
  const recordStyle = (style: unknown): string | undefined => {
    nativeCapture.styles.push(style);
    return style === undefined ? undefined : JSON.stringify(style);
  };
  const View = ({ children, style }: { children?: React.ReactNode; style?: unknown }) => ReactModule.createElement('div', { 'data-native-style': recordStyle(style) }, children);
  const Text = ({ children, numberOfLines, style }: { children?: React.ReactNode; numberOfLines?: number; style?: unknown }) =>
    ReactModule.createElement('span', {
      'data-native-style': recordStyle(style),
      'data-number-of-lines': numberOfLines,
    }, children);
  const Pressable = ({
    accessibilityLabel,
    accessibilityState,
    children,
    disabled,
    onPress,
    style,
  }: {
    accessibilityLabel?: string;
    accessibilityState?: { selected?: boolean };
    children?: React.ReactNode;
    disabled?: boolean;
    onPress?: () => void;
    style?: unknown;
  }) =>
    ReactModule.createElement('button', {
      'aria-label': accessibilityLabel,
      'aria-pressed': accessibilityState?.selected,
      'data-native-style': recordStyle(style),
      disabled,
      onClick: onPress,
      type: 'button',
    }, children);
  const Modal = ({ children, visible }: { children?: React.ReactNode; visible?: boolean }) =>
    visible ? ReactModule.createElement('div', { 'data-testid': 'native-modal' }, children) : null;
  const TextInput = ({ accessibilityLabel, style }: { accessibilityLabel?: string; style?: unknown }) =>
    ReactModule.createElement('input', { 'aria-label': accessibilityLabel, 'data-native-style': recordStyle(style) });
  const FlatList = <ItemT,>({ data, ListFooterComponent, ListHeaderComponent, renderItem, ...edges }: {
    onScrollBeginDrag?: () => void;
    onStartReached?: () => void;
    onEndReached?: () => void;
    data: readonly ItemT[];
    ListFooterComponent?: React.ReactNode;
    ListHeaderComponent?: React.ReactNode;
    renderItem: (info: { item: ItemT; index: number }) => React.ReactNode;
  }) => {
    nativeCapture.timelineEntryCount = data.length;
    nativeCapture.timelineList = edges;
    return ReactModule.createElement(
      ReactModule.Fragment,
      undefined,
      ListHeaderComponent,
      ...data.map((item, index) => ReactModule.createElement(ReactModule.Fragment, { key: index }, renderItem({ item, index }))),
      ListFooterComponent,
    );
  };
  return {
    Platform: { OS: 'web' },
    BackHandler: { addEventListener: () => ({ remove: () => {} }) },
    FlatList,
    I18nManager: {
      get isRTL() {
        return nativeCapture.isRTL;
      },
    },
    Modal,
    Pressable,
    Text,
    TextInput,
    useWindowDimensions: () => nativeCapture.dimensions,
    View,
  };
});

vi.mock('react-native-paper', async () => ({
  ...(await import('./nativePaperMock.js')).nativePaperControls,
  useTheme: () => ({ colors: themeColors }),
}));

vi.mock('react-native-gifted-chat', async () => {
  const ReactModule = await import('react');
  return {
    Send: ({ label, sendButtonProps, text, onSend }: SendProps) =>
      ReactModule.createElement('button', {
        'aria-label': sendButtonProps?.accessibilityLabel,
        onClick: () => onSend?.({ text }, true),
      }, label),
    InputToolbar: ({ containerStyle }: { containerStyle?: unknown }) => {
      nativeCapture.styles.push(containerStyle);
      return null;
    },
    GiftedChat: ({ messages, renderSend, renderInputToolbar, textInputProps, textInputStyle, messageContainerRef, listViewProps }: GiftedChatProps) => {
      ReactModule.useImperativeHandle(messageContainerRef, () => ({ scrollToIndex: nativeCapture.scrollToIndex, scrollToOffset: nativeCapture.scrollToOffset }));
      nativeCapture.giftedMessageCount = messages.length;
      nativeCapture.giftedMessageIds = messages.map(message => message._id);
      nativeCapture.listViewProps = listViewProps;
      nativeCapture.composerProps = { textInputProps, textInputStyle };
      return ReactModule.createElement('div', { 'data-testid': 'gifted-chat' }, renderSend?.({ text: ' hello ', onSend: nativeCapture.send }), renderInputToolbar?.({}));
    },
  };
});

const genericErrorPresentation = { title: 'Operation failed', message: 'Try again.' };

function message(index: number): ConversationMessageListProjection {
  return {
    messageId: `message-${index}`,
    turnId: `message-${index}`,
    conversationId: 'long-chat',
    originNodeId: 'node',
    originSequence: index + 1,
    timestamp: index,
    lamportClock: index + 1,
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `message ${index}`,
  };
}

function timelineEntry(index: number): ConversationTimelineMessageEntry {
  return {
    kind: 'message',
    entryId: `message-${index}`,
    conversationId: 'long-chat',
    cursor: `cursor-${index}`,
    timestamp: 1_700_000_000_000 + index,
    lamportClock: index + 1,
    originNodeId: 'node',
    entryIndex: index,
    turnIndex: index,
    messageId: `message-${index}`,
    turnId: `message-${index}`,
    role: 'user',
    actorId: 'user',
    actorLabel: 'device:opaque-id',
    turnConclusionPreview: `Final answer ${index}`,
    preview: `remember ${index}`,
  };
}

function adapter(messages: readonly ConversationMessageListProjection[], entries: ConversationTimelineMessageEntry[]): MemeLoopChatAdapter {
  return {
    conversationId: 'long-chat',
    messages,
    timeline: {
      reset: false,
      items: entries,
      revision: 'revision-1',
      totalMessages: 1_000_000,
      totalTurns: 1_000_000,
      totalEntries: 1_000_000,
      hasMoreBefore: false,
      hasMoreAfter: true,
    },
    isRunning: false,
    isLoading: false,
    error: null,
    sendMessage: vi.fn().mockResolvedValue(undefined),
    cancel: vi.fn().mockResolvedValue(undefined),
    deleteTurn: vi.fn().mockResolvedValue(undefined),
    retryTurn: vi.fn().mockResolvedValue(undefined),
    executionTargets: [
      { value: { kind: 'local' }, label: 'Local' },
      { value: { kind: 'remote', peerId: 'remote' }, label: 'Remote' },
    ],
    activeExecutionTarget: { kind: 'local' },
    setExecutionTarget: vi.fn().mockResolvedValue(undefined),
  };
}

function renderNative(chatAdapter: MemeLoopChatAdapter): ReturnType<typeof render> {
  return render(
    <NativeAgentChatView
      adapter={chatAdapter}
      labels={{ timelineTimestamp: timestamp => `When ${timestamp}` }}
      resolveErrorPresentation={() => null}
      genericErrorPresentation={genericErrorPresentation}
    />,
  );
}

describe('NativeAgentChatView timeline accessibility', () => {
  it('continues an empty native composer without sending text, and switches to stop while running', async () => {
    const continueConversation = vi.fn().mockResolvedValue(undefined);
    const chat = { ...adapter([], []), canContinue: true, continueConversation, hasMoreAfter: true, isAtLiveTail: false, windowAnchorMessageId: 'old-anchor' };
    const view = renderNative(chat);
    const primaryAction = screen.getByRole('button', { name: 'Continue generating' });
    expect(primaryAction).toHaveAttribute('data-icon', 'play');
    expect(primaryAction).toBeEmptyDOMElement();
    fireEvent.click(primaryAction);
    await act(async () => {});
    expect(continueConversation).toHaveBeenCalledTimes(1);
    expect(chat.sendMessage).not.toHaveBeenCalled();
    view.rerender(<NativeAgentChatView adapter={{ ...chat, isRunning: true }} resolveErrorPresentation={() => null} genericErrorPresentation={genericErrorPresentation} />);
    const stop = screen.getByRole('button', { name: 'Stop generating' });
    expect(stop).toBe(primaryAction);
    expect(stop).toHaveAttribute('data-icon', 'stop');
    fireEvent.click(stop);
    await act(async () => {});
    expect(chat.cancel).toHaveBeenCalledTimes(1);
  });
  it.each([undefined, '发送'])('localizes send and keeps the exact draft in GiftedChat until the host accepts it (%s)', send => {
    render(
      <NativeAgentChatView
        adapter={adapter([], [])}
        labels={send ? { send } : undefined}
        resolveErrorPresentation={() => null}
        genericErrorPresentation={genericErrorPresentation}
      />,
    );
    const button = screen.getByRole('button', { name: send ?? 'Send' });
    expect(button).toHaveAttribute('data-icon', 'send');
    expect(button).toBeEmptyDOMElement();
    fireEvent.click(button);
    expect(nativeCapture.send).toHaveBeenCalledWith({ text: ' hello ' }, false);
  });

  beforeEach(() => {
    nativeCapture.send.mockClear();
    nativeCapture.scrollToIndex.mockReset();
    nativeCapture.scrollToOffset.mockReset();
    nativeCapture.dimensions = { width: 1_024, height: 768, scale: 1, fontScale: 1 };
    nativeCapture.giftedMessageCount = 0;
    nativeCapture.isRTL = false;
    nativeCapture.styles.length = 0;
    nativeCapture.timelineEntryCount = 0;
  });

  it('uses logical RTL layout, Paper semantic colors and large-text-safe wrapping', () => {
    nativeCapture.isRTL = true;
    nativeCapture.dimensions = { width: 320, height: 640, scale: 2, fontScale: 2 };
    renderNative(adapter([message(0)], [timelineEntry(0)]));
    expect(nativeCapture.composerProps.textInputProps).not.toHaveProperty('style');
    expect(nativeCapture.composerProps.textInputStyle).toMatchObject({ color: themeColors.onSurface, backgroundColor: themeColors.surfaceVariant });
    expect(nativeCapture.styles).toContainEqual(expect.objectContaining({ backgroundColor: themeColors.surface, borderTopColor: themeColors.outline }));

    const navigation = screen.getByRole('button', { name: 'Conversation timeline: Turn 1 of 1000000' });
    fireEvent.click(navigation);
    expect(nativeCapture.styles).toContainEqual(expect.objectContaining({
      flexDirection: 'row-reverse',
      minHeight: 48,
    }));
    expect(nativeCapture.styles).toContainEqual(expect.objectContaining({
      backgroundColor: themeColors.surface,
      borderTopEndRadius: 16,
      borderTopStartRadius: 16,
      maxHeight: '85%',
    }));
    expect(nativeCapture.styles).toContainEqual(expect.objectContaining({
      backgroundColor: themeColors.primaryContainer,
      minHeight: 44,
    }));
    expect(screen.getByText('Final answer 0')).not.toHaveAttribute('data-number-of-lines');
  });

  it.each([1, 2])('keeps compact target and history menus reachable at font scale %s', fontScale => {
    nativeCapture.dimensions = { width: 320, height: 640, scale: 2, fontScale };
    const chatAdapter = adapter([message(0)], [timelineEntry(0)]);
    const longDeviceName = 'Local desktop with a very long device name on a narrow phone';
    chatAdapter.executionTargets![0].label = longDeviceName;
    render(
      <NativeAgentChatView
        title='A conversation title that wraps on a narrow phone'
        adapter={chatAdapter}
        resolveErrorPresentation={() => null}
        genericErrorPresentation={genericErrorPresentation}
      />,
    );
    expect(screen.getByText('A conversation title that wraps on a narrow phone')).toBeVisible();
    const local = screen.getByRole('button', { name: longDeviceName });
    expect(local.parentElement?.parentElement).toHaveAttribute('data-native-style', JSON.stringify({ flexShrink: 1, minWidth: 0 }));
    const navigation = screen.getByRole('button', { name: 'Conversation timeline: Turn 1 of 1000000' });
    expect(screen.queryByRole('menuitem', { name: 'Remote' })).not.toBeInTheDocument();
    fireEvent.click(local);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remote' }));
    expect(chatAdapter.setExecutionTarget).toHaveBeenCalledWith({ kind: 'remote', peerId: 'remote' }, { restartCurrentTurn: false });
    expect(screen.queryByRole('menuitem', { name: 'Remote' })).not.toBeInTheDocument();
    fireEvent.click(local);
    fireEvent.click(screen.getByRole('menuitem', { name: longDeviceName }));
    expect(chatAdapter.setExecutionTarget).toHaveBeenCalledWith({ kind: 'local' }, { restartCurrentTurn: false });
    fireEvent.click(navigation);
    expect(screen.getByTestId('native-modal')).toBeVisible();
  });

  it('announces the final answer for a turn and omits device identities', () => {
    renderNative(adapter([message(0)], [timelineEntry(0)]));
    fireEvent.click(screen.getByRole('button', { name: 'Conversation timeline: Turn 1 of 1000000' }));

    const rowLabel = 'Turn 1 of 1000000. When 1700000000000. Final answer 0';
    const row = screen.getByRole('button', { name: rowLabel });
    expect(row).toHaveAttribute('aria-pressed', 'true');
    expect(JSON.parse(row.getAttribute('data-native-style') ?? '{}')).toMatchObject({ minHeight: 44 });
    expect(screen.getByText('When 1700000000000')).toBeInTheDocument();
    expect(screen.getByText('Final answer 0')).toBeInTheDocument();
    expect(screen.queryByText('device:opaque-id')).not.toBeInTheDocument();
  });

  it('keeps native message and timeline views bounded for a million-entry conversation', () => {
    renderNative(adapter(
      Array.from({ length: 200 }, (_, index) => message(index)),
      Array.from({ length: 50 }, (_, index) => timelineEntry(index)),
    ));

    expect(nativeCapture.giftedMessageCount).toBe(50);
    fireEvent.click(screen.getByRole('button', { name: 'Conversation timeline: Turn 50 of 1000000' }));
    expect(nativeCapture.timelineEntryCount).toBe(50);
    expect(screen.getAllByRole('button', { name: /^Turn \d+ of 1000000\./u })).toHaveLength(50);
  });

  it('positions a timeline request once across streamed updates and permits selecting the same entry again', () => {
    let chatAdapter = adapter([message(0), message(1)], [timelineEntry(0), timelineEntry(1)]);
    const view = () => <NativeAgentChatView adapter={chatAdapter} resolveErrorPresentation={() => null} genericErrorPresentation={genericErrorPresentation} />;
    const mounted = render(view());
    const select = (index: number) => {
      fireEvent.click(screen.getByRole('button', { name: /^Conversation timeline:/u }));
      fireEvent.click(screen.getByRole('button', { name: new RegExp(`^Turn ${index + 1} of 1000000\\.`) }));
    };
    select(0);
    expect(nativeCapture.scrollToIndex).toHaveBeenCalledTimes(1);
    expect(nativeCapture.scrollToIndex).toHaveBeenLastCalledWith({ animated: true, index: 1, viewPosition: 0.5 });
    for (let tick = 0; tick < 20; tick += 1) {
      chatAdapter = { ...chatAdapter, messages: [message(0), { ...message(1), content: `stream ${tick}` }] };
      mounted.rerender(view());
    }
    expect(nativeCapture.scrollToIndex).toHaveBeenCalledTimes(1);
    select(0);
    expect(nativeCapture.scrollToIndex).toHaveBeenCalledTimes(2);
    select(1);
    expect(nativeCapture.scrollToIndex).toHaveBeenCalledTimes(3);
    expect(nativeCapture.scrollToIndex).toHaveBeenLastCalledWith({ animated: true, index: 0, viewPosition: 0.5 });
  });

  it('waits for a paged timeline target before positioning it', () => {
    let chatAdapter = adapter([message(4)], [timelineEntry(0), timelineEntry(4)]);
    chatAdapter.loadAround = vi.fn().mockResolvedValue(undefined);
    const view = () => <NativeAgentChatView adapter={chatAdapter} resolveErrorPresentation={() => null} genericErrorPresentation={genericErrorPresentation} />;
    const mounted = render(view());
    fireEvent.click(screen.getByRole('button', { name: /^Conversation timeline:/u }));
    fireEvent.click(screen.getByRole('button', { name: /^Turn 1 of 1000000\./u }));
    expect(nativeCapture.scrollToIndex).not.toHaveBeenCalled();
    chatAdapter = { ...chatAdapter, messages: [message(0), message(1)] };
    mounted.rerender(view());
    expect(nativeCapture.scrollToIndex).toHaveBeenCalledTimes(1);
    expect(nativeCapture.scrollToIndex).toHaveBeenLastCalledWith({ animated: true, index: 1, viewPosition: 0.5 });
    mounted.rerender(view());
    expect(nativeCapture.scrollToIndex).toHaveBeenCalledTimes(1);
  });

  it('positions new host anchors and conversation changes once', () => {
    let chatAdapter = { ...adapter([message(0), message(1)], [timelineEntry(0), timelineEntry(1)]), windowAnchorMessageId: 'message-0' };
    const view = () => <NativeAgentChatView adapter={chatAdapter} resolveErrorPresentation={() => null} genericErrorPresentation={genericErrorPresentation} />;
    const mounted = render(view());
    expect(nativeCapture.scrollToIndex).toHaveBeenCalledTimes(1);
    chatAdapter = { ...chatAdapter, messages: [message(0), { ...message(1), content: 'streaming update' }] };
    mounted.rerender(view());
    expect(nativeCapture.scrollToIndex).toHaveBeenCalledTimes(1);
    chatAdapter = { ...chatAdapter, windowAnchorMessageId: 'message-1' };
    mounted.rerender(view());
    expect(nativeCapture.scrollToIndex).toHaveBeenCalledTimes(2);
    expect(nativeCapture.scrollToIndex).toHaveBeenLastCalledWith({ animated: true, index: 0, viewPosition: 0.5 });
    chatAdapter = { ...chatAdapter, conversationId: 'next-chat', messages: chatAdapter.messages.map(item => ({ ...item, conversationId: 'next-chat' })) };
    mounted.rerender(view());
    expect(nativeCapture.scrollToIndex).toHaveBeenCalledTimes(3);
  });

  it('expands completed work before positioning the selected tool', () => {
    const messages = [message(0), message(1), message(2), message(3)].map((item, index) => ({
      ...item,
      turnId: 'turn',
      role: index === 0 ? 'user' as const : index === 3 ? 'assistant' as const : 'tool' as const,
    }));
    const chatAdapter = adapter(messages, [timelineEntry(1)]);
    const view = () => <NativeAgentChatView adapter={chatAdapter} resolveErrorPresentation={() => null} genericErrorPresentation={genericErrorPresentation} />;
    const mounted = render(view());
    expect(nativeCapture.giftedMessageIds).toEqual(['message-3', 'tools:long-chat:turn:tail', 'message-0']);
    nativeCapture.scrollToIndex.mockImplementation(({ index }: { index: number }) => {
      expect(nativeCapture.giftedMessageIds[index]).toBe('message-1');
    });
    fireEvent.click(screen.getByRole('button', { name: /^Conversation timeline:/u }));
    fireEvent.click(screen.getByRole('button', { name: /^Turn 2 of 1000000\./u }));
    expect(nativeCapture.giftedMessageIds).toEqual(['message-3', 'message-2', 'message-1', 'tools:long-chat:turn:tail', 'message-0']);
    expect(nativeCapture.scrollToIndex).toHaveBeenCalledTimes(1);
    mounted.rerender(view());
    expect(nativeCapture.scrollToIndex).toHaveBeenCalledTimes(1);
  });

  it('retries a positioning call that throws while the list is laying out', () => {
    const chatAdapter = { ...adapter([message(0)], [timelineEntry(0)]), onObserverError: vi.fn() };
    nativeCapture.scrollToIndex.mockImplementationOnce(() => {
      throw new Error('Cell layout pending');
    });
    const view = () => <NativeAgentChatView adapter={chatAdapter} resolveErrorPresentation={() => null} genericErrorPresentation={genericErrorPresentation} />;
    render(view());
    fireEvent.click(screen.getByRole('button', { name: /^Conversation timeline:/u }));
    fireEvent.click(screen.getByRole('button', { name: /^Turn 1 of 1000000\./u }));
    expect(nativeCapture.scrollToIndex).toHaveBeenCalledTimes(1);
    expect(chatAdapter.onObserverError).toHaveBeenCalledTimes(1);
    act(() => nativeCapture.listViewProps?.onLayout?.());
    expect(nativeCapture.scrollToIndex).toHaveBeenCalledTimes(2);
    act(() => nativeCapture.listViewProps?.onContentSizeChange?.());
    expect(nativeCapture.scrollToIndex).toHaveBeenCalledTimes(2);
  });

  it('retries an unmeasured index after content layout, then keeps the resulting position stable', () => {
    const chatAdapter = adapter(Array.from({ length: 5 }, (_, index) => message(index)), [timelineEntry(0)]);
    nativeCapture.scrollToIndex.mockImplementationOnce(() =>
      nativeCapture.listViewProps?.onScrollToIndexFailed?.({ averageItemLength: 80, highestMeasuredFrameIndex: 1, index: 4 })
    );
    renderNative(chatAdapter);
    fireEvent.click(screen.getByRole('button', { name: /^Conversation timeline:/u }));
    fireEvent.click(screen.getByRole('button', { name: /^Turn 1 of 1000000\./u }));
    expect(nativeCapture.scrollToIndex).toHaveBeenCalledTimes(1);
    expect(nativeCapture.scrollToOffset).toHaveBeenCalledWith({ animated: false, offset: 320 });
    act(() =>
      nativeCapture.listViewProps?.onViewableItemsChanged?.({ viewableItems: [{ isViewable: true, item: { _id: 'message-0', text: '', createdAt: 0, user: { _id: 'user' } } }] })
    );
    expect(nativeCapture.scrollToIndex).toHaveBeenCalledTimes(2);
    act(() => nativeCapture.listViewProps?.onContentSizeChange?.());
    expect(nativeCapture.scrollToIndex).toHaveBeenCalledTimes(2);
  });
  it('pages either timeline edge once per gesture without mounting page buttons', async () => {
    const chatAdapter = adapter([message(1)], [timelineEntry(1)]);
    chatAdapter.timeline = { ...chatAdapter.timeline!, hasMoreBefore: true, hasMoreAfter: true };
    chatAdapter.loadTimelineBefore = vi.fn(async () => {});
    chatAdapter.loadTimelineAfter = vi.fn(async () => {});
    render(<NativeAgentChatView adapter={chatAdapter} resolveErrorPresentation={() => null} genericErrorPresentation={genericErrorPresentation} />);
    fireEvent.click(screen.getByRole('button', { name: /^Conversation timeline:/u }));
    expect(screen.queryByRole('button', { name: 'Load earlier messages' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Load later messages' })).toBeNull();
    await act(async () => { nativeCapture.timelineList.onStartReached?.(); nativeCapture.timelineList.onEndReached?.(); });
    expect(chatAdapter.loadTimelineBefore).not.toHaveBeenCalled();
    expect(chatAdapter.loadTimelineAfter).not.toHaveBeenCalled();
    await act(async () => { nativeCapture.timelineList.onScrollBeginDrag?.(); nativeCapture.timelineList.onEndReached?.(); nativeCapture.timelineList.onStartReached?.(); });
    expect(chatAdapter.loadTimelineAfter).toHaveBeenCalledTimes(1);
    await act(async () => { nativeCapture.timelineList.onEndReached?.(); });
    expect(chatAdapter.loadTimelineAfter).toHaveBeenCalledTimes(1);
    await act(async () => { nativeCapture.timelineList.onScrollBeginDrag?.(); nativeCapture.timelineList.onStartReached?.(); });
    expect(chatAdapter.loadTimelineBefore).toHaveBeenCalledTimes(1);
  });

});
