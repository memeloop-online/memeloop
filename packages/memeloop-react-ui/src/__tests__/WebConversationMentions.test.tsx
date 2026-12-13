import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { beforeAll, expect, it, vi } from 'vitest';
import { AgentChatView } from '../agent/AgentChatView.js';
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
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: () => {} });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => {} });
});

it('Web composer delivers selected conversation IDs and restores failed drafts for an idempotent retry', async () => {
  let rejectFirst!: (error: Error) => void;
  const deliver = vi.fn().mockImplementationOnce(() => new Promise<void>((_, reject) => {
    rejectFirst = reject;
  })).mockResolvedValue(undefined);
  const createRequestId = vi.fn(() => 'request');
  const adapter: WebMemeLoopChatAdapter = {
    conversationId: 'source',
    messages: [],
    isRunning: false,
    isLoading: false,
    error: null,
    sendMessage: vi.fn().mockResolvedValue(undefined),
    cancel: vi.fn(),
    deleteTurn: vi.fn(),
    retryTurn: vi.fn(),
    conversationMentions: {
      search: vi.fn().mockResolvedValue([{ conversationId: 'a', title: 'Research' }, { conversationId: 'b', title: 'Research' }]),
      createRequestId,
      deliver,
    },
  };
  const view = render(<AgentChatView adapter={adapter} />);
  const input = screen.getByTestId('agent-message-input');
  fireEvent.change(input, { target: { value: 'Please review @Research' } });
  const options = await screen.findAllByRole('option');
  expect(options).toHaveLength(2);
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  view.rerender(<AgentChatView adapter={{ ...adapter, isRunning: true }} />);
  expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Research b');
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(input).toHaveValue('Please review ');
  fireEvent.click(screen.getByTestId('agent-send-button'));
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(deliver.mock.calls[0][0]).toMatchObject({ sourceConversationId: 'source', recipientConversationIds: ['b'] });
  expect(screen.getByTestId('agent-send-button')).toBeDisabled();
  await act(async () => {
    rejectFirst(new Error('offline'));
  });
  expect(input).toHaveValue('Please review ');
  expect(screen.getByTestId('agent-send-button')).toBeEnabled();
  fireEvent.click(screen.getByTestId('agent-send-button'));
  await waitFor(() => {
    expect(input).toHaveValue('');
  });
  expect(deliver).toHaveBeenCalledTimes(2);
  expect(createRequestId).toHaveBeenCalledTimes(1);
  expect(deliver.mock.calls[0]).toEqual(deliver.mock.calls[1]);
  expect(adapter.sendMessage).not.toHaveBeenCalled();
});
