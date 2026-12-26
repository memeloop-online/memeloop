import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { PortableLlmMessage, PromptPreviewAuditDetailChunk, PromptPreviewAuditEntrySummary, PromptPreviewPreparedExecution } from 'memeloop';
import { MAX_PROMPT_PREVIEW_AUDIT_DETAIL_CHUNK_BYTES, PromptPreviewAuditSessionStore } from 'memeloop';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { buildPromptInspectionTree, defaultPromptExecutionInspectorLabels, promptEntryLabel, type PromptInspectionNode } from '../agent/promptInspection.js';
import { PromptExecutionInspector } from '../agent/prompts/PromptExecutionInspector.js';
import { comparisonSnapshot } from './fixtures/promptComparison.js';

const roles = ['system', 'user', 'assistant', 'tool', 'assistant', 'user'] as const;
const entries: PromptPreviewAuditEntrySummary[] = roles.map((role, index) => ({
  entryId: `entry-${index}`,
  entryIndex: index,
  role,
  source: index === 0 ? 'prompt' : index === 5 ? 'preview-input' : 'conversation-message',
  preview: `Content ${index}`,
  canonicalBytes: 100,
  ...(index === 0 ? { promptPath: [{ id: 'persona', caption: 'Persona', fieldPaths: ['prompts.0'] }, { id: 'instruction', caption: 'Instruction' }] } : {}),
}));
const audit: PromptPreviewPreparedExecution = {
  sessionId: 'session',
  revision: 'revision',
  route: { providerId: 'provider', logicalModelId: 'model', wireModelId: 'model', apiMode: 'responses' },
  contextStats: { messageCount: 6, compactionSummaryCount: 0 },
  initialPage: { sessionId: 'session', revision: 'revision', items: entries, totalEntries: 6, hasMoreBefore: false, hasMoreAfter: false, sampled: false },
};
const chunk = (): PromptPreviewAuditDetailChunk => ({
  sessionId: 'session',
  revision: 'revision',
  target: { kind: 'request' },
  canonicalUtf8: new TextEncoder().encode('exact request'),
  complete: true,
});

describe('single-request prompt inspection', () => {
  it('does not merge adjacent main and named Persona sources with the same node ID', () => {
    const paths = [['prompts', 'guide'], ['promptTrees', 'rules', 'guide'], ['prompts', 'guide']];
    const rows = paths.map((fieldPaths, index) => ({
      ...entries[index],
      source: 'prompt' as const,
      promptPath: [{ id: 'guide', caption: 'Guide', fieldPaths }],
    }));
    const sources = buildPromptInspectionTree(rows)[0].children;
    expect(sources.map(node => node.fieldPaths)).toEqual(paths);
    expect(new Set(sources.map(node => node.key)).size).toBe(3);
  });

  it('shows inline siblings under the emitting node and keeps just one ordered copy of each message', () => {
    const first: PromptPreviewAuditEntrySummary = {
      ...entries[0],
      promptPath: [{ id: 'root', fieldPaths: [] }],
      inlineSources: [
        { id: 'one', depth: 1, caption: 'First source', fieldPaths: ['toolPolicy', 'options', 'one'] },
        { id: 'nested', depth: 2, caption: 'Nested source' },
        { id: 'two', depth: 1, caption: 'Second source', fieldPaths: [] },
      ],
      omittedInlineSources: 3,
    };
    const items = [first, ...entries.slice(1)];
    const children = buildPromptInspectionTree(items)[0].children[0].children;
    expect(children.map(node => node.caption ?? node.entry?.entryId)).toEqual(['entry-0', 'First source', 'Second source', '… +3']);
    expect(children[1].children.map(node => node.caption)).toEqual(['Nested source']);
    const select = vi.fn();
    render(
      <PromptExecutionInspector
        audit={{ ...audit, initialPage: { ...audit.initialPage, items } }}
        controller={{ getAuditPage: vi.fn(), getAuditDetail: vi.fn() }}
        onFieldSelect={select}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit source' }));
    expect(select).toHaveBeenCalledWith(['toolPolicy', 'options', 'one']);
    expect(screen.getByText('… +3')).toBeVisible();
    const order = () => screen.getAllByTestId('prompt-preview-entry').map(button => button.textContent);
    const snapshot = () => Array.from(document.querySelectorAll('[data-prompt-entry-id]'), node => [node.getAttribute('data-prompt-entry-id'), node.textContent]);
    const tree = snapshot();
    expect(tree.map(([id]) => id)).toEqual(items.map(item => item.entryId));
    expect(order()).toEqual(entries.map(entry => entry.preview));
    fireEvent.click(screen.getByRole('tab', { name: 'Messages' }));
    expect(order()).toEqual(entries.map(entry => entry.preview));
    expect(snapshot()).toEqual(tree);
    const sources = screen.getByRole('button', { name: 'Prompt sources · 2', expanded: false });
    expect(screen.queryByText('First source')).not.toBeInTheDocument();
    fireEvent.click(sources);
    expect(sources).toHaveAttribute('aria-expanded', 'true');
    expect(snapshot()).toEqual(tree);
    expect(screen.queryByText('Second source')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit source: First source' }));
    expect(select).toHaveBeenLastCalledWith(['toolPolicy', 'options', 'one']);
    expect(select).toHaveBeenCalledTimes(2);
    fireEvent.click(sources);
    expect(screen.queryByText('First source')).not.toBeInTheDocument();
  });

  it('identifies a quoted guide by source instead of attributing it to the viewer', () => {
    const reference = { ...entries[0], role: 'user' as const, promptPath: [{ id: 'guide', caption: 'Wiki' }] };
    expect(promptEntryLabel(reference, defaultPromptExecutionInspectorLabels)).toBe('Instructions · Wiki');
    expect(promptEntryLabel(entries[1], defaultPromptExecutionInspectorLabels)).toBe('user · Conversation');
  });

  it('keeps both views and request details bounded for a tool-heavy context', async () => {
    const store = new PromptPreviewAuditSessionStore({ createSessionId: () => 'sampled', createRevision: () => 'revision' });
    const toolOutput = ' search'.repeat(500);
    const messages: PortableLlmMessage[] = [
      { role: 'system', content: 'System prompt' },
      ...Array.from({ length: 2_000 }, (_, index) => ({
        role: 'tool' as const,
        content: [{ type: 'tool-result' as const, toolCallId: `call-${index}`, toolName: `search-${index}`, output: { type: 'text' as const, value: toolOutput } }],
      })),
    ];
    const prepared = store.createSession({
      request: {
        providerId: 'provider',
        logicalModelId: 'model',
        wireModelId: 'model',
        apiMode: 'responses',
        messages,
      },
    });
    const controller = { getAuditPage: vi.fn(async request => store.getPage(request)), getAuditDetail: vi.fn(async request => store.getDetail(request)) };
    render(<PromptExecutionInspector audit={prepared} controller={controller} />);
    expect(screen.getByText('50 / 2001')).toBeVisible();
    expect(screen.getByTestId('prompt-preview-gap')).toHaveTextContent('… 2–1952 …');
    const initial = screen.getAllByTestId('prompt-preview-entry').map(item => item.textContent);
    expect(initial).toHaveLength(50);
    fireEvent.click(screen.getByRole('tab', { name: 'Messages' }));
    expect(screen.getAllByTestId('prompt-preview-entry').map(item => item.textContent)).toEqual(initial);
    expect(screen.getByTestId('prompt-preview-gap')).toBeVisible();
    expect(controller.getAuditDetail).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    await screen.findByText('search-1950: text');
    expect(controller.getAuditPage).toHaveBeenCalledOnce();
    expect(screen.getAllByTestId('prompt-preview-entry')).toHaveLength(50);
    fireEvent.click(screen.getByRole('button', { name: 'Model request' }));
    const next = await screen.findByTestId('prompt-preview-audit-detail-next');
    fireEvent.click(next);
    await waitFor(() => expect(next).toBeEnabled());
    expect(controller.getAuditDetail).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('prompt-preview-audit-detail').querySelector('pre')?.textContent?.length).toBeLessThanOrEqual(256 * 1024);
  });

  it('preserves the exact entry order through prompt ancestry, history roles and current input', () => {
    const flatten = (nodes: PromptInspectionNode[]): string[] => nodes.flatMap(node => node.entry ? [node.entry.entryId] : flatten(node.children));
    expect(flatten(buildPromptInspectionTree(entries))).toEqual(entries.map(entry => entry.entryId));
    const controller = { getAuditPage: vi.fn(), getAuditDetail: vi.fn() };
    render(<PromptExecutionInspector audit={audit} controller={controller} />);
    expect(screen.queryByTestId('prompt-preview-compare')).not.toBeInTheDocument();
    expect(screen.getByText('Persona')).toBeVisible();
    expect(screen.queryByRole('button', { name: /^(Previous|Next)$/ })).not.toBeInTheDocument();
    expect(screen.getByText('Instruction')).toBeVisible();
    const visibleEntries = () => screen.getAllByTestId('prompt-preview-entry').map(button => button.textContent);
    expect(visibleEntries()).toEqual(entries.map(entry => entry.preview));
    fireEvent.click(screen.getByRole('tab', { name: 'Messages' }));
    expect(visibleEntries()).toEqual(entries.map(entry => entry.preview));
    expect(controller.getAuditPage).not.toHaveBeenCalled();
  });

  it('goes back while loading and ignores late replies without fetching the previous page', async () => {
    let resolve!: (value: PromptPreviewAuditDetailChunk) => void;
    const controller = {
      getAuditPage: vi.fn().mockRejectedValue(new Error('expired')),
      getAuditDetail: vi.fn(() =>
        new Promise<PromptPreviewAuditDetailChunk>(done => {
          resolve = done;
        })
      ),
    };
    render(<PromptExecutionInspector audit={audit} controller={controller} />);
    fireEvent.click(screen.getAllByTestId('prompt-preview-entry')[3]);
    expect(screen.getByRole('button', { name: 'Back' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.queryByTestId('prompt-preview-audit-detail')).not.toBeInTheDocument();
    expect(screen.getByText('Content 3')).toBeVisible();
    await act(async () => {
      resolve(chunk());
    });
    expect(screen.queryByTestId('prompt-preview-audit-detail')).not.toBeInTheDocument();
    expect(controller.getAuditPage).not.toHaveBeenCalled();
  });

  it('keeps an exit after request failure and supports Escape from model request detail', async () => {
    const controller = { getAuditPage: vi.fn(), getAuditDetail: vi.fn().mockRejectedValueOnce(new Error('expired')).mockResolvedValueOnce(chunk()) };
    render(<PromptExecutionInspector audit={audit} controller={controller} />);
    fireEvent.click(screen.getByRole('button', { name: 'Model request' }));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Model request' }));
    await screen.findByText('exact request');
    fireEvent.keyDown(screen.getByRole('button', { name: 'Back' }), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('prompt-preview-audit-detail')).not.toBeInTheDocument());
    expect(controller.getAuditPage).not.toHaveBeenCalled();
  });
});

describe('on-demand request comparison', () => {
  it('compares canonical chunks once per side and only looks up provenance at the first missing index', async () => {
    const prefix = '百万'.repeat(180_000);
    const snapshot = (suffix: string) =>
      comparisonSnapshot(suffix, {
        messages: Array.from({ length: 80 }, (_, index) => ({
          role: 'user',
          content: index === 3 ? prefix + suffix : `Message ${index}`,
        })),
      }, Array.from({ length: 80 }, (_, index) => index < 20 ? { source: 'prompt', promptPath: [{ id: 'guide', caption: '参考资料' }] } : { source: 'conversation-message' }));
    const previous = snapshot('a');
    const next = snapshot('b');
    const loadOther = vi.fn(async () => previous);
    render(<PromptExecutionInspector {...next} locale='zh-CN' comparison={{ current: 'next', loadOther }} />);
    fireEvent.click(screen.getByRole('tab', { name: '消息' }));
    expect(loadOther).not.toHaveBeenCalled();
    expect(next.controller.getAuditDetail).not.toHaveBeenCalled();
    expect(next.controller.getAuditPage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '比较最近一次实际请求与下次预览' }));
    await screen.findByText(/首个变化：第 4 条消息（修改）/);
    const result = screen.getByRole('status');
    expect(result).toHaveTextContent('用户 · 文本 · 可能来源：提示词 · 参考资料');
    expect(result).toHaveTextContent('共同前缀：0 个工具定义，3 条消息');
    expect(result).toHaveTextContent('不代表服务商实际缓存命中');
    expect(result).not.toHaveTextContent('百万');
    expect(loadOther).toHaveBeenCalledOnce();
    for (const { audit: descriptor, controller } of [previous, next]) {
      expect(controller.getAuditPage).toHaveBeenCalledOnce();
      expect(controller.getAuditPage).toHaveBeenCalledWith(expect.objectContaining({ mode: 'around', entryIndex: 3, limit: 1 }), { signal: expect.any(AbortSignal) });
      const reads = controller.getAuditDetail.mock.calls.map(([request]) => request);
      expect(reads.length).toBeGreaterThan(4);
      expect(new Set(reads.map(read => read.cursor)).size).toBe(reads.length);
      for (const read of reads) {
        expect(read).toMatchObject({
          sessionId: descriptor.sessionId,
          expectedRevision: descriptor.revision,
          target: { kind: 'request' },
          maxBytes: MAX_PROMPT_PREVIEW_AUDIT_DETAIL_CHUNK_BYTES,
        });
      }
    }
    expect(previous.release).toHaveBeenCalledOnce();
    expect(next.release).not.toHaveBeenCalled();
  });

  it('keeps the original inspection available when history is absent or an audit fails, and supports retry', async () => {
    const previous = comparisonSnapshot('last', { messages: [] });
    const next = comparisonSnapshot('next', { messages: [{ role: 'user', content: 'draft' }] }, [{ source: 'preview-input' }]);
    const loadOther = vi.fn<() => Promise<typeof previous | null>>().mockResolvedValueOnce(null).mockResolvedValueOnce(previous)
      .mockResolvedValueOnce(comparisonSnapshot('retry', { messages: [] }));
    previous.controller.getAuditDetail.mockRejectedValueOnce(new Error('private details'));
    render(<PromptExecutionInspector {...next} comparison={{ current: 'next', loadOther }} />);
    const button = screen.getByTestId('prompt-preview-compare');
    fireEvent.click(button);
    await screen.findByText(/is unavailable/);
    expect(next.controller.getAuditDetail).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not compare requests');
    expect(screen.queryByText(/private details/)).not.toBeInTheDocument();
    expect(previous.release).toHaveBeenCalledOnce();
    fireEvent.click(button);
    await screen.findByText(/First change: message #1 \(added\)/);
    expect(screen.getByRole('status')).toHaveTextContent('Next preview: user · text · Possible source: Current message');
    expect(screen.getByText('draft')).toBeVisible();
  });

  it('aborts old chunk reads on audit changes without overwriting a newer result', async () => {
    const previous = comparisonSnapshot('last', { messages: [] });
    const first = comparisonSnapshot('first', { messages: [] });
    const second = comparisonSnapshot('second', { messages: [] });
    let resolve!: (value: PromptPreviewAuditDetailChunk) => void;
    previous.controller.getAuditDetail.mockImplementationOnce(() =>
      new Promise(done => {
        resolve = done;
      })
    );
    const loadOther = vi.fn(async (_signal: AbortSignal) => comparisonSnapshot('retry', { messages: [] })).mockResolvedValueOnce(previous);
    const comparison = { current: 'next' as const, loadOther };
    const { rerender } = render(<PromptExecutionInspector {...first} comparison={comparison} />);
    fireEvent.click(screen.getByTestId('prompt-preview-compare'));
    await waitFor(() => {
      expect(previous.controller.getAuditDetail).toHaveBeenCalledOnce();
    });
    rerender(<PromptExecutionInspector {...second} comparison={comparison} />);
    expect(loadOther.mock.calls[0][0].aborted).toBe(true);
    expect(previous.release).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByTestId('prompt-preview-compare'));
    const summary = await screen.findByText(/Tool definitions and messages match/);
    await act(async () => {
      resolve({ ...chunk(), nextCursor: 'late', complete: false });
    });
    expect(previous.controller.getAuditDetail).toHaveBeenCalledOnce();
    expect(previous.release).toHaveBeenCalledOnce();
    expect(first.controller.getAuditDetail).not.toHaveBeenCalled();
    expect(summary).toHaveTextContent('Tool definitions and messages match');
  });
});
