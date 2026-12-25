import type { PromptNode } from 'memeloop';
import { useEffect, useState } from 'react';

export interface PromptTreeEditorLabels {
  prompts: string;
  roleTitle: string;
  addPrompt: string;
  addGroup: string;
  group: string;
  insertAfter: string;
  moveUp: string;
  moveDown: string;
  enable: string;
  disable: string;
  remove: string;
  caption: string;
  text: string;
  inline: string;
  role: (role: NonNullable<PromptNode['role']>) => string;
}

export const defaultPromptTreeEditorLabels: PromptTreeEditorLabels = {
  prompts: 'Prompts',
  roleTitle: 'Role',
  addPrompt: 'Add prompt',
  addGroup: 'Add group',
  group: 'Group',
  insertAfter: 'Insert after',
  moveUp: 'Move up',
  moveDown: 'Move down',
  enable: 'Enable',
  disable: 'Disable',
  remove: 'Delete subtree',
  caption: 'Caption',
  text: 'Text',
  inline: 'Inline',
  role: role => role,
};

export interface PromptTreeEditorProps {
  prompts: PromptNode[];
  onChange: (prompts: PromptNode[]) => void;
  /** Omit for the main tree. Named trees have a separate ID namespace. */
  slot?: string;
  disabled?: boolean;
  labels?: Partial<PromptTreeEditorLabels>;
  /** Preview paths use IDs, not the current display positions. */
  formFieldsToScrollTo?: string[];
  onFieldReveal?: (path: string[]) => void;
}

/** The form has a single `prompts` tab even when editing a named Persona slot. */
export function promptEditorSource({ slot, formFieldsToScrollTo: path, onFieldReveal }: PromptTreeEditorProps) {
  if (slot === undefined) return { formFieldsToScrollTo: path, onFieldReveal };
  if (path?.[0] !== 'promptTrees' || path[1] !== slot) return { formFieldsToScrollTo: undefined, onFieldReveal: undefined };
  return { formFieldsToScrollTo: ['prompts', ...path.slice(2)], onFieldReveal: () => onFieldReveal?.(path) };
}

export type PromptEdit =
  | { type: 'insert'; index: number; group?: boolean }
  | { type: 'moveUp' | 'moveDown' | 'remove' | 'toggle'; index: number }
  | { type: 'update'; index: number; fields: Pick<PromptNode, 'caption' | 'role' | 'text'> };

let sequence = 0;
// Persona validation counts the root array as depth zero, including empty arrays.
const MAX_PROMPT_DEPTH = 64;

function newPrompt(roots: PromptNode[], group: boolean, caption: string): PromptNode {
  const contains = (nodes: PromptNode[], id: string): boolean => nodes.some(node => node.id === id || !!node.children && contains(node.children, id));
  let id: string;
  do {
    id = `${group ? 'group' : 'prompt'}-${Date.now().toString(36)}-${++sequence}`;
  } while (contains(roots, id));
  // A role-bearing group would emit an extra, empty model message.
  return group ? { id, caption, enabled: true, children: [] } : { id, enabled: true, text: '' };
}

/** Positions are local to the rendered list. Never search the whole tree by a leaf ID. */
export function editPromptTree(roots: PromptNode[], parent: readonly number[], edit: PromptEdit, groupCaption: string): PromptNode[] {
  if (edit.type === 'insert' && parent.length + (edit.group ? 1 : 0) > MAX_PROMPT_DEPTH) return roots;
  function visit(nodes: PromptNode[], depth: number): PromptNode[] {
    if (depth < parent.length) {
      const index = parent[depth];
      const node = nodes[index];
      if (!node) return nodes;
      const previous = node.children ?? [];
      const children = visit(previous, depth + 1);
      if (children === previous) return nodes;
      const result = nodes.slice();
      result[index] = { ...node, children };
      return result;
    }
    const { index } = edit;
    if (!Number.isInteger(index) || index < 0 || index > nodes.length) return nodes;
    const result = nodes.slice();
    if (edit.type === 'insert') {
      result.splice(index, 0, newPrompt(roots, !!edit.group, groupCaption));
      return result;
    }
    const node = nodes[index];
    if (!node) return nodes;
    switch (edit.type) {
      case 'toggle':
        result[index] = { ...node, enabled: node.enabled === false };
        break;
      case 'update':
        result[index] = { ...node, ...edit.fields };
        break;
      case 'remove':
        result.splice(index, 1);
        break;
      case 'moveUp':
      case 'moveDown': {
        const target = index + (edit.type === 'moveUp' ? -1 : 1);
        if (!nodes[target]) return nodes;
        result[index] = nodes[target];
        result[target] = node;
        break;
      }
    }
    return result;
  }
  return visit(roots, 0);
}

/** A stale or ambiguous preview path must never reveal a different sibling. */
export function promptSelection(roots: PromptNode[], path?: readonly string[]): number[] | undefined {
  if (!path || path[0] !== 'prompts' || path.length < 2) return;
  const indices: number[] = [];
  let nodes = roots;
  for (const id of path.slice(1)) {
    const index = nodes.findIndex(node => node.id === id);
    if (index < 0 || nodes.some((node, position) => position > index && node.id === id)) return;
    indices.push(index);
    nodes = nodes[index].children ?? [];
  }
  return indices;
}

export function usePromptBranch(props: PromptTreeEditorProps, parent: number[]) {
  const { prompts, formFieldsToScrollTo, disabled, onChange } = props;
  const labels = { ...defaultPromptTreeEditorLabels, ...props.labels };
  const nodes = parent.reduce((list, index) => list[index]?.children ?? [], prompts);
  const selection = promptSelection(prompts, formFieldsToScrollTo);
  const selected = selection && parent.every((index, depth) => index === selection[depth]) ? selection[parent.length] : undefined;
  const target = selected !== undefined && selection?.length === parent.length + 1;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const selectedId = selected === undefined ? undefined : nodes[selected]?.id;
  const selectionKey = JSON.stringify(formFieldsToScrollTo);
  useEffect(() => {
    if (selectedId !== undefined) setExpanded(previous => previous.has(selectedId) ? previous : new Set(previous).add(selectedId));
  }, [selectedId, selectionKey]);

  function toggle(id: string) {
    setExpanded(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function edit(action: PromptEdit) {
    if (disabled) return;
    const next = editPromptTree(prompts, parent, action, labels.group);
    if (next === prompts) return;
    if (action.type === 'insert') {
      const inserted = parent.reduce((list, index) => list[index].children!, next)[action.index];
      setExpanded(previous => new Set(previous).add(inserted.id));
    }
    onChange(next);
  }
  return { nodes, labels, selected, target, expanded, toggle, edit, canNest: parent.length < MAX_PROMPT_DEPTH, canInsert: parent.length <= MAX_PROMPT_DEPTH };
}
