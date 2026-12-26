import { describe, expect, it } from 'vitest';

import { tiddlerToAgentDefinition } from '../../agent/tiddlerTemplateConverter.js';

describe('Wiki Persona imports', () => {
  const contributions = {
    prompts: [{ id: 'intro', role: 'system', text: 'Read the notes.' }],
    promptTrees: { rules: [{ id: 'rule', text: 'Cite sources.' }] },
    settings: { brief: true },
  };
  const importTemplate = (data: object) => tiddlerToAgentDefinition({ title: 'Notes', text: JSON.stringify(data) });

  it.each([{}, { workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' } }])('imports portable contributions with %j', selector => {
    expect(importTemplate({ id: 'other-preset', contributions, ...selector })).toStrictEqual({
      id: 'wiki-template-Notes',
      name: 'Notes',
      description: 'Persona from wiki',
      contributions,
      ...selector,
    });
  });

  it.each([
    { toolPolicy: { allowedTools: ['shell'] } },
    { workflowInputs: { brief: 'host input' } },
    { modelConfig: { model: 'external' } },
  ])('rejects a template containing host fields: %j', hostFields => {
    expect(importTemplate({ contributions, ...hostFields })).toBeNull();
  });
});
