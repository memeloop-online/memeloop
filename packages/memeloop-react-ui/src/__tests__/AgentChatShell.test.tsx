import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { type ConversationMessageListProjection, createMissingApiKeyAgentRunError } from 'memeloop';
import React from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { AgentChatShell } from '../agent/AgentChatShell.js';
import { AgentChatView } from '../agent/AgentChatView.js';
import { resolveAgentRunErrorPresentation } from '../chat/agentRunErrorPresentation.js';
import type { WebMemeLoopChatAdapter } from '../chat/types.js';

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
    configurable: true,
    value: () => {},
  });
});

function adapter(overrides: Partial<WebMemeLoopChatAdapter> = {}): WebMemeLoopChatAdapter {
  return {
    conversationId: 'conversation',
    messages: [],
    isRunning: false,
    isLoading: false,
    error: null,
    sendMessage: vi.fn().mockResolvedValue(undefined),
    cancel: vi.fn().mockResolvedValue(undefined),
    deleteTurn: vi.fn().mockResolvedValue(undefined),
    retryTurn: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function typedErrorMessage(): ConversationMessageListProjection {
  return {
    messageId: 'error-1',
    turnId: 'turn-1',
    conversationId: 'conversation',
    originNodeId: 'node-1',
    originSequence: 1,
    timestamp: 1,
    lamportClock: 1,
    role: 'error',
    content: 'raw provider body containing sk-secret',
    metadata: {
      agentRunError: createMissingApiKeyAgentRunError({ providerId: 'siliconflow', diagnosticId: 'diagnostic-1' }),
      errorDetail: { message: 'legacy raw error' },
    },
  };
}

describe('AgentChatShell', () => {
  const genericErrorPresentation = { title: 'Something went wrong', message: 'Try again.' };
  const resolveErrorPresentation = () => null;

  const sendModes = [
    { id: 'add', label: 'Supplement' },
    { id: 'later', label: 'Queue', description: 'After the current turn' },
    { id: 'prepare', label: 'Prepare first', whenIdle: 'distinct' as const },
  ];

  it('sends once from the active-run menu, keeps stop separate, and reuses the default for Enter and click', async () => {
    const chat = adapter({ isRunning: true, sendModes, defaultSendMode: 'later' });
    render(<AgentChatView adapter={chat} />);
    const input = screen.getByTestId('agent-message-input');
    fireEvent.change(input, { target: { value: 'one' } });
    fireEvent.click(screen.getByTestId('agent-stop-button'));
    expect(chat.cancel).toHaveBeenCalledTimes(1);
    expect(input).toHaveValue('one');
    expect(chat.sendMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('agent-send-mode-button'));
    expect(screen.getByTestId('agent-send-mode-later')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('After the current turn')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('agent-send-mode-add'));
    await waitFor(() => expect(input).toHaveValue(''));
    expect(chat.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'one', sendMode: 'add' }));
    fireEvent.change(input, { target: { value: 'two' } });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(chat.sendMessage).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(input).toHaveValue(''));
    expect(chat.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'two', sendMode: 'later' }));
    fireEvent.change(input, { target: { value: 'three' } });
    fireEvent.click(screen.getByTestId('agent-send-button'));
    await waitFor(() => expect(input).toHaveValue(''));
    expect(chat.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'three', sendMode: 'later' }));
    expect(chat.sendMessage).toHaveBeenCalledTimes(3);
    expect(chat.cancel).toHaveBeenCalledTimes(1);
  });

  it('collapses idle equivalents, honors distinct defaults, and hides the menu for a single action', async () => {
    const chat = adapter({ sendModes, defaultSendMode: 'prepare' });
    const view = render(<AgentChatView adapter={chat} />);
    const input = screen.getByTestId('agent-message-input');
    fireEvent.change(input, { target: { value: 'draft' } });
    fireEvent.click(screen.getByTestId('agent-send-mode-button'));
    expect(screen.getByTestId('agent-send-mode-prepare')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('agent-send-mode-add')).toHaveTextContent('Send message');
    expect(screen.queryByTestId('agent-send-mode-later')).toBeNull();
    fireEvent.click(screen.getByTestId('agent-send-mode-prepare'));
    await waitFor(() => expect(input).toHaveValue(''));
    expect(chat.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ sendMode: 'prepare' }));
    view.rerender(<AgentChatView adapter={{ ...chat, sendModes: sendModes.slice(0, 2), defaultSendMode: 'later' }} />);
    fireEvent.change(input, { target: { value: 'again' } });
    expect(screen.queryByTestId('agent-send-mode-button')).toBeNull();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(input).toHaveValue(''));
    expect(chat.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ sendMode: 'add' }));
  });

  it('accepts attachment-only drafts during legacy runs and preserves them until acceptance', async () => {
    const file = new File(['x'], 'draft.png');
    let accept!: () => void;
    const sendMessage = vi.fn(() => new Promise<void>(resolve => { accept = resolve; }));
    const chat = adapter({ isRunning: true, sendMessage });
    const clear = vi.fn();
    render(<AgentChatView adapter={chat} selectedFile={file} onClearAttachments={clear} />);
    const send = screen.getByTestId('agent-send-button');
    expect(screen.queryByTestId('agent-send-mode-button')).toBeNull();
    fireEvent.click(send);
    await waitFor(() => { expect(sendMessage).toHaveBeenCalledTimes(1); });
    expect(sendMessage).toHaveBeenCalledWith({ text: '', file, wikiTiddlers: undefined });
    expect(send).toBeDisabled();
    expect(clear).not.toHaveBeenCalled();
    fireEvent.click(send);
    accept();
    await waitFor(() => { expect(clear).toHaveBeenCalledTimes(1); });
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('continues an empty composer by click or Enter, sends drafts, stops running, and disables new conversations', async () => {
    const continueConversation = vi.fn().mockResolvedValue(undefined);
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    const cancel = vi.fn().mockResolvedValue(undefined);
    const value = adapter({ canContinue: true, continueConversation, sendMessage, cancel });
    const shell = (current: WebMemeLoopChatAdapter) => (
      <AgentChatShell
        adapter={current}
        header={{ title: 'Conversation' }}
        resolveErrorPresentation={resolveErrorPresentation}
        genericErrorPresentation={genericErrorPresentation}
      />
    );
    const view = render(shell(value));
    const primaryAction = screen.getByRole('button', { name: 'Continue generating' });
    expect(primaryAction.textContent).toBe('');
    expect(primaryAction.querySelector('svg')).not.toBeNull();
    fireEvent.click(primaryAction);
    await waitFor(() => {
      expect(continueConversation).toHaveBeenCalledTimes(1);
    });
    fireEvent.keyDown(screen.getByTestId('agent-message-input'), { key: 'Enter' });
    await waitFor(() => {
      expect(continueConversation).toHaveBeenCalledTimes(2);
    });
    expect(sendMessage).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId('agent-message-input'), { target: { value: 'A real new question' } });
    expect(screen.getByRole('button', { name: 'Send message' })).toBe(primaryAction);
    fireEvent.click(primaryAction);
    await waitFor(() => {
      expect(sendMessage).toHaveBeenCalledTimes(1);
    });
    expect(continueConversation).toHaveBeenCalledTimes(2);
    view.rerender(shell({ ...value, isRunning: true }));
    fireEvent.click(screen.getByTestId('agent-send-button'));
    await waitFor(() => {
      expect(cancel).toHaveBeenCalledTimes(1);
    });
    view.rerender(shell({ ...value, canContinue: false }));
    expect(screen.getByTestId('agent-send-button')).toBeDisabled();
  });

  it('binds host title services and reports rejected async actions', async () => {
    const onError = vi.fn();
    render(
      <AgentChatShell
        adapter={adapter({ onError })}
        header={{ title: 'Conversation', onTitleChange: vi.fn().mockRejectedValue(new Error('rename failed')) }}
        resolveErrorPresentation={resolveErrorPresentation}
        genericErrorPresentation={genericErrorPresentation}
      />,
    );

    fireEvent.click(screen.getByText('Conversation'));
    const input = screen.getByRole('textbox', { name: 'Edit title' });
    fireEvent.change(input, { target: { value: 'Renamed' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'rename failed' }), 'rename-conversation');
    });
  });

  it('loads host attachment options lazily and catches loader failures', async () => {
    const onError = vi.fn();
    const loadOptions = vi.fn().mockRejectedValue(new Error('wiki unavailable'));
    render(
      <AgentChatShell
        adapter={adapter({ onError })}
        header={{ title: 'Conversation' }}
        resolveErrorPresentation={resolveErrorPresentation}
        genericErrorPresentation={genericErrorPresentation}
        attachmentSelector={{
          labels: {
            addAttachment: 'Add attachment',
            addFile: 'Add file',
            searchPlaceholder: 'Search wiki',
            noOptions: 'Nothing found',
          },
          loadOptions,
        }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Add attachment' }));
    await waitFor(() => {
      expect(loadOptions).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'wiki unavailable' }), 'load-attachment-options');
    });
  });

  it('finds a matching title past the initial attachment suggestions and distinguishes workspaces', async () => {
    const onSelect = vi.fn();
    const loadOptions = vi.fn().mockResolvedValue([
      ...Array.from({ length: 205 }, (_, index) => ({
        id: `wiki:${index}`,
        workspaceName: 'Wiki',
        tiddlerTitle: `Note ${index}`,
      })),
      {
        id: 'wiki:ReleaseNotes',
        workspaceId: 'wiki',
        workspaceName: 'Wiki',
        tiddlerTitle: 'ReleaseNotes',
      },
      {
        id: 'calendar:ReleaseNotes',
        workspaceName: 'Calendar',
        tiddlerTitle: 'ReleaseNotes',
      },
    ]);
    render(
      <AgentChatShell
        adapter={adapter()}
        header={{ title: 'Conversation' }}
        resolveErrorPresentation={resolveErrorPresentation}
        genericErrorPresentation={genericErrorPresentation}
        onWikiTiddlerSelect={onSelect}
        attachmentSelector={{
          labels: {
            addAttachment: 'Add attachment',
            addFile: 'Add file',
            searchPlaceholder: 'Search wiki',
            noOptions: 'Nothing found',
          },
          loadOptions,
        }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Add attachment' }));

    const search = await screen.findByPlaceholderText('Search wiki');
    expect(await screen.findByTestId('attachment-listbox')).toBeVisible();
    expect(screen.getByTestId('attachment-option-image-AddImage')).toHaveTextContent('Add file');
    fireEvent.focus(search);
    fireEvent.input(search, { target: { value: 'ReleaseNotes' } });
    expect(await screen.findAllByTestId('attachment-option-tiddler-ReleaseNotes')).toHaveLength(2);
    fireEvent.input(search, { target: { value: 'ReleaseNotes Calendar' } });
    fireEvent.click(await screen.findByTestId('attachment-option-tiddler-ReleaseNotes'));
    expect(onSelect).toHaveBeenCalledWith({ workspaceName: 'Calendar', tiddlerTitle: 'ReleaseNotes' });
  });

  it('keeps configuration remediation host-neutral and catches action failures', async () => {
    const onError = vi.fn();
    render(
      <AgentChatShell
        adapter={adapter({ error: new Error('missing key'), onError })}
        header={{ title: 'Conversation' }}
        resolveErrorPresentation={() => ({
          title: 'Provider setup required',
          message: 'Add an API key.',
          actionLabel: 'Open settings',
          actionId: 'provider-settings',
        })}
        genericErrorPresentation={genericErrorPresentation}
        onErrorAction={vi.fn().mockRejectedValue(new Error('settings unavailable'))}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open settings' }));
    await waitFor(() => {
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'settings unavailable' }), 'configure-error');
    });
  });

  it('preserves typed error metadata through display bounds and never renders raw provider diagnostics', async () => {
    const onErrorAction = vi.fn().mockResolvedValue(undefined);
    render(
      <AgentChatShell
        adapter={adapter({ messages: [typedErrorMessage()] })}
        header={{ title: 'Conversation' }}
        resolveErrorPresentation={value =>
          resolveAgentRunErrorPresentation(value, {
            localize: () => ({ title: 'Provider setup required', message: 'Add an API key.' }),
            settingActionLabel: () => 'Open settings',
          })}
        genericErrorPresentation={genericErrorPresentation}
        onErrorAction={onErrorAction}
      />,
    );

    expect(screen.getByText('Provider setup required')).toBeInTheDocument();
    expect(screen.getByText('diagnostic-1')).toBeInTheDocument();
    expect(screen.queryByText(/sk-secret|legacy raw error/u)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open settings' }));
    await waitFor(() => {
      expect(onErrorAction).toHaveBeenCalledWith(expect.objectContaining({
        settingTarget: { kind: 'provider', providerId: 'siliconflow', field: 'apiKey' },
      }));
    });
  });
});

it.each(['older-page', 'anchor-page'])('keeps Continue enabled on an empty composer at %s using session eligibility', async windowAnchorMessageId => {
  const continueConversation = vi.fn(async () => {});
  const value = adapter({ canContinue: true, continueConversation, hasMoreAfter: true, isAtLiveTail: false, windowAnchorMessageId });
  render(<AgentChatShell header={{ title: 'Conversation' }} adapter={value} resolveErrorPresentation={() => null} genericErrorPresentation={{ title: 'Error', message: 'Error' }} />);
  const button = screen.getByRole('button', { name: 'Continue generating' });
  expect(button).toBeEnabled();
  fireEvent.click(button);
  await waitFor(() => {
    expect(continueConversation).toHaveBeenCalledTimes(1);
  });
  expect(value.sendMessage).not.toHaveBeenCalled();
});
