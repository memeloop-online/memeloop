import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ConversationBindingDialog } from '../chat/ConversationBindingDialog.js';
import { type ConversationBindingPort, type ConversationBindingState, getConversationBindingLabels } from '../chat/conversationBindings.js';
import { useConversationBindings } from '../chat/useConversationBindings.js';

function createPort() {
  let state: ConversationBindingState = { isDeviceDefault: false, bindings: [] };
  const port: ConversationBindingPort = {
    isDeviceDefault: vi.fn(async () => state.isDeviceDefault),
    listBindings: vi.fn(async workspaceId => state.bindings.filter(binding => binding.workspaceId === workspaceId)),
    listWorkspaces: vi.fn(async () => [{ workspaceId: 'w1', workspaceName: 'Notes' }, { workspaceId: 'w2', workspaceName: 'Projects' }]),
    searchTiddlers: vi.fn(async () => ['First note']),
    setDeviceDefault: vi.fn(async (_id, enabled) => {
      state = { ...state, isDeviceDefault: enabled };
    }),
    addBinding: vi.fn(async (_id, target) => {
      state = { ...state, bindings: [...state.bindings, { ...target, workspaceName: 'Notes', isDefault: false }] };
    }),
    setTiddlerDefault: vi.fn(async (_id, target) => {
      state = { ...state, bindings: state.bindings.map(binding => ({ ...binding, isDefault: binding.tiddlerTitle === target.tiddlerTitle })) };
    }),
    removeBinding: vi.fn(async (_id, target) => {
      state = { ...state, bindings: state.bindings.filter(binding => binding.tiddlerTitle !== target.tiddlerTitle) };
    }),
  };
  return port;
}

describe('shared conversation binding dialog', () => {
  it('supports adding, setting defaults, removing and closing using only host capabilities', async () => {
    const port = createPort();
    const close = vi.fn();
    render(<ConversationBindingDialog open conversationId='chat' port={port} onClose={close} />);
    expect(screen.getByRole('dialog')).toHaveAccessibleName('为对话绑定入口');
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription('绑定到特定笔记或增加快捷入口，方便找到这个对话');
    await waitFor(() => expect(screen.getByRole('button', { name: '设为当前设备默认' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '设为当前设备默认' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '取消当前设备默认' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '取消当前设备默认' }));
    await waitFor(() => {
      expect(port.setDeviceDefault).toHaveBeenLastCalledWith('chat', false);
    });
    fireEvent.click(await screen.findByRole('button', { name: '添加 First note' }));
    const makeDefault = await screen.findByRole('button', { name: '设为条目默认' });
    fireEvent.click(makeDefault);
    expect(await screen.findByText('条目默认对话')).toBeVisible();
    expect(port.setTiddlerDefault).toHaveBeenCalledWith('chat', expect.objectContaining({ workspaceId: 'w1', tiddlerTitle: 'First note' }));
    fireEvent.click(screen.getByRole('button', { name: '解除 First note' }));
    expect(await screen.findByText('还没有绑定笔记')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    expect(close).toHaveBeenCalledOnce();
  });

  it('keeps the current bindings when a write fails and allows retry', async () => {
    const port = createPort();
    vi.mocked(port.setDeviceDefault).mockRejectedValueOnce(new Error('offline'));
    const { result } = renderHook(() => useConversationBindings({ open: true, conversationId: 'chat', port }));
    await waitFor(() => {
      expect(result.current.isDeviceDefault).toBeDefined();
    });
    await act(async () => result.current.setDeviceDefault());
    expect(result.current.defaultError).toBe(true);
    expect(result.current.isDeviceDefault).toBe(false);
    await act(async () => result.current.setDeviceDefault());
    expect(result.current.defaultError).toBe(false);
    expect(result.current.isDeviceDefault).toBe(true);
  });

  it('aborts obsolete searches and ignores their late results after switching workspace', async () => {
    const port = createPort();
    let finish: (titles: string[]) => void = () => {};
    let signal: AbortSignal | undefined;
    vi.mocked(port.searchTiddlers).mockImplementation(async (workspace, _query, options) => {
      if (workspace === 'w2') return ['Project note'];
      signal = options?.signal;
      return new Promise<string[]>(resolve => {
        finish = resolve;
      });
    });
    const { result } = renderHook(() => useConversationBindings({ open: true, conversationId: 'chat', port }));
    await waitFor(() => {
      expect(port.searchTiddlers).toHaveBeenCalled();
    });
    act(() => {
      result.current.selectWorkspace('w2');
    });
    expect(signal?.aborted).toBe(true);
    await waitFor(() => {
      expect(result.current.results).toEqual(['Project note']);
    });
    await act(async () => {
      finish(['Old note']);
    });
    expect(result.current.results).toEqual(['Project note']);
  });

  it('does not refresh a new conversation after an old pending mutation completes', async () => {
    const port = createPort();
    let finish: () => void = () => {};
    vi.mocked(port.setDeviceDefault).mockImplementation(() =>
      new Promise<void>(resolve => {
        finish = resolve;
      })
    );
    const { result, rerender } = renderHook(({ id }) => useConversationBindings({ open: true, conversationId: id, port }), { initialProps: { id: 'old' } });
    await waitFor(() => {
      expect(result.current.isDeviceDefault).toBeDefined();
    });
    let pending: Promise<void> = Promise.resolve();
    act(() => {
      pending = result.current.setDeviceDefault();
    });
    rerender({ id: 'new' });
    await waitFor(() => {
      expect(result.current.isDeviceDefault).toBeDefined();
    });
    const count = vi.mocked(port.isDeviceDefault).mock.calls.length;
    await act(async () => {
      finish();
      await pending;
    });
    expect(port.isDeviceDefault).toHaveBeenCalledTimes(count);
    expect(result.current.defaultBusy).toBe(false);
  });
});

it('filters a long workspace list with the Web autocomplete before searching notes', async () => {
  const port = createPort();
  vi.mocked(port.listWorkspaces).mockResolvedValue(Array.from({ length: 70 }, (_, index) => ({ workspaceId: 'w' + String(index), workspaceName: 'Workspace ' + String(index) })));
  render(<ConversationBindingDialog open conversationId='chat' port={port} onClose={() => {}} locale='en' />);
  const workspace = await screen.findByRole('combobox', { name: 'Workspace' });
  await waitFor(() => expect(workspace).toBeEnabled());
  act(() => {
    workspace.focus();
  });
  fireEvent.change(workspace, { target: { value: 'Workspace 69' } });
  expect(await screen.findByRole('option', { name: 'Workspace 69' })).toBeVisible();
  expect(screen.getAllByRole('option')).toHaveLength(1);
  fireEvent.click(screen.getByRole('option', { name: 'Workspace 69' }));
  await waitFor(() => {
    expect(port.searchTiddlers).toHaveBeenLastCalledWith('w69', '', expect.any(Object));
  });
});

it.each([
  ['zh-CN', '为对话绑定入口'],
  ['zh-Hant', '為對話綁定入口'],
  ['zh_TW', '為對話綁定入口'],
  ['en-US', 'Add conversation shortcuts'],
  ['fr-FR', 'Ajouter des raccourcis vers la conversation'],
  ['ja-JP', '会話へのショートカットを追加'],
  ['ru-RU', 'Добавить ярлыки беседы'],
])('provides complete localized dialog labels for %s', (locale, title) => {
  const labels = getConversationBindingLabels(locale);
  expect(labels.title).toBe(title);
  expect(Object.keys(labels).sort()).toEqual(Object.keys(getConversationBindingLabels('zh')).sort());
  expect(Object.values(labels).every(value => typeof value === 'string' && value.trim().length > 0)).toBe(true);
});

it('keeps device-default controls usable while a selected wiki is sleeping or fails', async () => {
  const port = createPort();
  let rejectBindings: (error: Error) => void = () => {};
  vi.mocked(port.listBindings).mockImplementation(() =>
    new Promise((_resolve, reject) => {
      rejectBindings = reject;
    })
  );
  render(<ConversationBindingDialog open conversationId='chat' port={port} onClose={() => {}} />);
  const makeDefault = screen.getByRole('button', { name: '设为当前设备默认' });
  await waitFor(() => expect(makeDefault).toBeEnabled());
  expect(port.listBindings).toHaveBeenCalledWith('w1', 'chat', expect.any(Object));
  expect(port.listBindings).not.toHaveBeenCalledWith('w2', expect.anything(), expect.anything());
  fireEvent.click(makeDefault);
  await waitFor(() => expect(screen.getByRole('button', { name: '取消当前设备默认' })).toBeEnabled());
  await act(async () => {
    rejectBindings(new Error('wiki asleep'));
  });
  expect(screen.getByRole('alert')).toHaveTextContent('操作未完成，请重试');
  expect(screen.getByRole('button', { name: '取消当前设备默认' })).toBeEnabled();
  expect(screen.getByRole('combobox', { name: '工作区' })).toBeEnabled();
});

it('loads device defaults without waiting for workspace discovery', async () => {
  const port = createPort();
  vi.mocked(port.listWorkspaces).mockImplementation(() => new Promise(() => {}));
  const { result } = renderHook(() => useConversationBindings({ open: true, conversationId: 'chat', port }));
  await waitFor(() => {
    expect(result.current.isDeviceDefault).toBe(false);
  });
  await act(async () => result.current.setDeviceDefault());
  expect(result.current.isDeviceDefault).toBe(true);
  expect(result.current.workspacesLoading).toBe(true);
  expect(port.listBindings).not.toHaveBeenCalled();
});

it('refreshes only the changed area and ignores stale bindings from a previous workspace', async () => {
  const port = createPort();
  const { result } = renderHook(() => useConversationBindings({ open: true, conversationId: 'chat', port }));
  await waitFor(() => {
    expect(result.current.bindingsLoading).toBe(false);
  });
  await waitFor(() => {
    expect(port.listBindings).toHaveBeenCalledOnce();
  });
  await act(async () => result.current.setDeviceDefault());
  expect(port.listBindings).toHaveBeenCalledOnce();
  expect(port.listWorkspaces).toHaveBeenCalledOnce();
  const defaultReads = vi.mocked(port.isDeviceDefault).mock.calls.length;
  await act(async () => result.current.addBinding('First note'));
  expect(result.current.bindings).toHaveLength(1);
  expect(port.isDeviceDefault).toHaveBeenCalledTimes(defaultReads);
  expect(port.listWorkspaces).toHaveBeenCalledOnce();
  let finish: (bindings: ConversationBindingState['bindings']) => void = () => {};
  vi.mocked(port.listBindings).mockImplementation(async workspace => {
    if (workspace === 'w2') {
      return new Promise(resolve => {
        finish = resolve;
      });
    }
    return [];
  });
  act(() => {
    result.current.selectWorkspace('w2');
  });
  act(() => {
    result.current.selectWorkspace('w1');
  });
  await waitFor(() => {
    expect(result.current.bindingsLoading).toBe(false);
  });
  await act(async () => {
    finish([{ workspaceId: 'w2', workspaceName: 'Projects', tiddlerTitle: 'Stale', isDefault: false }]);
  });
  expect(result.current.bindings).toEqual([]);
});
