import type { PromptNode } from 'memeloop';
import { describe, expect, it } from 'vitest';
import { editPromptTree, promptSelection } from '../agent/promptTreeEditing.js';

describe('Persona tree edits', () => {
  const child = { id: 'shared', enabled: false, text: 'keep' };
  const group = { id: 'group', children: [child] };
  const sibling = { id: 'sibling', children: [{ id: 'shared' }] };
  const roots: PromptNode[] = [{ id: 'first', children: [group, sibling] }, { id: 'other' }];

  it('copies only ancestors and preserves descendants and sibling identity', () => {
    const disabled = editPromptTree(roots, [0], { type: 'toggle', index: 0 }, '');
    expect(disabled[0].children?.[0].enabled).toBe(false);
    expect(disabled[0].children?.[0].children).toBe(group.children);
    const moved = editPromptTree(disabled, [0], { type: 'moveDown', index: 0 }, '');
    expect(moved[0].children?.[0]).toBe(sibling);
    expect(moved[0].children?.[1]).toBe(disabled[0].children?.[0]);
    const removed = editPromptTree(moved, [0], { type: 'remove', index: 1 }, '');
    expect(removed[0].children).toEqual([sibling]);
    expect(removed[1]).toBe(roots[1]);
    expect(roots[0].children).toEqual([group, sibling]);
  });

  it('ignores out-of-range moves and stale or ambiguous selections', () => {
    expect(editPromptTree(roots, [0], { type: 'moveUp', index: 0 }, '')).toBe(roots);
    expect(editPromptTree(roots, [0], { type: 'moveDown', index: 1 }, '')).toBe(roots);
    expect(editPromptTree(roots, [1, 0], { type: 'remove', index: 0 }, '')).toBe(roots);
    expect(promptSelection(roots, ['prompts', 'first', 'sibling', 'shared'])).toEqual([0, 1, 0]);
    expect(promptSelection(roots, ['prompts', 'other', 'shared'])).toBeUndefined();
    expect(promptSelection([group, group], ['prompts', 'group'])).toBeUndefined();
  });

  it('never creates a children array beyond the Persona depth limit', () => {
    const path = Array<number>(64).fill(0);
    const tree = path.reduce<PromptNode[]>((children, _, index) => [{ id: `group-${index}`, children }], []);
    expect(editPromptTree(tree, path, { type: 'insert', index: 0, group: true }, 'Group')).toBe(tree);
    const withLeaf = editPromptTree(tree, path, { type: 'insert', index: 0 }, 'Group');
    expect(withLeaf).not.toBe(tree);
    expect(editPromptTree(withLeaf, [...path, 0], { type: 'insert', index: 0 }, 'Group')).toBe(withLeaf);
  });
});
