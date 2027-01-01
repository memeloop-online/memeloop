import { describe, expect, it } from 'vitest';

import { createTestStorage } from '../../__tests__/testStorage.js';
import { assertPersona, toPersona, workflowHostId } from '../../loopAPI/persona.js';
import { resolveAgentLoopCapabilities } from '../../loopAPI/profileRunner.js';
import { validateAgentDefinition } from '../../loopAPI/registry.js';
import type { AgentDefinition } from '../../loopAPI/types.js';
import { flattenPrompts } from '../../promptUtilities/promptConcat.js';
import { getBuiltinPersona, getBuiltinPersonas } from '../loadBuiltins.js';

describe('built-in Personas', () => {
  it('keeps host-only roots out of a portable Persona without modifying the execution tree', () => {
    const saved = { id: 'user', text: 'Hello' };
    const runtime = { id: 'host', source: [], text: 'Local project notes' };
    const definition = validateAgentDefinition({
      id: 'test',
      name: 'Test',
      description: '',
      contributions: { prompts: [saved, runtime] },
    });
    expect(() => {
      assertPersona(definition);
    }).toThrow(/prompt nodes/);
    const portable = toPersona(definition);
    assertPersona(portable);
    expect(portable.contributions?.prompts).toStrictEqual([saved]);
    expect(definition.contributions?.prompts).toEqual([saved, runtime]);
    expect(() =>
      validateAgentDefinition({
        ...definition,
        contributions: { prompts: [{ ...saved, children: [runtime] }] },
      })
    ).toThrow(/prompt nodes/);
  });

  it.each([{ dynamicPosition: 'deferToEnd' }, { source: ['toolPolicy'] }, { toolPolicy: {} }])(
    'rejects non-portable fields even in nested named trees: %o',
    extra => {
      const persona = {
        id: 'test',
        name: 'Test',
        description: '',
        contributions: { promptTrees: { rules: [{ id: 'group', children: [{ id: 'rule', ...extra }] }] } },
      };
      expect(() => {
        assertPersona(persona);
      }).toThrow(/prompt nodes/);
      expect(() => toPersona(persona)).toThrow(/prompt nodes/);
    },
  );

  it('selects the host only from a builtin workflow namespace', () => {
    expect(workflowHostId({})).toBe('agent-tool-loop');
    expect(workflowHostId({ workflow: { kind: 'specifier', specifier: 'builtin:custom/demo' } })).toBe('agent-tool-loop');
    expect(workflowHostId({ workflow: { kind: 'source', source: 'export default () => "builtin:custom/demo"' } })).toBe('agent-tool-loop');
    expect(workflowHostId({ workflow: { kind: 'builtin', id: 'builtin:custom/demo' } })).toBe('custom');
    expect(workflowHostId({ workflow: { kind: 'builtin', id: 'builtin:agent-agent-loop/quality-gate' } })).toBe('agent-agent-loop');
  });

  it('detaches script-visible data without exporting host bindings or filling absent values', () => {
    const minimal = { id: 'test', name: 'Test', description: '' };
    expect(toPersona(minimal)).toStrictEqual(minimal);
    expect(toPersona({ ...minimal, contributions: {} }).contributions).toStrictEqual({});
    const persona = {
      ...minimal,
      workflow: { kind: 'builtin' as const, id: 'builtin:custom/demo' },
      contributions: { prompts: [], settings: { limit: 0, enabled: false, note: '' }, promptTrees: { review: [{ id: 'root', text: 'Review' }] } },
    };
    const definition: AgentDefinition = {
      ...persona,
      permissions: { default: 'deny', rules: [{ pattern: 'read', action: 'ask' }] },
      toolPolicy: { allowedTools: ['read'], disabledTools: ['write'], options: { read: { location: 'private' } } },
      workflowInputs: { token: 'private' },
      metadata: { private: true },
      modelConfig: { providerId: 'local', modelId: 'private' },
    };
    const visible = toPersona(definition);
    expect(visible).toStrictEqual(persona);
    visible.contributions!.prompts!.push({ id: 'extra' });
    visible.contributions!.promptTrees!.review[0].text = 'Edited';
    expect(definition.contributions!.prompts).toStrictEqual([]);
    expect(definition.contributions!.promptTrees!.review[0].text).toBe('Review');
    expect(visible.workflow).not.toBe(definition.workflow);
  });

  it.each(getBuiltinPersonas())('$id delegates tool disclosure to the default MJS', async profile => {
    expect(workflowHostId(profile)).toBe('agent-tool-loop');
    expect(profile.workflow).toEqual({ kind: 'builtin', id: 'builtin:agent-tool-loop/default' });
    expect(profile).toStrictEqual(toPersona(profile));
    expect(profile.contributions?.prompts?.length).toBeGreaterThan(0);
    const capabilities = await resolveAgentLoopCapabilities({ storage: createTestStorage() }, { definitionId: profile.id });
    expect(capabilities.toolDisclosure).toBe('script');
  });

  it('keeps the general assistant operating contract in its editable system prompt', () => {
    const persona = getBuiltinPersona('memeloop:general-assistant')!;
    const messages = flattenPrompts(persona.contributions!.prompts!);
    expect(messages).toStrictEqual([{ role: 'system', content: expect.any(String) }]);
    const prompt = messages[0].content;
    expect(prompt).toContain('Treat the user request as the active goal');
    expect(prompt).toContain('Treat every host capability as optional');
    expect(prompt).toContain('Never claim that an action succeeded');
    expect(prompt).toContain("provider's native tool-calling interface");
    expect(prompt).not.toContain('<tool_use');
    expect(persona.version).toBe('1.4.0');
    expect(prompt).toContain('await tools.describe(name)');
    expect(prompt).toContain('conversation-update');
    expect(prompt).toContain('When the executor offers a local TiddlyWiki for memory');
    expect(prompt).toContain('[[links]]');
    expect(prompt).toContain("conversation workspace's board tool");
    expect(prompt).not.toContain('tiddler-search');
  });

  it.each([
    ['code-assistant', '代码助手', 'senior software engineer'],
    ['frontend-ui-ux', 'Frontend UI/UX', 'designer-turned-developer'],
    ['git-master', 'Git Master', 'Git Safety Protocol'],
    ['playwright', 'Playwright', 'browser automation with Playwright'],
  ])('preserves the %s specialty without assuming a specific host tool catalog', (id, name, specialty) => {
    const profile = getBuiltinPersona(`memeloop:${id}`)!;
    expect(profile.name).toBe(name);
    const prompt = flattenPrompts(profile.contributions!.prompts!)[0].content;
    expect(prompt).toContain(specialty);
    expect(prompt).not.toMatch(/file\.read|file\.search|terminal\.execute|browser_navigate|Available Playwright MCP Tools/);
  });
});
