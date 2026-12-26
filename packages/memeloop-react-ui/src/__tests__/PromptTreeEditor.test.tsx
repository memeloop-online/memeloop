import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PersonaContributions, PromptNode } from 'memeloop';
import React, { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PromptTreeEditor } from '../agent/prompts/PromptTreeEditor.js';
import { AttachmentFiles } from '../chat/AttachmentFiles.js';
import type { MemeLoopAttachmentOpener } from '../chat/visibleAttachmentHydration.js';
import { NativePromptTreeEditor } from '../native/PromptTreeEditor.js';

vi.mock('react-native', () => ({
  View: 'div',
  Pressable: ({ accessibilityLabel, onPress, children }: { accessibilityLabel: string; onPress: () => void; children: React.ReactNode }) => (
    <button aria-label={accessibilityLabel} onClick={onPress}>{children}</button>
  ),
}));
vi.mock('react-native-paper', () => {
  function Button({ children, onPress, disabled, accessibilityLabel }: {
    children?: React.ReactNode;
    accessibilityLabel?: string;
    onPress: () => void;
    disabled: boolean;
  }) {
    return <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>{children}</button>;
  }
  return {
    useTheme: () => ({ colors: {} }),
    Button,
    IconButton: Button,
    Card: 'div',
    Text: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
    TextInput: ({ value, label, onChangeText }: { value: string; label: string; onChangeText: (value: string) => void }) => (
      <input
        aria-label={label}
        value={value}
        onChange={event => {
          onChangeText(event.target.value);
        }}
      />
    ),
  };
});

afterEach(cleanup);

for (const Editor of [PromptTreeEditor, NativePromptTreeEditor]) {
  describe(Editor.name, () => {
    const sibling = { id: 'other', caption: 'Other', children: [{ id: 'shared', text: 'unrelated' }] };
    const group = { id: 'group', caption: 'Parent', children: [{ id: 'nested', children: [{ id: 'shared', text: 'target' }] }] };

    it('keeps a pending attachment action independent from a Persona edit', () => {
      const openAttachment = vi.fn<MemeLoopAttachmentOpener>(() => new Promise(() => {}));
      const hydration = {
        identity: { conversationId: 'c', messageId: 'm', turnId: 't', originNodeId: 'device', originSequence: 1, timestamp: 1, lamportClock: 1 },
        revision: 'r1',
        attachments: [],
        files: [{ contentHash: `sha256:${'a'.repeat(64)}`, filename: 'guide.txt', mimeType: 'text/plain', size: 512 }],
      };
      function Host() {
        const [contributions, setContributions] = useState<PersonaContributions>({ prompts: [group, sibling] });
        return (
          <>
            <Editor contributions={contributions} onChange={setContributions} />
            <AttachmentFiles hydration={hydration} labels={{}} openAttachment={openAttachment}>
              {({ open, pending, filename }) => <button disabled={pending} onClick={open}>{filename}</button>}
            </AttachmentFiles>
          </>
        );
      }
      const view = render(<Host />);
      fireEvent.click(screen.getByRole('button', { name: 'guide.txt' }));
      const { signal } = openAttachment.mock.calls[0][0];
      fireEvent.click(screen.getAllByLabelText('Move down')[0]);
      fireEvent.click(screen.getAllByLabelText('Delete subtree')[1]);
      expect(screen.getAllByLabelText('Delete subtree')).toHaveLength(1);
      expect(screen.getByRole('button', { name: 'guide.txt' })).toBeDisabled();
      expect(openAttachment).toHaveBeenCalledOnce();
      expect(signal.aborted).toBe(false);
      view.unmount();
      expect(signal.aborted).toBe(true);
    });

    it('matches the full named tree namespace and returns the original audit path', () => {
      const path = ['promptTrees', 'rules', 'group', 'nested', 'shared'];
      const reveal = vi.fn();
      const contributions = { prompts: [group], promptTrees: { instructions: [group], rules: [group] }, settings: { active: false, count: 0 } };
      const props = { contributions, onChange: vi.fn(), formFieldsToScrollTo: path, onFieldReveal: reveal };
      const { rerender } = render(<Editor {...props} slot='instructions' />);
      expect(reveal).not.toHaveBeenCalled();
      expect(screen.queryByDisplayValue('target')).not.toBeInTheDocument();
      rerender(<Editor {...props} slot='rules' />);
      expect(screen.getByDisplayValue('target')).toBeVisible();
      expect(reveal).toHaveBeenCalledWith(path);
      expect(props.onChange).not.toHaveBeenCalled();
      fireEvent.change(screen.getByDisplayValue('target'), { target: { value: 'changed' } });
      expect(props.onChange).toHaveBeenCalledOnce();
      const edited: PersonaContributions = props.onChange.mock.calls[0][0];
      expect(edited.promptTrees?.rules[0].children?.[0].children?.[0].text).toBe('changed');
      expect(edited.prompts).toBe(contributions.prompts);
      expect(edited.promptTrees?.instructions).toBe(contributions.promptTrees.instructions);
      expect(edited.settings).toBe(contributions.settings);
      expect(group.children[0].children[0].text).toBe('target');
    });

    it('does not materialize an inherited tree until insertion and retains an explicit empty override', () => {
      const onChange = vi.fn();
      const base = { settings: { value: '' }, promptTrees: { other: [] } };
      const { rerender } = render(<Editor contributions={base} slot='new_slot' onChange={onChange} />);
      expect(onChange).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Add prompt' }));
      const inserted: PersonaContributions = onChange.mock.calls[0][0];
      expect(inserted).not.toHaveProperty('prompts');
      expect(inserted.promptTrees?.new_slot).toHaveLength(1);
      rerender(<Editor contributions={inserted} slot='new_slot' onChange={onChange} />);
      fireEvent.click(screen.getByLabelText('Delete subtree'));
      expect(onChange).toHaveBeenCalledTimes(2);
      expect(onChange.mock.calls[1][0]).toStrictEqual({ settings: { value: '' }, promptTrees: { other: [], new_slot: [] } });
    });

    it('can set a role and return a group to inline text without changing children', () => {
      let latest: PromptNode[] = [group, sibling];
      function Host() {
        const [prompts, setPrompts] = useState(latest);
        return (
          <Editor
            contributions={{ prompts }}
            formFieldsToScrollTo={['prompts', 'group']}
            labels={{ role: role => `Role: ${role}` }}
            onChange={value => {
              latest = value.prompts!;
              setPrompts(latest);
            }}
          />
        );
      }
      render(<Host />);
      function choose(role: string, label: string) {
        if (Editor === NativePromptTreeEditor) fireEvent.click(screen.getByRole('button', { name: label }));
        else {
          expect(screen.getByRole('option', { name: label })).toHaveValue(role);
          fireEvent.change(screen.getByRole('combobox'), { target: { value: role } });
        }
      }
      choose('user', 'Role: user');
      expect(latest[0].role).toBe('user');
      choose('', 'Inline');
      expect(latest).toEqual([group, sibling]);
    });

    it('reveals the exact source, edits below a shallow schema and retains siblings when moving and deleting', () => {
      const path = ['prompts', 'group', 'nested', 'shared'];
      const reveal = vi.fn();
      let latest: PromptNode[] = [group, sibling];
      function Host() {
        const [prompts, setPrompts] = useState(latest);
        return (
          <Editor
            contributions={{ prompts }}
            formFieldsToScrollTo={path}
            onFieldReveal={reveal}
            onChange={value => {
              latest = value.prompts!;
              setPrompts(latest);
            }}
          />
        );
      }
      render(<Host />);
      expect(reveal).toHaveBeenCalledOnce();
      expect(reveal).toHaveBeenCalledWith(path);
      expect(screen.queryByDisplayValue('unrelated')).not.toBeInTheDocument();
      fireEvent.change(screen.getByDisplayValue('target'), { target: { value: 'edited' } });
      expect(latest[0].children?.[0].children?.[0].text).toBe('edited');
      expect(latest[1]).toEqual(sibling);
      fireEvent.click(screen.getAllByLabelText('Disable')[0]);
      expect(latest[0].enabled).toBe(false);
      fireEvent.click(screen.getByLabelText('Enable'));
      expect(latest[0].enabled).toBe(true);
      fireEvent.click(screen.getAllByLabelText('Move down')[0]);
      expect(latest.map(node => node.id)).toEqual(['other', 'group']);
      expect(screen.getByDisplayValue('edited')).toBeVisible();
      fireEvent.click(screen.getAllByLabelText('Delete subtree')[1]);
      expect(latest).toEqual([sibling]);
    });

    it('creates a group, adds a nested prompt, and inserts a sibling immediately after it', () => {
      let latest: PromptNode[] = [];
      function Host() {
        const [prompts, setPrompts] = useState(latest);
        return (
          <Editor
            contributions={{ prompts }}
            labels={{ addGroup: '添加分组', group: '分组' }}
            onChange={value => {
              latest = value.prompts!;
              setPrompts(latest);
            }}
          />
        );
      }
      render(<Host />);
      fireEvent.click(screen.getByRole('button', { name: '添加分组' }));
      expect(latest[0]).toMatchObject({ caption: '分组', children: [], enabled: true });
      expect(latest[0].role).toBeUndefined();
      fireEvent.click(screen.getAllByRole('button', { name: 'Add prompt' })[0]);
      const first = latest[0].children![0];
      fireEvent.click(screen.getAllByLabelText('Insert after')[1]);
      expect(latest).toHaveLength(1);
      expect(latest[0].children).toHaveLength(2);
      expect(latest[0].children?.[0]).toEqual(first);
      expect(latest[0].children?.[1].id).not.toBe(first.id);
    });

    it('leaves all mutations disabled in read-only mode', () => {
      render(<Editor contributions={{ prompts: [group, sibling] }} onChange={vi.fn()} disabled />);
      expect(screen.getByRole('button', { name: 'Add group' })).toBeDisabled();
      expect(screen.getAllByLabelText('Insert after')[0]).toBeDisabled();
      expect(screen.getAllByLabelText('Delete subtree')[1]).toBeDisabled();
    });
  });
}
