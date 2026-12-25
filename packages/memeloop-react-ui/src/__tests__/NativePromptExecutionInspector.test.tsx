import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { PromptPreviewAuditDetailChunk, PromptPreviewPreparedExecution } from 'memeloop';
import React, { useRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { NativePromptExecutionInspector, type NativePromptExecutionInspectorHandle } from '../native/PromptExecutionInspector.js';
import { comparisonSnapshot } from './fixtures/promptComparison.js';

const native = vi.hoisted(() => ({ back: undefined as (() => boolean) | undefined, os: 'android', remove: vi.fn() }));
vi.mock('react-native', () => ({
  Platform: {
    get OS() {
      return native.os;
    },
  },
  BackHandler: {
    addEventListener: (_event: string, callback: () => boolean) => {
      native.back = callback;
      return {
        remove: () => {
          native.back = undefined;
          native.remove();
        },
      };
    },
  },
  View: ({ children, testID, style, onKeyDown }: {
    children?: React.ReactNode;
    testID?: string;
    style?: React.CSSProperties;
    onKeyDown?: React.KeyboardEventHandler;
  }) => <div data-testid={testID} style={style} onKeyDown={onKeyDown}>{children}</div>,
  Text: ({ children, accessibilityRole }: { children?: React.ReactNode; accessibilityRole?: string }) => <span role={accessibilityRole}>{children}</span>,
  Pressable: ({ children, accessibilityRole, accessibilityState, testID, disabled, onPress }: {
    children?: React.ReactNode;
    accessibilityRole?: string;
    accessibilityState?: { expanded?: boolean };
    testID?: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => <button role={accessibilityRole} aria-expanded={accessibilityState?.expanded} data-testid={testID} disabled={disabled} onClick={onPress}>{children}</button>,
}));
vi.mock('react-native-paper', () => ({ useTheme: () => ({ colors: {} }) }));

const audit: PromptPreviewPreparedExecution = {
  sessionId: 'session',
  revision: 'revision',
  route: { providerId: 'provider', logicalModelId: 'model', wireModelId: 'model', apiMode: 'responses' },
  contextStats: { messageCount: 2, compactionSummaryCount: 0 },
  initialPage: {
    sessionId: 'session',
    revision: 'revision',
    totalEntries: 2,
    hasMoreBefore: false,
    hasMoreAfter: false,
    sampled: false,
    items: [
      { entryId: 'system', entryIndex: 0, role: 'system', source: 'prompt', preview: 'Instruction text', canonicalBytes: 40, promptPath: [{ id: 'persona', caption: 'Persona' }] },
      { entryId: 'user', entryIndex: 1, role: 'user', source: 'preview-input', preview: 'Current text', canonicalBytes: 40 },
    ],
  },
};
const chunk: PromptPreviewAuditDetailChunk = {
  sessionId: 'session',
  revision: 'revision',
  target: { kind: 'request' },
  canonicalUtf8: new TextEncoder().encode('Late request detail'),
  complete: true,
};

describe('native prompt inspection navigation', () => {
  it('shows the emitting path and opens its named Persona source from Messages, separately from detail', () => {
    const fieldPaths = ['promptTrees', 'rules', 'persona', 'guide'];
    const first = { ...audit.initialPage.items[0], promptPath: [{ id: 'persona', caption: 'Persona' }, { id: 'guide', caption: 'Guide', fieldPaths }] };
    const controller = { getAuditPage: vi.fn(), getAuditDetail: vi.fn() };
    const select = vi.fn();
    render(
      <NativePromptExecutionInspector
        audit={{ ...audit, initialPage: { ...audit.initialPage, items: [first, audit.initialPage.items[1]] } }}
        controller={controller}
        onFieldSelect={select}
        view='flat'
      />,
    );
    expect(screen.getByText('Persona › Guide')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Edit source' }));
    expect(select).toHaveBeenCalledWith(fieldPaths);
    expect(controller.getAuditDetail).not.toHaveBeenCalled();
  });

  it('orders tools before messages even when comparing from the historical view', async () => {
    const tools = [{ name: 'read', inputSchema: {} }, { name: 'search', inputSchema: {} }];
    const previous = comparisonSnapshot('last', { tools, messages: [{ role: 'user', content: 'before' }] });
    const next = comparisonSnapshot('next', { tools: tools.slice(0, 1), messages: [{ role: 'user', content: 'after' }] });
    const loadOther = vi.fn(async () => next);
    render(<NativePromptExecutionInspector {...previous} comparison={{ current: 'last-request', loadOther }} />);
    expect(loadOther).not.toHaveBeenCalled();
    expect(previous.controller.getAuditDetail).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Compare last actual request with next preview' }));
    const summary = await screen.findByText(/First change: tool definition #2 \(removed\)/);
    expect(summary).toHaveTextContent('search');
    expect(summary).not.toHaveTextContent('Next preview:');
    expect(summary).toHaveTextContent(/Common prefix: 1 tool definition.*0 message/);
    expect(summary).toHaveTextContent('does not indicate a provider cache hit');
    expect(next.release).toHaveBeenCalledOnce();
    expect(previous.release).not.toHaveBeenCalled();
    expect(previous.controller.getAuditPage).not.toHaveBeenCalled();
    expect(next.controller.getAuditPage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('tab', { name: 'Messages' }));
    expect(summary).toBeVisible();
    expect(loadOther).toHaveBeenCalledOnce();
  });

  it('cancels a pending comparison and releases a late snapshot without reading it', async () => {
    const other = comparisonSnapshot('last', { messages: [] });
    let resolve!: (snapshot: typeof other) => void;
    const loadOther = vi.fn((_signal: AbortSignal) =>
      new Promise<typeof other>(done => {
        resolve = done;
      })
    );
    const controller = { getAuditPage: vi.fn(), getAuditDetail: vi.fn() };
    render(<NativePromptExecutionInspector audit={audit} controller={controller} locale='zh' comparison={{ current: 'next', loadOther }} />);
    fireEvent.click(screen.getByTestId('prompt-preview-compare'));
    fireEvent.click(screen.getByRole('button', { name: '取消比较' }));
    expect(loadOther.mock.calls[0][0].aborted).toBe(true);
    await act(async () => {
      resolve(other);
    });
    expect(other.release).toHaveBeenCalledOnce();
    expect(other.controller.getAuditDetail).not.toHaveBeenCalled();
    expect(controller.getAuditDetail).not.toHaveBeenCalled();
    expect(screen.queryByText(/正在比较|比较失败/)).not.toBeInTheDocument();
  });

  it('keeps read-only siblings visible when collapsing another inline source', () => {
    const first = {
      ...audit.initialPage.items[0],
      inlineSources: [
        { id: 'group', depth: 1, fieldPaths: [] },
        { id: 'nested', depth: 2, fieldPaths: ['prompts', 'group', 'nested'] },
        { id: 'sibling', depth: 1, fieldPaths: [] },
      ],
    };
    const select = vi.fn();
    render(
      <NativePromptExecutionInspector
        audit={{ ...audit, initialPage: { ...audit.initialPage, items: [first, audit.initialPage.items[1]] } }}
        controller={{ getAuditPage: vi.fn(), getAuditDetail: vi.fn() }}
        onFieldSelect={select}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit source' }));
    expect(select).toHaveBeenCalledWith(['prompts', 'group', 'nested']);
    fireEvent.click(screen.getByRole('button', { name: /group/ }));
    expect(screen.queryByText('nested')).not.toBeInTheDocument();
    expect(screen.getByText('sibling')).toBeVisible();
    expect(screen.getByText('Instruction text')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Edit source' })).not.toBeInTheDocument();
  });

  it('lets a host Modal consume Back for pending detail before closing, without a stale ref handler', async () => {
    const closeModal = vi.fn();
    let resolve!: (value: PromptPreviewAuditDetailChunk) => void;
    const controller = {
      getAuditPage: vi.fn(),
      getAuditDetail: vi.fn(() =>
        new Promise<PromptPreviewAuditDetailChunk>(done => {
          resolve = done;
        })
      ),
    };
    function HostModal() {
      const inspector = useRef<NativePromptExecutionInspectorHandle>(null);
      // RN Modal intercepts hardware Back and calls onRequestClose instead of BackHandler.
      return (
        <div>
          <button
            onClick={() => {
              if (!inspector.current?.handleBack()) closeModal();
            }}
          >
            Modal request close
          </button>
          <NativePromptExecutionInspector ref={inspector} audit={audit} controller={controller} />
        </div>
      );
    }
    render(<HostModal />);
    fireEvent.click(screen.getByTestId('prompt-preview-model-request-detail'));
    fireEvent.click(screen.getByRole('button', { name: 'Modal request close' }));
    expect(closeModal).not.toHaveBeenCalled();
    expect(screen.queryByTestId('prompt-preview-audit-detail')).not.toBeInTheDocument();
    await act(async () => {
      resolve(chunk);
    });
    expect(screen.queryByTestId('prompt-preview-audit-detail')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Modal request close' }));
    expect(closeModal).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByTestId('prompt-preview-model-request-detail'));
    fireEvent.click(screen.getByRole('button', { name: 'Modal request close' }));
    expect(closeModal).toHaveBeenCalledOnce();
    expect(controller.getAuditPage).not.toHaveBeenCalled();
  });

  it('shows visible count and preserves sampled gaps in both tree and flat views', () => {
    const sampled = {
      ...audit,
      initialPage: {
        ...audit.initialPage,
        sampled: true,
        totalEntries: 200,
        hasMoreBefore: true,
        previousCursor: 'previous',
        items: [audit.initialPage.items[0], { ...audit.initialPage.items[1], entryIndex: 199 }],
      },
    };
    render(<NativePromptExecutionInspector audit={sampled} controller={{ getAuditPage: vi.fn(), getAuditDetail: vi.fn() }} />);
    expect(screen.getByText('2 / 200')).toBeVisible();
    expect(screen.getByText('… 2–199 …')).toBeVisible();
    fireEvent.click(screen.getByRole('tab', { name: 'Messages' }));
    expect(screen.getByText('… 2–199 …')).toBeVisible();
    expect(screen.getByText('Current text')).toBeVisible();
  });

  it('handles Android back while loading without refetching or losing collapsed tree state', async () => {
    native.os = 'android';
    let resolve!: (value: PromptPreviewAuditDetailChunk) => void;
    const controller = {
      getAuditPage: vi.fn(),
      getAuditDetail: vi.fn(() =>
        new Promise<PromptPreviewAuditDetailChunk>(done => {
          resolve = done;
        })
      ),
    };
    render(<NativePromptExecutionInspector audit={audit} controller={controller} />);
    expect(screen.queryByRole('button', { name: /^(Previous|Next)$/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Persona/ }));
    expect(screen.queryByText('Instruction text')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('prompt-entry-1'));
    expect(screen.getByTestId('prompt-preview-detail-back')).toBeEnabled();
    act(() => {
      expect(native.back?.()).toBe(true);
    });
    expect(screen.queryByTestId('prompt-preview-audit-detail')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Persona/ })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('Current text')).toBeVisible();
    await act(async () => {
      resolve(chunk);
    });
    expect(screen.queryByTestId('prompt-preview-audit-detail')).not.toBeInTheDocument();
    expect(controller.getAuditPage).not.toHaveBeenCalled();
    expect(native.back).toBeUndefined();
  });

  it('supports Escape on native web and back after a detail failure', async () => {
    native.os = 'web';
    const controller = { getAuditPage: vi.fn(), getAuditDetail: vi.fn().mockRejectedValueOnce(new Error('expired')).mockResolvedValueOnce(chunk) };
    render(<NativePromptExecutionInspector audit={audit} controller={controller} />);
    fireEvent.click(screen.getByTestId('prompt-preview-model-request-detail'));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByTestId('prompt-preview-detail-back'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('prompt-preview-model-request-detail'));
    await screen.findByText('Late request detail');
    fireEvent.keyDown(screen.getByTestId('prompt-preview-detail-back'), { key: 'Escape' });
    expect(screen.queryByTestId('prompt-preview-audit-detail')).not.toBeInTheDocument();
    expect(screen.getByText('Instruction text')).toBeVisible();
    expect(controller.getAuditPage).not.toHaveBeenCalled();
  });
});
