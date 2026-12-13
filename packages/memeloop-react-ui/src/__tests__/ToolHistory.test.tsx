import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { expect, it, vi } from 'vitest';
import { ToolHistoryControls } from '../chat/thread/ToolHistoryControls.js';

it('reports page failures, permits retry and aborts a page when its tree is hidden', async () => {
  const signals: AbortSignal[] = [];
  const loadMoreBefore = vi.fn(async (signal?: AbortSignal) => {
    if (!signal) throw new Error('Missing cancellation');
    signals.push(signal);
    if (signals.length === 1) throw new Error('offline');
    await new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        reject(new DOMException('Hidden', 'AbortError'));
      }, { once: true });
    });
  });
  const view = render(<ToolHistoryControls history={{ conversationId: 'chat', hasMoreBefore: true, loadMoreBefore }} />);
  expect(loadMoreBefore).not.toHaveBeenCalled();
  fireEvent.wheel(screen.getByTestId('tool-history-controls'), { deltaY: -100 });
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load call history');
  fireEvent.wheel(screen.getByTestId('tool-history-controls'), { deltaY: -100 });
  fireEvent.wheel(screen.getByTestId('tool-history-controls'), { deltaY: -100 });
  await waitFor(() => {
    expect(loadMoreBefore).toHaveBeenCalledTimes(2);
  });
  expect(signals[1].aborted).toBe(false);
  view.unmount();
  expect(signals[1].aborted).toBe(true);
});
