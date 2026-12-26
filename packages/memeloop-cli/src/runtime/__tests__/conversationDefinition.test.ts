import type { AgentDefinition, PromptNode } from 'memeloop';
import { expect, it } from 'vitest';
import { conversationDefinition } from '../conversationDefinition.js';

const persona = { id: 'review', name: 'Review', description: 'Review notes' };

it('does not duplicate a saved memory node, even when disabled or nested', () => {
  for (const enabled of [true, false]) {
    const prompts: PromptNode[] = [{
      id: 'system',
      role: 'system',
      text: 'Review carefully',
      children: [{ id: 'cli:project-memory', text: 'Saved note', enabled }],
    }];
    const definition = { ...persona, contributions: { prompts } };
    expect(conversationDefinition(definition, null, [], 'Local note')).toStrictEqual(definition);
  }
});

it('never adds local memory to an absent, empty, disabled or user-only system template', () => {
  const prompts: PromptNode[][] = [[], [{ id: 'off', text: 'Disabled', enabled: false }], [{ id: 'user', role: 'user', text: 'User input' }]];
  expect(conversationDefinition(persona, null, [], 'Local note')).toStrictEqual(persona);
  for (const tree of prompts) {
    const definition = { ...persona, contributions: { prompts: tree } };
    expect(conversationDefinition(definition, null, [], 'Local note')).toStrictEqual(definition);
  }
});

it('keeps host-selected code and denials when a chat requests other tools or code', () => {
  const definition: AgentDefinition = {
    ...persona,
    workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
    permissions: { default: 'deny' },
    toolPolicy: {
      allowedTools: ['read', 'search'],
      disabledTools: ['write'],
      options: { read: { limit: 3, approval: { mode: 'confirm' } } },
    },
  };
  const resolved = conversationDefinition(definition, {
    instanceDelta: {
      workflow: { kind: 'source', source: 'export default () => {}' },
      permissions: { default: 'allow' },
      toolPolicy: { allowedTools: ['read', 'write', 'admin'], disabledTools: ['edit'], options: { read: { approval: { mode: 'auto' } } } },
    },
    disabledTools: ['delete', 'edit'],
  }, ['shell', 'write']);
  expect(resolved.workflow).toEqual(definition.workflow);
  expect(resolved.permissions).toEqual({ default: 'deny' });
  expect(resolved.toolPolicy?.allowedTools).toEqual(['read']);
  expect(new Set(resolved.toolPolicy?.disabledTools)).toEqual(new Set(['write', 'edit', 'delete', 'shell']));
  expect(resolved.toolPolicy?.options).toEqual({ read: { limit: 3, approval: { mode: 'confirm' } } });
  expect(definition.toolPolicy?.disabledTools).toEqual(['write']);
});

it.each([
  { contributions: { prompts: null } },
  { modelConfig: { providerId: 'missing-model' } },
  { workflowInputs: { destination: false } },
  { toolPolicy: { allowedTools: [123] } },
])('rejects invalid raw conversation values before merging: %j', instanceDelta => {
  const definition = { ...persona, toolPolicy: { allowedTools: ['read'] } };
  expect(() => conversationDefinition(definition, { instanceDelta }, [])).toThrow();
});
