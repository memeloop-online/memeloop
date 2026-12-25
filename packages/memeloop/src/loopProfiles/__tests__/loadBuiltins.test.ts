import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

import { createTestStorage } from '../../__tests__/testStorage.js';
import { buildLlmMessages } from '../../loopAPI/agent-tool-loop/modelMessages.js';
import { compilePromptTemplate, findPromptById, flattenPrompts } from '../../promptUtilities/promptConcat.js';
import type { PromptNode } from '../../promptUtilities/types.js';
import type { AgentFrameworkContext } from '../../types.js';
import { builtinProfileSources } from '../builtinProfileSources.js';
import { getBuiltinLoopProfile, getBuiltinLoopProfiles, getBuiltinPersonas } from '../loadBuiltins.js';

function createContext(): AgentFrameworkContext {
  return {
    storage: createTestStorage(),
    tools: { registerTool: () => {}, getTool: () => undefined, listTools: () => [] },
    promptPlugins: new Map(),
  };
}

function loadDefinition(id: string) {
  const profile = getBuiltinLoopProfile(id)!;
  return { ...profile, systemPrompt: profile.systemPrompt!, tools: profile.tools ?? [], version: profile.version! };
}

// SHA-256 of the original single system message's UTF-8 text, before splitting it into nodes.
const originalPromptHashes = {
  'memeloop:general-assistant': '2165f55d93758a0c6ed6f40e830bfa2b09369d4581c9b022219bed85ededc50f',
  'memeloop:code-assistant': '17b0da00e7043ba35d248536add06824ed834e8e20d0959317e184c1897c1c48',
  'memeloop:frontend-ui-ux': 'f6c34a37f0889f7da7f993146bfa9e7db4b28c83a83a1b597283d37fb35fcfe5',
  'memeloop:git-master': 'ecb787a8b0bd94cc9d255c0920a2f6fd4a21295cd378de0b501c43694f09bd03',
  'memeloop:playwright': '3a9ac7234d390d83c60f900c1bb165e47ae8ac82144770fbe24e269411ead499',
};

describe('getBuiltinLoopProfiles', () => {
  it.each(Object.entries(originalPromptHashes))('preserves the exact system message sent for %s', async (id, hash) => {
    const definition = loadDefinition(id);
    const messages = await buildLlmMessages(createContext(), definition, []);
    expect(messages).toStrictEqual([{ role: 'system', content: definition.systemPrompt }]);
    expect(createHash('sha256').update(definition.systemPrompt, 'utf8').digest('hex')).toBe(hash);
  });

  it('loads each embedded template once in the public profile order', () => {
    const ids = getBuiltinPersonas().map(persona => persona.id);
    expect(ids).toEqual([
      'memeloop:general-assistant',
      'memeloop:code-assistant',
      'memeloop:frontend-ui-ux',
      'memeloop:git-master',
      'memeloop:playwright',
    ]);
    expect(getBuiltinLoopProfiles().map(profile => profile.id)).toEqual(ids);
    expect(Object.keys(builtinProfileSources).map(name => `memeloop:${name}`).sort()).toEqual([...ids].sort());
    expect(getBuiltinLoopProfile('memeloop:unknown')).toBeUndefined();
    expect(getBuiltinLoopProfile('general-assistant')).toBeUndefined();
  });

  it.each(Object.entries(builtinProfileSources))('loads %s from JSON and derives its full legacy string', async (name, source) => {
    const template: unknown = JSON.parse(await readFile(new URL(`../${name}.json`, import.meta.url), 'utf8'));
    expect(JSON.parse(source)).toStrictEqual(template);

    const persona = getBuiltinPersonas().find(item => item.id === `memeloop:${name}`)!;
    expect(persona).toStrictEqual(template);
    expect(Object.keys(persona).sort()).toEqual(['contributions', 'description', 'id', 'name', 'scriptReference', 'version']);
    const { contributions, ...common } = persona;
    expect(Object.keys(contributions)).toEqual(['prompts']);
    const { systemPrompt, ...profile } = getBuiltinLoopProfile(persona.id)!;
    expect(profile).toStrictEqual({
      ...common,
      loopId: 'agent-tool-loop',
      agentFrameworkConfig: { prompts: contributions.prompts, plugins: [] },
    });
    expect(flattenPrompts(contributions.prompts!)).toStrictEqual([{ role: 'system', content: systemPrompt }]);
  });

  it.each(getBuiltinPersonas())('$id has one message with addressable sections and inline rules', persona => {
    const prompts = persona.contributions.prompts!;
    expect(prompts).toHaveLength(1);
    const [root] = prompts;
    expect(root).toMatchObject({ id: 'builtin-system', role: 'system' });
    expect(root.children?.some(child => child.children?.length)).toBe(true);
    const ids = new Set<string>();
    function checkNode(node: PromptNode) {
      expect(node.id).toMatch(/^[a-z][a-z-]+$/);
      expect(ids.has(node.id)).toBe(false);
      ids.add(node.id);
      expect(node.caption?.trim()).toBeTruthy();
      if (node !== root) expect(node.role).toBeUndefined();
      if (!node.children?.length) expect(node.text?.trim()).toBeTruthy();
      node.children?.forEach(checkNode);
    }
    checkNode(root);
  });

  it('applies leaf and root edits without falling back to a stale legacy string', async () => {
    const context = createContext();
    const definition = loadDefinition('memeloop:code-assistant');
    const original = structuredClone(definition);
    const { prompts } = definition.agentFrameworkConfig!;
    const messages = () => buildLlmMessages(context, definition, []);

    definition.systemPrompt = 'stale host value';
    const scope = findPromptById(prompts, 'code-edit-scope')!.prompt;
    scope.text = ' Limit edits to tests.';
    const edited = original.systemPrompt.replace(' Prefer small, safe edits.', scope.text);
    expect(await messages()).toStrictEqual([{ role: 'system', content: edited }]);
    prompts[0].text = 'Project rules:\n';
    expect(await messages()).toStrictEqual([{ role: 'system', content: `Project rules:\n${edited}` }]);
    prompts[0].enabled = false;
    expect(await messages()).toStrictEqual([]);
    prompts.length = 0;
    expect(await messages()).toStrictEqual([]);
    expect(loadDefinition(definition.id)).toStrictEqual(original);
  });

  it('disables a single condition or its entire parent rule without changing neighboring rules', async () => {
    const definition = loadDefinition('memeloop:git-master');
    const { prompts } = definition.agentFrameworkConfig!;
    const original = definition.systemPrompt;
    const messages = () => buildLlmMessages(createContext(), definition, []);
    const condition = findPromptById(prompts, 'git-amend-ownership')!.prompt;
    condition.enabled = false;
    expect(await messages()).toStrictEqual([{
      role: 'system',
      content: original.replace('\n  (2) HEAD commit was created by you in this conversation', ''),
    }]);
    const amend = findPromptById(prompts, 'git-amend')!.prompt;
    amend.enabled = false;
    condition.enabled = true;
    const before = original.slice(0, original.indexOf('\n- Avoid git commit --amend.'));
    const after = original.slice(original.indexOf('\n- If commit FAILED'));
    expect(await messages()).toStrictEqual([{ role: 'system', content: before + after }]);
    amend.enabled = true;
    expect(await messages()).toStrictEqual([{ role: 'system', content: original }]);
  });

  it('moves a rule to another section, tracks its new scope and deletes it independently', async () => {
    const persona = getBuiltinPersonas().find(item => item.id === 'memeloop:playwright')!;
    const prompts = persona.contributions.prompts!;
    const original = getBuiltinLoopProfile(persona.id)!.systemPrompt!;
    const { prompt, parent, index } = findPromptById(prompts, 'playwright-debugging')!;
    const automation = findPromptById(prompts, 'playwright-automation')!.prompt;
    parent.splice(index, 1);
    automation.children!.unshift(prompt);
    const withoutRule = original.replace('\n- Take screenshots at key steps for debugging', '');
    const moved = await compilePromptTemplate(persona, [], createContext());
    expect(moved.flatPrompts).toStrictEqual([{
      role: 'system',
      content: withoutRule.replace('Browser Automation:', `Browser Automation:${prompt.text}`),
    }]);
    expect(moved.provenance[0].inlineSources).toContainEqual({
      id: 'playwright-debugging',
      caption: prompt.caption,
      depth: 2,
      fieldPaths: ['prompts', 'builtin-system', 'playwright-automation', 'playwright-debugging'],
    });
    automation.children!.shift();
    expect(flattenPrompts(prompts)).toStrictEqual([{ role: 'system', content: withoutRule }]);
    expect(getBuiltinLoopProfile(persona.id)!.systemPrompt).toBe(original);
  });

  it('isolates identical node IDs in the default tree and a workflow-selected prompt slot', async () => {
    const persona = getBuiltinPersonas().find(item => item.id === 'memeloop:code-assistant')!;
    const original = getBuiltinLoopProfile(persona.id)!.systemPrompt!;
    const review = structuredClone(persona.contributions.prompts!);
    persona.contributions.promptTrees = { review };
    findPromptById(review, 'code-changes')!.prompt.enabled = false;
    const reviewText = original.replace(
      ' Prefer small, safe edits. Search and read the relevant files before changing code, then run appropriate builds and tests.',
      '',
    );
    const context = createContext();
    const compile = () => compilePromptTemplate(persona, [], context);
    expect((await compile()).flatPrompts).toStrictEqual([{ role: 'system', content: original }]);
    context.workflowCapabilities = { promptTemplate: ['persona:review', 'profile'] };
    const selected = await compile();
    expect(selected.flatPrompts).toStrictEqual([
      { role: 'system', content: reviewText },
      { role: 'system', content: original },
    ]);
    expect(selected.provenance.map(entry => entry.promptPath?.[0].fieldPaths)).toStrictEqual([
      ['promptTrees', 'review', 'builtin-system'],
      ['prompts', 'builtin-system'],
    ]);
  });
});
