import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { type ConversationMessageListProjection, createMissingApiKeyAgentRunError } from 'memeloop';
import React from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { AgentChatShell } from '../agent/AgentChatShell.js';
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
