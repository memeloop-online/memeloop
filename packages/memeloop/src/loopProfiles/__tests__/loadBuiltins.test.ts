import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

import { createTestStorage } from '../../__tests__/testStorage.js';
import { buildLlmMessages } from '../../loopAPI/agent-tool-loop/modelMessages.js';
import { registerBuiltinPromptPlugins } from '../../promptUtilities/builtinPromptPlugins.js';
import type { AgentFrameworkContext } from '../../types.js';
import { builtinProfileSources } from '../builtinProfileSources.js';
import { getBuiltinLoopProfile, getBuiltinLoopProfiles } from '../loadBuiltins.js';

describe('getBuiltinLoopProfiles', () => {
  it('loads each embedded template once in the public profile order', () => {
    const ids = getBuiltinLoopProfiles().map(profile => profile.id);
    expect(ids).toEqual([
      'memeloop:general-assistant',
      'memeloop:code-assistant',
      'memeloop:frontend-ui-ux',
      'memeloop:git-master',
      'memeloop:playwright',
    ]);
    expect(Object.keys(builtinProfileSources).map(name => `memeloop:${name}`).sort()).toEqual(ids.sort());
  });

  it.each(Object.entries(builtinProfileSources))('loads %s from JSON and derives its full legacy string', async (name, source) => {
    const template: unknown = JSON.parse(await readFile(new URL(`../${name}.json`, import.meta.url), 'utf8'));
    expect(template).not.toHaveProperty('systemPrompt');
    expect(JSON.parse(source)).toStrictEqual(template);

    const profile = getBuiltinLoopProfile(`memeloop:${name}`)!;
    const { systemPrompt, ...configured } = profile;
    expect(configured).toStrictEqual(template);
    const system = profile.agentFrameworkConfig!.prompts.find(prompt => prompt.id === 'builtin-system')!;
    expect(system.role).toBe('system');
    expect(system.text).toBeTruthy();
    expect(systemPrompt).toBe(system.text);
  });

  it('uses the full template and respects edits, disabling and clearing even with a stale legacy string', async () => {
    const context: AgentFrameworkContext = {
      storage: createTestStorage(),
      tools: { registerTool: () => {}, getTool: () => undefined, listTools: () => [] },
      promptPlugins: new Map(),
    };
    registerBuiltinPromptPlugins(context.promptPlugins!);
    const profile = getBuiltinLoopProfile('memeloop:code-assistant')!;
    const original = structuredClone(profile);
    const definition = { ...profile, systemPrompt: profile.systemPrompt!, tools: profile.tools!, version: profile.version! };
    const { prompts } = definition.agentFrameworkConfig!;
    const messages = () => buildLlmMessages(context, definition, []);

    expect(await messages()).toEqual([{ role: 'system', content: prompts[0].text }]);
    definition.systemPrompt = 'stale host value';
    prompts[0].text = 'Edited instructions';
    expect(await messages()).toEqual([{ role: 'system', content: 'Edited instructions' }]);
    prompts[0].enabled = false;
    expect(await messages()).toEqual([]);
    prompts.length = 0;
    expect(await messages()).toEqual([]);
    expect(getBuiltinLoopProfile(profile.id)).toStrictEqual(original);
  });
});
