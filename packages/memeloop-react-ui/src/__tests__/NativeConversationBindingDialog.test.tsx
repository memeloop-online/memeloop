import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { expect, it, vi } from 'vitest';
import type { ConversationBindingPort, ConversationBindingState } from '../chat/conversationBindings.js';
import { NativeConversationBindingDialog } from '../native/ConversationBindingDialog.js';

vi.mock('react-native', () => ({
  Modal: ({ visible, children }: { visible?: boolean; children?: React.ReactNode }) => visible ? <div role='dialog'>{children}</div> : null,
  View: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  ScrollView: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
  Pressable: ({ children, onPress }: { children?: React.ReactNode; onPress?: () => void }) => <button onClick={onPress}>{children}</button>,
}));
vi.mock('react-native-paper', async () => ({
  ...(await import('./nativePaperMock.js')).nativePaperControls,
  useTheme: () => ({ colors: { surface: '#fff', backdrop: '#333', onSurface: '#111', onSurfaceVariant: '#444', primary: '#06c', outline: '#ccc', error: '#c00' } }),
}));

it('uses the same capabilities on native, switches workspaces and shows localized labels', async () => {
  let state: ConversationBindingState = { isDeviceDefault: false, bindings: [] };
  const port: ConversationBindingPort = {
    isDeviceDefault: vi.fn(async () => state.isDeviceDefault),
    listBindings: vi.fn(async workspaceId => state.bindings.filter(binding => binding.workspaceId === workspaceId)),
    listWorkspaces: vi.fn(
      async () => [
        { workspaceId: 'first', workspaceName: 'First wiki' },
        ...Array.from({ length: 70 }, (_, index) => ({ workspaceId: 'extra-' + String(index), workspaceName: 'Extra wiki ' + String(index) })),
        { workspaceId: 'second', workspaceName: 'Second wiki' },
      ],
    ),
    searchTiddlers: vi.fn(async workspace => workspace === 'second' ? ['Project'] : ['Notes']),
    setDeviceDefault: vi.fn(async (_id, enabled) => {
      state = { ...state, isDeviceDefault: enabled };
    }),
    addBinding: vi.fn(async (_id, target) => {
      state = { ...state, bindings: [{ ...target, workspaceName: 'Second wiki', isDefault: false }] };
    }),
    setTiddlerDefault: vi.fn(async () => {
      state = { ...state, bindings: state.bindings.map(binding => ({ ...binding, isDefault: true })) };
    }),
    removeBinding: vi.fn(async () => {
      state = { ...state, bindings: [] };
    }),
  };
  const close = vi.fn();
  const view = render(<NativeConversationBindingDialog open conversationId='chat' port={port} onClose={close} locale='en-US' />);
  expect(screen.getByText('Add conversation shortcuts')).toBeVisible();
  fireEvent.click(await screen.findByRole('button', { name: 'Workspace: First wiki' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Search workspaces' }), { target: { value: 'missing wiki' } });
  expect(screen.getByText('No workspaces found')).toBeVisible();
  fireEvent.change(screen.getByRole('textbox', { name: 'Search workspaces' }), { target: { value: 'SECOND' } });
  expect(screen.queryByRole('button', { name: 'Extra wiki 69' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Second wiki' }));
  expect(await screen.findByText('Project')).toBeVisible();
  fireEvent.change(screen.getByRole('textbox', { name: 'Search notes' }), { target: { value: 'Project' } });
  await waitFor(() => {
    expect(port.searchTiddlers).toHaveBeenLastCalledWith('second', 'Project', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });
  fireEvent.click(await screen.findByRole('button', { name: 'Add' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Use as note default' }));
  expect(await screen.findByText('Default conversation for this note')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Unlink' }));
  expect(await screen.findByText('No linked notes yet')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Use as device default' }));
  expect(await screen.findByRole('button', { name: 'Clear device default' })).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: 'Clear device default' }));
  await waitFor(() => {
    expect(port.setDeviceDefault).toHaveBeenLastCalledWith('chat', false);
  });
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Done' }));
  expect(close).toHaveBeenCalledOnce();
  view.rerender(<NativeConversationBindingDialog open={false} conversationId='chat' port={port} onClose={close} locale='en-US' />);
  expect(screen.queryByRole('dialog')).toBeNull();
});
