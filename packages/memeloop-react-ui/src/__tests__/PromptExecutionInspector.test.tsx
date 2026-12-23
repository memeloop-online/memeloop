import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { PortableLlmMessage, PromptPreviewAuditDetailChunk, PromptPreviewAuditEntrySummary, PromptPreviewPreparedExecution } from 'memeloop';
import { PromptPreviewAuditSessionStore } from 'memeloop';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { buildPromptInspectionTree, defaultPromptExecutionInspectorLabels, promptEntryLabel, type PromptInspectionNode } from '../agent/promptInspection.js';
import { PromptExecutionInspector } from '../agent/prompts/PromptExecutionInspector.js';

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
  it('shows inline siblings under the emitting node and keeps just one ordered copy of each message', () => {
    const first: PromptPreviewAuditEntrySummary = {
      ...entries[0],
      promptPath: [{ id: 'root', fieldPaths: [] }],
      inlineSources: [
        { id: 'one', depth: 1, caption: 'First source', fieldPaths: ['plugins', 'one'] },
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
    expect(select).toHaveBeenCalledWith(['plugins', 'one']);
    expect(screen.getByText('… +3')).toBeVisible();
    const order = () => screen.getAllByTestId('prompt-preview-entry').map(button => button.textContent);
    expect(order()).toEqual(entries.map(entry => entry.preview));
    fireEvent.click(screen.getByRole('tab', { name: 'Messages' }));
    expect(order()).toEqual(entries.map(entry => entry.preview));
    expect(screen.queryByText('Second source')).not.toBeInTheDocument();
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
