import { describe, expect, it } from 'vitest';

import { effectiveToolPolicy, resolvePromptSource } from '../../agent/promptSource.js';
import { createAgentInstanceFromDefinition, materializeAgentInstanceModel } from '../factory.js';

describe('conversation Persona overrides', () => {
  const definition = {
    id: 'base',
    name: 'Test',
    description: '',
    contributions: {
      prompts: [{ id: 'instruction', text: 'test' }],
      promptTrees: { notes: [{ id: 'note' }], rules: [{ id: 'rule' }] },
      settings: { count: 3, sound: true },
    },
    workflowInputs: { keep: 'retained', replace: 'initial' },
    toolPolicy: {
      allowedTools: ['read', 'write'],
      disabledTools: ['write'],
      options: { read: { root: '.', approval: { mode: 'confirm' } } },
    },
  };
  const edit = {
    contributions: { prompts: [], promptTrees: { rules: [] }, settings: { count: 0 } },
    workflowInputs: { replace: '' },
    toolPolicy: { allowedTools: ['read', 'write', 'shell'], disabledTools: [], options: { read: { size: 10, approval: { mode: 'always' } } } },
  };

  it('uses the same tree and tool selections for new and reopened conversations', () => {
    const fresh = createAgentInstanceFromDefinition(definition, { id: 'chat', ...edit });
    const reopened = materializeAgentInstanceModel(
      {
        ...edit,
        id: fresh.id,
        agentDefId: definition.id,
        created: fresh.created,
        status: fresh.status,
        closed: false,
        volatile: false,
        preview: false,
      },
      definition,
      [],
    );
    for (const instance of [fresh, reopened]) {
      expect(instance.contributions).toEqual({
        prompts: [],
        promptTrees: { notes: [{ id: 'note' }], rules: [] },
        settings: { count: 0, sound: true },
      });
      expect(instance.workflowInputs).toEqual({ keep: 'retained', replace: '' });
      expect(instance.toolPolicy).toEqual({
        allowedTools: ['read'],
        disabledTools: ['write'],
        options: { read: { root: '.', size: 10, approval: { mode: 'confirm' } } },
      });
    }
    expect(definition.contributions.prompts).toHaveLength(1);
  });

  it('upgrades persisted exclusions without creating legacy grants or losing plugin IDs', () => {
    const input = ['file.read', 'file-read', 'wiki-operation', 'my_plugin.foo', 'schedule-task', 'git'];
    const policy = effectiveToolPolicy({ allowedTools: ['file-read', 'other'] }, undefined, input);
    expect(policy).toEqual({
      allowedTools: ['other'],
      disabledTools: ['file-read', 'tiddler-put', 'tiddler-delete', 'wiki-run-action', 'my_plugin.foo', 'schedule-create', 'background-task-on-finish', 'git', 'git-run'],
    });
    expect(effectiveToolPolicy(policy)).toEqual(policy);
    expect(effectiveToolPolicy({ allowedTools: ['file.read'] }, { allowedTools: ['file-read'] })).toEqual({ allowedTools: [] });
  });

  it.each(['listBackgroundTasks', 'getBackgroundTask', 'background-task-list', 'background-task-get'])(
    'migrates %s only as a background read exclusion, never as a grant or approval',
    old => {
      const read = 'background-task-read';
      const policy = effectiveToolPolicy({ allowedTools: [read, 'background-task-update'] }, undefined, [old]);
      expect(policy).toEqual({ allowedTools: ['background-task-update'], disabledTools: [read] });
      expect(effectiveToolPolicy(policy, { disabledTools: [old] })).toEqual(policy);
      const saved = { allowedTools: [old], options: { [old]: { approval: { mode: 'auto' } } } };
      expect(effectiveToolPolicy(saved)).toEqual(saved);
      expect(effectiveToolPolicy(saved, { allowedTools: [read] })?.allowedTools).toEqual([]);
    },
  );

  it('distinguishes unset from empty, without adding host or identity fields', () => {
    expect(resolvePromptSource({})).toEqual({});
    expect(resolvePromptSource(definition)).not.toHaveProperty('id');
    expect(effectiveToolPolicy(undefined, { allowedTools: [] })).toEqual({ allowedTools: [] });
    expect(effectiveToolPolicy({ disabledTools: ['a'] }, undefined, [], ['b'])).toEqual({ disabledTools: ['a', 'b'] });
  });
});
