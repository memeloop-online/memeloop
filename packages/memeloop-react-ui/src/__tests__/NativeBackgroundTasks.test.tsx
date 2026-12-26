import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { BackgroundTaskView } from 'memeloop';
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { NativeBackgroundTaskDialog } from '../native/BackgroundTasks.js';

const app = vi.hoisted(() => ({ change: (_value: string) => {}, remove: vi.fn() }));
const nativeButton = vi.hoisted(() =>
({ accessibilityLabel, onPress, disabled, children }: {
  accessibilityLabel?: string;
  onPress: () => void;
  disabled?: boolean;
  children?: React.ReactNode;
}) => <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>{children}</button>);
vi.mock('react-native', () => {
  const Container = ({ children }: { children: React.ReactNode }) => <div>{children}</div>;
  return {
    Modal: Container,
    ScrollView: Container,
    Text: Container,
    View: Container,
    Pressable: nativeButton,
    AppState: {
      currentState: 'active',
      addEventListener: (_event: string, listener: typeof app.change) => {
        app.change = listener;
        return app;
      },
    },
  };
});
vi.mock('react-native-paper', () => ({
  useTheme: () => ({ colors: {} }),
  Button: nativeButton,
  IconButton: nativeButton,
  TextInput: ({ accessibilityLabel, value, onChangeText }: { accessibilityLabel: string; value: string; onChangeText: (text: string) => void }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      onChange={event => {
        onChangeText(event.target.value);
      }}
    />
  ),
}));

const task: BackgroundTaskView = {
  taskId: 'private-task',
  ownerNodeId: 'private-owner',
  conversationId: 'private-chat',
  state: 'active',
  kind: 'terminal',
  label: 'Build desktop',
  updatedAt: 42,
  revision: 4,
};
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('shows localized titles for redacted native tasks and passes the displayed title to the child', async () => {
  const client = {
    listBackgroundTasks: vi.fn().mockResolvedValue({
      items: [
        { ...task, kind: 'join', label: 'join' },
        { ...task, taskId: 'private-agent', kind: 'agent', label: 'agent', childConversationId: 'private-child' },
      ],
    }),
    cancelBackgroundTask: vi.fn(),
  };
  const onOpenChild = vi.fn().mockResolvedValue(undefined);
  render(<NativeBackgroundTaskDialog client={client} conversationId={task.conversationId} locale='zh_TW' onOpenChild={onOpenChild} onClose={vi.fn()} />);
  await screen.findByText('彙整約定');
  click(/彙整約定/);
  expect(screen.getByText('彙整約定')).toBeVisible();
  click('返回');
  const search = screen.getByLabelText('搜尋目前頁面');
  fireEvent.change(search, { target: { value: 'agent' } });
  expect(screen.getByText('此頁沒有符合的工作。')).toBeVisible();
  fireEvent.change(search, { target: { value: '子代理' } });
  click(/子代理/);
  expect(screen.getByText('子代理')).toBeVisible();
  expect(document.body).not.toHaveTextContent('private-');
  click('開啟子對話');
  expect(onOpenChild).toHaveBeenCalledWith('private-child', '子代理');
});

it('refreshes an active native dialog only in the foreground and stops on unmount', async () => {
  vi.useFakeTimers();
  const client = {
    listBackgroundTasks: vi.fn().mockResolvedValue({ items: [task] }),
    cancelBackgroundTask: vi.fn(),
  };
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  const result = render(<NativeBackgroundTaskDialog client={client} conversationId={task.conversationId} onClose={vi.fn()} />);
  await advance(0);
  await advance(4000);
  expect(client.listBackgroundTasks).toHaveBeenCalledTimes(2);
  act(() => {
    app.change('background');
  });
  await advance(12000);
  expect(client.listBackgroundTasks).toHaveBeenCalledTimes(2);
  act(() => {
    app.change('active');
  });
  await advance(0);
  expect(client.listBackgroundTasks).toHaveBeenCalledTimes(3);
  result.unmount();
  await advance(12000);
  expect(client.listBackgroundTasks).toHaveBeenCalledTimes(3);
});

it('shows a read-only cached preview offline, then reloads on foreground and cancels only the fresh revision', async () => {
  const client = {
    readCachedTasks: vi.fn().mockResolvedValue({ items: [task], syncedAt: 123 }),
    listBackgroundTasks: vi.fn().mockRejectedValueOnce(new Error('private-owner offline')).mockResolvedValue({
      items: [{ ...task, state: 'needsRepair', issue: 'Check permissions', revision: 5 }],
    }),
    cancelBackgroundTask: vi.fn().mockResolvedValue({ ...task, state: 'cancelled', revision: 6 }),
  };
  const close = vi.fn();
  const result = render(<NativeBackgroundTaskDialog client={client} conversationId={task.conversationId} onClose={close} source='Desk' />);
  await screen.findByText(/Current status unknown/);
  expect(await screen.findByText(/Last synced/)).toBeVisible();
  click(/Build desktop/);
  expect(screen.queryByText('Cancel task')).toBeNull();
  expect(document.body).not.toHaveTextContent('private-');
  act(() => {
    app.change('background');
  });
  await act(async () => {
    app.change('active');
  });
  expect(screen.getByText('Check permissions')).toBeVisible();
  click('Cancel task');
  click('Keep task');
  expect(client.cancelBackgroundTask).not.toHaveBeenCalled();
  click('Cancel task');
  click('Confirm cancellation');
  await screen.findByText(/Cancelled/);
  expect(client.cancelBackgroundTask).toHaveBeenCalledWith(task.conversationId, task.taskId, 5);
  click('Back');
  expect(close).not.toHaveBeenCalled();
  click('Back');
  expect(close).toHaveBeenCalledTimes(1);
  result.unmount();
  expect(app.remove).toHaveBeenCalled();
});
