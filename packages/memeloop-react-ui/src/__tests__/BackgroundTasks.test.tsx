import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { BackgroundTaskView } from 'memeloop';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBackgroundTaskLabels } from '../agent/backgroundTaskLabels.js';
import { BackgroundTasks } from '../agent/BackgroundTasks.js';
import { presentBackgroundTask } from '../agent/backgroundTaskView.js';

const task: BackgroundTaskView = {
  taskId: 'secret-task',
  ownerNodeId: 'secret-owner',
  conversationId: 'secret-chat',
  childConversationId: 'secret-child',
  state: 'active',
  revision: 6,
  kind: 'agent',
  label: 'Review patches',
  updatedAt: 12,
};
const client = () => ({
  listBackgroundTasks: vi.fn().mockResolvedValue({ items: [task] }),
  cancelBackgroundTask: vi.fn(),
});
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

afterEach(cleanup);

describe('background task viewer', () => {
  it('opens details by label and distinguishes stopping from a confirmed cancellation', async () => {
    const service = client();
    const onOpenChild = vi.fn().mockResolvedValue(undefined);
    service.cancelBackgroundTask.mockResolvedValue({ ...task, revision: 7, state: 'stopping' });
    render(<BackgroundTasks client={service} conversationId={task.conversationId} locale='zh_CN' source='Office' onOpenChild={onOpenChild} />);
    await screen.findByText('后台任务 · 1');
    click('后台任务 · 1');
    await waitFor(() => {
      expect(screen.queryByRole('status')).toBeNull();
    });
    click(/Review patches/);
    expect(screen.getByText('执行设备: Office')).toBeVisible();
    expect(document.body).not.toHaveTextContent('secret-');
    click('取消任务');
    expect(service.cancelBackgroundTask).not.toHaveBeenCalled();
    click('确认取消');
    expect(await screen.findByText(/停止待确认/)).toBeVisible();
    expect(service.cancelBackgroundTask).toHaveBeenCalledWith('secret-chat', 'secret-task', 6);
    expect(screen.queryByText('取消任务')).toBeNull();
    expect(screen.queryByText(/已取消/)).toBeNull();
    service.listBackgroundTasks.mockResolvedValue({ items: [{ ...task, revision: 8, state: 'cancelled' }] });
    click('刷新');
    expect(await screen.findByText(/已取消/)).toBeVisible();
    click('打开子会话');
    expect(onOpenChild).toHaveBeenCalledWith('secret-child', 'Review patches');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('fetches a bounded page on demand and keeps the cursor accessible when this page has no matches', async () => {
    const service = client();
    const first = { items: [task], nextCursor: 'opaque' };
    const second = { items: [{ ...task, kind: 'terminal', label: 'Compile', state: 'finished', exitCode: 1, ok: false, delivery: 'pending' }] };
    service.listBackgroundTasks.mockImplementation(async (_id, options) => options.cursor ? second : first);
    render(<BackgroundTasks client={service} conversationId={task.conversationId} />);
    await screen.findByText('Background tasks · 1+');
    click('Background tasks · 1+');
    await screen.findByText('Review patches');
    fireEvent.change(screen.getByLabelText('Search this page'), { target: { value: 'compile' } });
    expect(screen.getByText('No matches on this page.')).toBeVisible();
    expect(service.listBackgroundTasks.mock.calls.every(([, options]) => options.limit === 20 && !options.cursor)).toBe(true);
    click('Next page');
    expect(await screen.findByText('Compile')).toBeVisible();
    expect(service.listBackgroundTasks).toHaveBeenLastCalledWith(task.conversationId, { cursor: 'opaque', limit: 20 });
    click('Running');
    expect(screen.getByText('No matches on this page.')).toBeVisible();
    click('Ended');
    click(/Compile/);
    expect(screen.getByText(/Finished · Failed/)).toBeVisible();
    expect(screen.getByText('Exit code: 1')).toBeVisible();
    expect(screen.getByText('Follow-up pending')).toBeVisible();
    expect(screen.queryByText('Cancel task')).toBeNull();
    click('Withdraw follow-up');
    expect(screen.getByText(/work has already ended/)).toBeVisible();
    click('Keep task');
    click('Back');
    click('Previous page');
    await waitFor(() => {
      expect(service.listBackgroundTasks).toHaveBeenLastCalledWith(task.conversationId, { limit: 20 });
    });
    expect(screen.queryByText('Previous page')).toBeNull();
  });

  it('does not cancel members or silently retry a failed follow-up cancellation on new data', async () => {
    const service = client();
    const join = { ...task, kind: 'join', label: 'Group review', childConversationId: undefined };
    service.listBackgroundTasks.mockResolvedValue({ items: [join] });
    service.cancelBackgroundTask.mockRejectedValue(new Error('version conflict secret-task'));
    render(<BackgroundTasks client={service} conversationId={task.conversationId} />);
    await screen.findByText('Background tasks · 1');
    click('Background tasks · 1');
    await screen.findByText('Group review');
    click(/Group review/);
    click('Cancel follow-up');
    expect(screen.getByText(/Its tasks will continue/)).toBeVisible();
    click('Confirm cancellation');
    expect(await screen.findByText(/Cancellation not confirmed/)).toBeVisible();
    expect(screen.queryByText('Cancel follow-up')).toBeNull();
    expect(document.body).not.toHaveTextContent('secret-');
    service.listBackgroundTasks.mockResolvedValue({ items: [{ ...join, revision: 11 }] });
    click('Refresh');
    await screen.findByText('Cancel follow-up');
    expect(service.cancelBackgroundTask).toHaveBeenCalledTimes(1);
    click('Cancel follow-up');
    click('Confirm cancellation');
    await screen.findByText(/Cancellation not confirmed/);
    expect(service.cancelBackgroundTask).toHaveBeenLastCalledWith(task.conversationId, task.taskId, 11);
  });

  it('shows unknown, not empty, when no remote snapshot is available', async () => {
    const service = client();
    service.listBackgroundTasks.mockRejectedValue(new Error('offline secret-owner'));
    render(<BackgroundTasks client={service} conversationId={task.conversationId} />);
    click('Background tasks');
    const dialog = within(screen.getByRole('dialog'));
    expect(await dialog.findByText(/Current status unknown/)).toBeVisible();
    expect(dialog.queryByText(/No background tasks/)).toBeNull();
    expect(document.body).not.toHaveTextContent('secret-');
  });

  it('ignores late responses after switching conversations', async () => {
    const service = client();
    let resolveFirst!: (page: { items: BackgroundTaskView[] }) => void;
    service.listBackgroundTasks.mockImplementationOnce(() =>
      new Promise(resolve => {
        resolveFirst = resolve;
      })
    );
    const result = render(<BackgroundTasks client={service} conversationId='old-chat' />);
    result.rerender(<BackgroundTasks client={service} conversationId={task.conversationId} />);
    await screen.findByText('Background tasks · 1');
    await act(async () => {
      resolveFirst({ items: [] });
    });
    expect(screen.getByText('Background tasks · 1')).toBeVisible();
  });

  it('does not display identifiers, infer results or conflate execution with delivery', () => {
    const labels = getBackgroundTaskLabels('zh-Hant');
    const item = presentBackgroundTask({
      ...task,
      label: task.taskId,
      state: 'finished',
      delivery: 'accepted',
      issue: 'Check secret-owner',
      exitCode: 0,
    }, labels);
    expect(item.title).toBe('子代理');
    expect(item.status).toBe('已結束');
    expect(item.details).toContain('已觸發恢復對話');
    expect(item.details).toContain('結束代碼: 0');
    expect(item.details.join(' ')).not.toContain('secret-owner');
    expect(presentBackgroundTask({ ...task, state: 'needsRepair' }, getBackgroundTaskLabels('ja')).status).toBe('要調整');
  });
});
