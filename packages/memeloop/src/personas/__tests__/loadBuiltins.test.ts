import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

import { createTestStorage } from '../../__tests__/testStorage.js';
import { buildLlmMessages } from '../../loopAPI/agent-tool-loop/modelMessages.js';
import { compilePromptTemplate, findPromptById, flattenPrompts } from '../../promptUtilities/promptConcat.js';
import type { PromptNode } from '../../promptUtilities/types.js';
import type { WorkflowContext } from '../../types.js';
import { builtinPersonaSources } from '../builtinPersonaSources.js';
import { getBuiltinPersona, getBuiltinPersonas } from '../loadBuiltins.js';

function createContext(): WorkflowContext {
  return {
    storage: createTestStorage(),
    tools: { registerTool: () => {}, getTool: () => undefined, listTools: () => [] },
    promptPlugins: new Map(),
  };
}

function systemText(prompts: PromptNode[]): string {
  const messages = flattenPrompts(prompts);
  expect(messages).toStrictEqual([{ role: 'system', content: expect.any(String) }]);
  const { content } = messages[0];
  if (typeof content !== 'string') throw new TypeError('Expected a text system message');
  return content;
}

// Only the stable system prefix is fingerprinted. Conditional workflow trees must not leak into it.
const originalPromptHashes = {
  'memeloop:general-assistant': '66314097dc42eef00d8dd346443f4fe0352433d00a460f89c447aa984fe92fc5',
  'memeloop:code-assistant': '574939109828526e95c55f3f2de3175ec61595b30dbcb1b1a880d77e544c32de',
  'memeloop:frontend-ui-ux': 'f6c34a37f0889f7da7f993146bfa9e7db4b28c83a83a1b597283d37fb35fcfe5',
  'memeloop:git-master': 'ecb787a8b0bd94cc9d255c0920a2f6fd4a21295cd378de0b501c43694f09bd03',
  'memeloop:playwright': '72c553e8cdfbb8e41c032c9561bc6fd7f9e8c2fe16871b18f8a81e751660d268',
};

describe('getBuiltinPersonas', () => {
  it.each(Object.entries(originalPromptHashes))('preserves the exact system message sent for %s', async (id, hash) => {
    const definition = getBuiltinPersona(id)!;
    const messages = await buildLlmMessages(createContext(), definition, []);
    const content = systemText(definition.contributions!.prompts!);
    expect(messages).toStrictEqual([{ role: 'system', content }]);
    expect(createHash('sha256').update(content, 'utf8').digest('hex')).toBe(hash);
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
    expect(ids.map(getBuiltinPersona)).toStrictEqual(getBuiltinPersonas());
    expect(Object.keys(builtinPersonaSources).map(name => `memeloop:${name}`).sort()).toEqual([...ids].sort());
    expect(getBuiltinPersona('memeloop:unknown')).toBeUndefined();
    expect(getBuiltinPersona('general-assistant')).toBeUndefined();
  });

  it.each(Object.entries(builtinPersonaSources))('loads %s as the exact portable JSON template', async (name, source) => {
    const template: unknown = JSON.parse(await readFile(new URL(`../${name}.json`, import.meta.url), 'utf8'));
    expect(JSON.parse(source)).toStrictEqual(template);

    const persona = getBuiltinPersonas().find(item => item.id === `memeloop:${name}`)!;
    expect(persona).toStrictEqual(template);
    expect(Object.keys(persona).sort()).toEqual(['contributions', 'description', 'id', 'name', 'version', 'workflow']);
    if (name === 'general-assistant') {
      expect(Object.keys(persona.contributions!.promptTrees!).sort()).toEqual(['afterContextReset', 'beforeContextReset', 'compaction']);
    } else expect(Object.keys(persona.contributions!)).toEqual(['prompts']);
    const single = getBuiltinPersona(persona.id)!;
    expect(single).toStrictEqual(template);
    expect(single.contributions!.prompts).not.toBe(persona.contributions!.prompts);
    expect(flattenPrompts(single.contributions!.prompts!)).toStrictEqual([{ role: 'system', content: expect.any(String) }]);
  });

  it.each(getBuiltinPersonas())('$id has one message with addressable sections and inline rules', persona => {
    const prompts = persona.contributions!.prompts!;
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

  it('applies leaf and root edits, including explicitly clearing the entire prompt', async () => {
    const context = createContext();
    const definition = getBuiltinPersona('memeloop:code-assistant')!;
    const original = structuredClone(definition);
    const prompts = definition.contributions!.prompts!;
    const messages = () => buildLlmMessages(context, definition, []);

    const scope = findPromptById(prompts, 'code-edit-scope')!.prompt;
    scope.text = ' Limit edits to tests.';
    const edited = systemText(original.contributions!.prompts!).replace(' Prefer small, safe edits.', scope.text);
    expect(await messages()).toStrictEqual([{ role: 'system', content: edited }]);
    prompts[0].text = 'Project rules:\n';
    expect(await messages()).toStrictEqual([{ role: 'system', content: `Project rules:\n${edited}` }]);
    prompts[0].enabled = false;
    expect(await messages()).toStrictEqual([]);
    prompts.length = 0;
    expect(await messages()).toStrictEqual([]);
    expect(getBuiltinPersona(definition.id)).toStrictEqual(original);
  });

  it('disables a single condition or its entire parent rule without changing neighboring rules', async () => {
    const definition = getBuiltinPersona('memeloop:git-master')!;
    const prompts = definition.contributions!.prompts!;
    const original = systemText(prompts);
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
    const prompts = persona.contributions!.prompts!;
    const original = systemText(prompts);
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
    expect(systemText(getBuiltinPersona(persona.id)!.contributions!.prompts!)).toBe(original);
  });

  it('isolates identical node IDs in the default tree and a workflow-selected prompt slot', async () => {
    const persona = getBuiltinPersonas().find(item => item.id === 'memeloop:code-assistant')!;
    const original = systemText(persona.contributions!.prompts!);
    const review = structuredClone(persona.contributions!.prompts!);
    persona.contributions!.promptTrees = { review };
    findPromptById(review, 'code-changes')!.prompt.enabled = false;
    const reviewText = original.replace(
      ' Prefer small, safe edits. Search and read the relevant files before changing code, then run appropriate builds and tests.',
      '',
    );
    const context = createContext();
    const compile = () => compilePromptTemplate(persona, [], context);
    expect((await compile()).flatPrompts).toStrictEqual([{ role: 'system', content: original }]);
    context.workflowCapabilities = { promptTemplate: ['persona:review', 'persona'] };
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
