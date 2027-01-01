import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { NativeAgentChatView, type NativeMemeLoopChatAdapter, type NativeMemeLoopFileAttachment } from '../native/AgentChatView.js';

interface CapturedGiftedChatProps {
  text?: string;
  textInputProps?: { onSubmitEditing?: () => void };
  onInputTextChanged?: (text: string) => void;
  renderInputToolbar?: (props: object) => React.ReactNode;
  onSend?: (messages: Array<{ text: string }>) => void;
  renderSend?: (props: { text?: string; onSend: (message: { text?: string }, reset: boolean) => void }) => React.ReactNode;
  renderAccessory?: () => React.ReactNode;
  renderActions?: () => React.ReactNode;
}

const capture = vi.hoisted(() => ({
  dimensions: { width: 1_024, height: 768, scale: 1, fontScale: 1 },
  gifted: undefined as CapturedGiftedChatProps | undefined,
}));

vi.mock('react-native', async () => {
  const ReactModule = await import('react');
  const View = ({ accessibilityLabel, children, style }: { accessibilityLabel?: string; children?: React.ReactNode; style?: unknown }) =>
    ReactModule.createElement('div', { 'aria-label': accessibilityLabel, 'data-native-style': JSON.stringify(style) }, children);
  const Text = ({ children, numberOfLines, style }: { children?: React.ReactNode; numberOfLines?: number; style?: unknown }) =>
    ReactModule.createElement('span', { 'data-native-style': JSON.stringify(style), 'data-number-of-lines': numberOfLines }, children);
  const Pressable = ({ accessibilityLabel, children, disabled, onPress, style }: {
    accessibilityLabel?: string;
    children?: React.ReactNode;
    disabled?: boolean;
    onPress?: () => void;
    style?: unknown;
  }) =>
    ReactModule.createElement('button', {
      'aria-label': accessibilityLabel,
      'data-native-style': JSON.stringify(style),
      disabled,
      onClick: onPress,
      type: 'button',
    }, children);
  return {
    Platform: { OS: 'web' },
    BackHandler: { addEventListener: () => ({ remove: () => {} }) },
    FlatList: () => null,
    I18nManager: { isRTL: false },
    Image: () => null,
    Modal: ({ children, visible }: { children?: React.ReactNode; visible?: boolean }) => visible ? ReactModule.createElement('div', undefined, children) : null,
    Pressable,
    ScrollView: View,
    Text,
    TextInput: () => ReactModule.createElement('input'),
    useWindowDimensions: () => capture.dimensions,
    View,
  };
});

vi.mock('react-native-paper', async () => ({
  ...(await import('./nativePaperMock.js')).nativePaperControls,
  useTheme: () => ({
    colors: {
      backdrop: 'backdrop',
      error: 'error',
      inverseOnSurface: 'inverse-on-surface',
      inverseSurface: 'inverse-surface',
      onPrimary: 'on-primary',
      onPrimaryContainer: 'on-primary-container',
      onSurface: 'on-surface',
      onSurfaceVariant: 'on-surface-variant',
      outline: 'outline',
      primary: 'primary',
      primaryContainer: 'primary-container',
      surface: 'surface',
      surfaceVariant: 'surface-variant',
    },
  }),
}));

vi.mock('react-native-gifted-chat', async () => {
  const ReactModule = await import('react');
  return {
    InputToolbar: () => null,
    GiftedChat: (props: CapturedGiftedChatProps) => {
      capture.gifted = props;
      return ReactModule.createElement(
        'div',
        { 'data-testid': 'gifted-chat' },
        ReactModule.createElement('div', { 'data-testid': 'input-toolbar' }, props.renderInputToolbar?.({})),
        props.renderActions?.(),
        props.renderAccessory?.(),
        props.renderSend?.({ text: props.text, onSend: message => props.onSend?.([{ text: message.text ?? '' }]) }),
      );
    },
  };
});

const file = (filename: string, size = 10): NativeMemeLoopFileAttachment => ({
  filename,
  size,
  type: 'image/png',
  uri: `file:///private/cache/${filename}`,
});

function adapter(conversationId = 'conversation'): NativeMemeLoopChatAdapter {
  return {
    conversationId,
    messages: [],
    isRunning: false,
    isLoading: false,
    error: null,
    sendMessage: vi.fn().mockResolvedValue(undefined),
    cancel: vi.fn().mockResolvedValue(undefined),
    deleteTurn: vi.fn().mockResolvedValue(undefined),
    retryTurn: vi.fn().mockResolvedValue(undefined),
  };
}

const genericErrorPresentation = { title: 'Failed', message: 'Try again.' };

beforeEach(() => {
  capture.dimensions = { width: 1_024, height: 768, scale: 1, fontScale: 1 };
  capture.gifted = undefined;
});

describe('Native attachment composer', () => {
  it('lets a header action inspect unsent text only for the active conversation', () => {
    const inspect = vi.fn<(text: string) => void>();
    const view = (conversationId: string) => (
      <NativeAgentChatView
        adapter={adapter(conversationId)}
        headerActions={({ draftText }) => (
          <button
            onClick={() => {
              inspect(draftText);
            }}
          >
            Preview
          </button>
        )}
        resolveErrorPresentation={() => null}
        genericErrorPresentation={genericErrorPresentation}
      />
    );
    const { rerender } = render(view('first'));
    act(() => capture.gifted?.onInputTextChanged?.('  unsent  '));
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(inspect).toHaveBeenLastCalledWith('  unsent  ');
    rerender(view('second'));
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(inspect).toHaveBeenLastCalledWith('');
  });

  it('allows host actions to reuse the composer picker and its draft', async () => {
    const pickAttachment = vi.fn().mockResolvedValue(file('resource.png'));
    render(
      <NativeAgentChatView
        adapter={adapter()}
        renderAttachmentAction={({ disabled, label, pick }) => <button disabled={disabled} onClick={pick}>Resource: {label}</button>}
        pickAttachment={pickAttachment}
        resolveErrorPresentation={() => null}
        genericErrorPresentation={genericErrorPresentation}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Resource: Add image' }));
    await screen.findByText('Selected image: resource.png');
    expect(pickAttachment).toHaveBeenCalledTimes(1);
  });

  it('keeps selectors in the toolbar alongside attachments and blocks changes while busy', async () => {
    const chat = adapter();
    const pickAttachment = vi.fn().mockResolvedValue(file('draft.png'));
    const view = () => (
      <NativeAgentChatView
        adapter={chat}
        headerActions={<button>Actions</button>}
        renderComposerSelectors={({ disabled }) => <button disabled={disabled}>Workflow</button>}
        pickAttachment={pickAttachment}
        resolveErrorPresentation={() => null}
        genericErrorPresentation={genericErrorPresentation}
      />
    );
    const { rerender } = render(view());
    const toolbar = screen.getByTestId('input-toolbar');
    const selector = screen.getByRole('button', { name: 'Workflow' });
    expect(toolbar).toContainElement(selector);
    expect(toolbar).not.toContainElement(screen.getByRole('button', { name: 'Actions' }));
    expect(selector).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Add image' }));
    expect(selector).toBeDisabled();
    await screen.findByText('Selected image: draft.png');
    expect(selector).toBeEnabled();
    chat.isRunning = true;
    rerender(view());
    expect(selector).toBeDisabled();
    expect(screen.getByText('Selected image: draft.png')).toBeInTheDocument();
  });

  it('sends a running attachment from the sheet, retains failed drafts, then uses the default for keyboard and click', async () => {
    const attachment = file('running.png');
    const releaseAttachment = vi.fn();
    const chat = {
      ...adapter(),
      isRunning: true,
      sendModes: [{ id: 'first', label: 'In this turn' }, { id: 'next', label: 'Later', description: 'After this turn' }],
      defaultSendMode: 'next',
      sendMessage: vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue(undefined),
    };
    render(
      <NativeAgentChatView
        adapter={chat}
        pickAttachment={vi.fn().mockResolvedValue(attachment)}
        releaseAttachment={releaseAttachment}
        resolveErrorPresentation={() => null}
        genericErrorPresentation={genericErrorPresentation}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Add image' }));
    await screen.findByText('Selected image: running.png');
    fireEvent.click(screen.getByRole('button', { name: 'Stop generating' }));
    expect(chat.cancel).toHaveBeenCalledTimes(1);
    expect(chat.sendMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Send options' }));
    expect(screen.getByText('After this turn')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'In this turn' }));
    await screen.findByText('Try again.');
    expect(chat.sendMessage).toHaveBeenLastCalledWith({ text: '', file: attachment, sendMode: 'first' });
    expect(releaseAttachment).not.toHaveBeenCalled();
    act(() => capture.gifted?.onInputTextChanged?.('  retry  '));
    await act(async () => capture.gifted?.textInputProps?.onSubmitEditing?.());
    expect(chat.sendMessage).toHaveBeenLastCalledWith({ text: '  retry  ', file: attachment, sendMode: 'next' });
    expect(releaseAttachment).toHaveBeenCalledTimes(1);
    expect(capture.gifted?.text).toBe('');
    act(() => capture.gifted?.onInputTextChanged?.('again'));
    fireEvent.click(screen.getByRole('button', { name: 'Later' }));
    await waitFor(() => {
      expect(capture.gifted?.text).toBe('');
    });
    expect(chat.sendMessage).toHaveBeenLastCalledWith({ text: 'again', sendMode: 'next' });
    expect(chat.cancel).toHaveBeenCalledTimes(1);
  });

  it('keeps an attachment-only send action instead of continuing and releases the sent file', async () => {
    const attachment = file('attachment-only.png');
    const releaseAttachment = vi.fn().mockResolvedValue(undefined);
    const continueConversation = vi.fn().mockResolvedValue(undefined);
    const chat = { ...adapter(), canContinue: true, continueConversation };
    render(
      <NativeAgentChatView
        adapter={chat}
        pickAttachment={vi.fn().mockResolvedValue(attachment)}
        releaseAttachment={releaseAttachment}
        resolveErrorPresentation={() => null}
        genericErrorPresentation={genericErrorPresentation}
      />,
    );
    const action = screen.getByRole('button', { name: 'Continue generating' });
    fireEvent.click(screen.getByRole('button', { name: 'Add image' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Send' })).toBe(action);
    });
    expect(action).toHaveAttribute('data-icon', 'send');
    fireEvent.click(action);
    await waitFor(() => {
      expect(chat.sendMessage).toHaveBeenCalledWith({ text: '', file: attachment });
      expect(releaseAttachment).toHaveBeenCalledWith(attachment);
    });
    expect(continueConversation).not.toHaveBeenCalled();
  });

  it('selects, replaces, sends and releases host-owned files exactly once', async () => {
    const first = file('first.png');
    const second = file('second.png');
    const pickAttachment = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const releaseAttachment = vi.fn().mockResolvedValue(undefined);
    const chatAdapter = adapter();
    render(
      <NativeAgentChatView
        adapter={chatAdapter}
        labels={{
          addAttachment: 'Add image',
          removeAttachment: name => `Remove ${name}`,
          replaceAttachment: name => `Replace ${name}`,
          selectedAttachment: name => `Selected ${name}`,
        }}
        pickAttachment={pickAttachment}
        releaseAttachment={releaseAttachment}
        resolveErrorPresentation={() => null}
        genericErrorPresentation={genericErrorPresentation}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Add image' }));
    expect(await screen.findByText('Selected first.png')).toBeInTheDocument();
    expect(pickAttachment.mock.calls[0]?.[0]).toMatchObject({ conversationId: 'conversation', signal: expect.any(AbortSignal) });

    fireEvent.click(screen.getByRole('button', { name: 'Replace first.png' }));
    expect(await screen.findByText('Selected second.png')).toBeInTheDocument();
    await waitFor(() => {
      expect(releaseAttachment).toHaveBeenCalledWith(first);
    });

    await act(async () => {
      capture.gifted?.onSend?.([{ text: 'inspect this' }]);
    });
    await waitFor(() => {
      expect(chatAdapter.sendMessage).toHaveBeenCalledWith({ file: second, text: 'inspect this' });
      expect(releaseAttachment).toHaveBeenCalledWith(second);
    });
    expect(screen.queryByText('Selected second.png')).not.toBeInTheDocument();
    expect(releaseAttachment).toHaveBeenCalledTimes(2);
  });

  it('aborts a stale picker generation and releases its late result', async () => {
    let resolvePicker!: (value: NativeMemeLoopFileAttachment) => void;
    let signal: AbortSignal | undefined;
    let abortCount = 0;
    const late = file('late.png');
    const pickAttachment = vi.fn((context: { signal: AbortSignal }) => {
      signal = context.signal;
      signal.addEventListener('abort', () => {
        abortCount += 1;
      });
      return new Promise<NativeMemeLoopFileAttachment>(resolve => {
        resolvePicker = resolve;
      });
    });
    const releaseAttachment = vi.fn().mockResolvedValue(undefined);
    const view = render(
      <NativeAgentChatView
        adapter={adapter('first')}
        pickAttachment={pickAttachment}
        releaseAttachment={releaseAttachment}
        resolveErrorPresentation={() => null}
        genericErrorPresentation={genericErrorPresentation}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Add image' }));
    await waitFor(() => {
      expect(pickAttachment).toHaveBeenCalledTimes(1);
    });
    view.rerender(
      <NativeAgentChatView
        adapter={adapter('second')}
        pickAttachment={pickAttachment}
        releaseAttachment={releaseAttachment}
        resolveErrorPresentation={() => null}
        genericErrorPresentation={genericErrorPresentation}
      />,
    );
    expect(signal?.aborted).toBe(true);
    expect(abortCount).toBe(1);
    await act(async () => {
      resolvePicker(late);
    });
    await waitFor(() => {
      expect(releaseAttachment).toHaveBeenCalledWith(late);
    });
    view.unmount();
    expect(abortCount).toBe(1);
    expect(releaseAttachment).toHaveBeenCalledTimes(1);
  });

  it('rejects oversized selection and keeps compact controls narrow/large-text safe', async () => {
    capture.dimensions = { width: 320, height: 640, scale: 2, fontScale: 1.6 };
    const onError = vi.fn();
    render(
      <NativeAgentChatView
        adapter={{ ...adapter(), onError }}
        attachmentPolicy={{ maxFileBytes: 16 }}
        labels={{ addAttachment: 'Attach localized' }}
        pickAttachment={vi.fn().mockResolvedValue(file('large.png', 17))}
        resolveErrorPresentation={() => null}
        genericErrorPresentation={genericErrorPresentation}
      />,
    );
    const action = screen.getByRole('button', { name: 'Attach localized' });
    expect(action).toHaveTextContent('+');
    expect(JSON.parse(action.getAttribute('data-native-style') ?? '{}')).toMatchObject({ minHeight: 44, minWidth: 44, paddingHorizontal: 6 });
    fireEvent.click(action);
    await waitFor(() => {
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'attachment-file-too-large' }), 'select-attachment');
    });
    expect(screen.getByText('Try again.')).toBeInTheDocument();
  });
});

describe('Native conversation mentions', () => {
  it('searches, selects by ID and retries inbox delivery without sending to the current conversation', async () => {
    const chatAdapter = adapter();
    const deliver = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    chatAdapter.conversationMentions = {
      search: vi.fn().mockResolvedValue([{ conversationId: 'recipient-id', title: 'Research' }]),
      createRequestId: () => 'delivery-request',
      deliver,
    };
    render(<NativeAgentChatView adapter={chatAdapter} resolveErrorPresentation={() => null} genericErrorPresentation={genericErrorPresentation} />);
    act(() => {
      capture.gifted?.onInputTextChanged?.('Please review @Research');
    });
    fireEvent.click(await screen.findByText('Research (recipient-id)'));
    expect(capture.gifted?.text).toBe('Please review ');
    act(() => {
      capture.gifted?.onSend?.([{ text: 'Please review' }]);
    });
    await waitFor(() => {
      expect(capture.gifted?.text).toBe('Please review');
    });
    expect(chatAdapter.sendMessage).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Remove recipient Research')).toBeTruthy();
    act(() => {
      capture.gifted?.onSend?.([{ text: 'Please review' }]);
    });
    await waitFor(() => {
      expect(capture.gifted?.text).toBe('');
    });
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(deliver.mock.calls[0]).toEqual(deliver.mock.calls[1]);
    expect(deliver.mock.calls[0][0].recipientConversationIds).toEqual(['recipient-id']);
    expect(chatAdapter.sendMessage).not.toHaveBeenCalled();
  });
});
