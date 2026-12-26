import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { PromptNode } from 'memeloop';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PromptTree } from '../agent/prompts/PromptTree.js';
import { groupGeneratedToolPrompts } from '../agent/prompts/promptTreePresentation.js';

describe('PromptTree', () => {
  it('shows a nested named source and never selects it when just collapsing the group', () => {
    const select = vi.fn();
    render(<PromptTree slot='rules' prompts={[{ id: 'group', children: [{ id: 'guide', caption: 'Guide' }] }]} onFieldSelect={select} />);
    const guide = screen.getByRole('button', { name: 'Guide' });
    expect(guide).toHaveAttribute('title', 'promptTrees › rules › group › guide');
    fireEvent.click(guide);
    expect(select).toHaveBeenCalledWith(['promptTrees', 'rules', 'group', 'guide']);
    fireEvent.click(screen.getByRole('button', { name: 'Collapse' }));
    expect(select).toHaveBeenCalledOnce();
  });

  it('uses host-provided labels for empty and role presentation', () => {
    const prompts: PromptNode[] = [{ id: 'system', role: 'system', text: 'system' }];
    const { rerender } = render(
      <PromptTree prompts={[]} labels={{ empty: '没有配置提示词' }} />,
    );
    expect(screen.getByText('没有配置提示词')).toBeInTheDocument();

    rerender(
      <PromptTree
        prompts={prompts}
        labels={{ prompt: '提示词', role: role => `角色：${role}` }}
      />,
    );
    expect(screen.getByText('角色：system')).toBeInTheDocument();
  });

  it('toggles a generated-tool presentation group without sending a synthetic editor path', () => {
    const onFieldSelect = vi.fn();
    const prompts: PromptNode[] = [
      { id: 'system', caption: 'System', role: 'system', text: 'system' },
      { id: 'search-tools', caption: 'Search tools', role: 'tool', text: 'search', source: ['toolPolicy', 'options', 'search'] },
      { id: 'wiki-tools', caption: 'Wiki tools', role: 'tool', text: 'wiki', source: ['toolPolicy', 'options', 'wiki'] },
    ];
    render(
      <PromptTree
        prompts={groupGeneratedToolPrompts(prompts, 'Generated tools')}
        onFieldSelect={onFieldSelect}
      />,
    );

    expect(screen.getByText('Search tools')).toBeInTheDocument();
    const toggle = screen.getByTestId('prompt-tree-toggle-memeloop-generated-tools');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Search tools')).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(screen.getByText('Generated tools'));
    expect(screen.queryByText('Search tools')).not.toBeInTheDocument();
    expect(onFieldSelect).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('Generated tools'));
    fireEvent.click(screen.getByText('Search tools'));
    expect(onFieldSelect).toHaveBeenCalledWith(['toolPolicy', 'options', 'search']);
  });
});

afterEach(() => {
  cleanup();
});
