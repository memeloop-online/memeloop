import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createTestStorage } from '../../__tests__/testStorage.js';
import { buildLlmMessages } from '../../loopAPI/agent-tool-loop/modelMessages.js';
import { LoopRegistryImpl } from '../../loopAPI/registry.js';
import { defineTool } from '../../tools/defineTool.js';
import type { PromptConcatTool } from '../../tools/types.js';
import type { WorkflowContext } from '../../types.js';
import { collectPromptSourcePaths, compilePromptTemplate, findPromptById, flattenPrompts, promptConcatStream } from '../promptConcat.js';

describe('promptConcat', () => {
  it('keeps a disabled alias out of guides and both catalogs without dropping its siblings', async () => {
    const promptPlugins = new Map<string, PromptConcatTool>();
    const source = {
      contributions: {
        prompts: [{ id: 'guide', text: 'Notes:' }],
        promptTrees: { rules: [{ id: 'rule', text: 'Be concise.' }] },
      },
      toolPolicy: { options: { notes: { notesParam: { limit: 2 } } }, disabledTools: ['write-note'] },
      workflowInputs: { title: 'Home' },
    };
    const seen: unknown[] = [];
    defineTool({
      toolId: 'notes',
      displayName: 'Notes',
      description: 'Read and write notes',
      configSchema: z.object({ limit: z.number() }),
      llmToolSchemas: {
        readNote: z.object({}).meta({ title: 'readNote' }),
        writeNote: z.object({}).meta({ title: 'writeNote' }),
      },
      onProcessPrompts(ctx) {
        seen.push(ctx.config, ctx.toolConfig, ctx.workflowInputs, ctx.toolPolicy);
        ctx.injectToolList({ targetId: 'guide', position: 'child' });
        for (const name of ['readNote', 'writeNote']) {
          ctx.registerModelTool({ name, inputSchema: { type: 'object' } }, { scriptCallable: true });
        }
      },
    }, { pluginRegistry: promptPlugins });
    const compiled = await compilePromptTemplate(source, [], {
      storage: createTestStorage(),
      tools: { registerTool: () => {}, getTool: () => undefined, listTools: () => [] },
      promptPlugins,
      workflowCapabilities: { promptTemplate: ['persona', 'persona:rules', 'toolGuides'] },
    });
    expect(seen).toEqual([{ limit: 2 }, { id: 'notes', toolId: 'notes', notesParam: { limit: 2 } }, source.workflowInputs, source.toolPolicy]);
    expect(source.toolPolicy.options.notes).toStrictEqual({ notesParam: { limit: 2 } });
    expect(compiled.modelTools.map(tool => tool.name)).toEqual(['readNote']);
    expect([...compiled.scriptTools]).toEqual(['readNote']);
    expect(compiled.flatPrompts[0].content).toContain('readNote');
    expect(compiled.flatPrompts[0].content).not.toContain('writeNote');
    expect(compiled.flatPrompts[1].content).toBe('Be concise.');
    expect(compiled.provenance[0].inlineSources?.[0].fieldPaths).toEqual(['toolPolicy', 'options', 'notes']);
    expect(compiled.provenance[1].promptPath?.[0].fieldPaths).toEqual(['promptTrees', 'rules', 'rule']);
    expect(source.contributions.prompts[0]).not.toHaveProperty('children');
  });

  it('keeps inline contributions separate from message ancestry without changing text or order', async () => {
    const compiled = await compilePromptTemplate(
      {
        contributions: {
          prompts: [{
            id: 'root',
            role: 'system',
            text: 'A',
            children: [
              { id: 'group', children: [{ id: 'one', text: 'B', source: ['toolPolicy', 'options', 'one'] }] },
              { id: 'skip', enabled: false, text: 'hidden' },
              { id: 'container', children: [{ id: 'other', role: 'user', text: 'D' }] },
              { id: 'two', text: 'C', source: [] },
            ],
          }],
        },
      },
      [],
      {} as WorkflowContext,
    );
    expect(compiled.flatPrompts).toEqual([{ role: 'system', content: 'ABC' }, { role: 'user', content: 'D' }]);
    expect(compiled.provenance[0]).toEqual({
      source: 'prompt',
      promptPath: [{ id: 'root', fieldPaths: ['prompts', 'root'] }],
      inlineSources: [
        { id: 'group', depth: 1, fieldPaths: ['prompts', 'root', 'group'] },
        { id: 'one', depth: 2, fieldPaths: ['toolPolicy', 'options', 'one'] },
        { id: 'two', depth: 1, fieldPaths: [] },
      ],
    });
    expect(compiled.provenance[1].promptPath?.map(node => node.id)).toEqual(['root', 'container', 'other']);
    expect(compiled.provenance[1]).not.toHaveProperty('inlineSources');
  });

  it.each(['small', '界'.repeat(1_000)])('bounds inline metadata independently of message content', async caption => {
    const children = Array.from({ length: 100 }, (_, index) => ({ id: String(index), caption, text: 'X', source: [] }));
    const compiled = await compilePromptTemplate(
      {
        contributions: { prompts: [{ id: 'parent', children }] },
      },
      [],
      {} as WorkflowContext,
    );
    const { inlineSources = [], omittedInlineSources } = compiled.provenance[0];
    expect(inlineSources.length).toBe(caption === 'small' ? 32 : 0);
    expect(omittedInlineSources).toBe(100 - inlineSources.length);
    expect(compiled.flatPrompts).toEqual([{ role: 'system', content: 'X'.repeat(100) }]);
  });

  it('collectPromptSourcePaths and findPromptById handle nested prompts', () => {
    const prompts: any[] = [{ id: 'a', children: [{ id: 'b' }] }, { id: 'c' }];
    const paths = collectPromptSourcePaths(prompts);
    expect(paths.a).toBe('contributions.prompts.0');
    expect(paths.b).toBe('contributions.prompts.0.children.0');
    expect(findPromptById(prompts, 'b')?.prompt.id).toBe('b');
    expect(findPromptById(prompts, 'missing')).toBeUndefined();
  });

  it('flattenPrompts skips disabled and merges roleless children', () => {
    const flat = flattenPrompts([
      { role: 'system', text: 'S', children: [{ text: '1' }, { role: 'assistant', text: 'A1' }] },
      { role: 'user', text: 'U', enabled: false },
    ] as any);
    expect(flat).toEqual([
      { role: 'system', content: 'S1' },
      { role: 'assistant', content: 'A1' },
    ]);
  });

  it('promptConcatStream appends user text and attachment variants', async () => {
    const baseConfig: any = {
      contributions: { prompts: [{ id: 'system', role: 'system', text: 'sys' }] },
    };
    const ctx: any = { tools: { getPromptPlugins: () => new Map() } };

    const run1 = promptConcatStream(baseConfig, [{ role: 'user', content: 'hello' } as any], ctx);
    const s1 = (await run1.next()).value;
    expect(s1.flatPrompts.at(-1)).toEqual({ role: 'user', content: 'hello' });

    const msgWithPath = [
      { role: 'user', content: 'img', metadata: { file: { path: '/tmp/a.png' } } },
    ] as any;
    const run2 = promptConcatStream(baseConfig, msgWithPath, ctx);
    const s2 = (await run2.next()).value;
    expect(String(s2.flatPrompts.at(-1)?.content)).toContain('[attached path: /tmp/a.png]');

    const run3 = promptConcatStream(baseConfig, msgWithPath, ctx, {
      readAttachmentFile: async () => new Uint8Array([1, 2, 3]),
    });
    const s3 = (await run3.next()).value;
    expect(Array.isArray(s3.flatPrompts.at(-1)?.content)).toBe(true);
    expect((s3.flatPrompts.at(-1) as any).content[0].type).toBe('image');

    const run4 = promptConcatStream(baseConfig, msgWithPath, ctx, {
      readAttachmentFile: async () => {
        throw new Error('read-failed');
      },
    });
    const s4 = (await run4.next()).value;
    // readAttachmentFile failed => should not append attachment payload branch
    expect((s4.flatPrompts.at(-1) as any).content).not.toEqual(expect.any(Array));
  });

  it('gives ToolDefinition injection a mutable copy of a frozen profile prompt tree', async () => {
    const registry = new LoopRegistryImpl();
    registry.registerProfile({
      id: 'profile:frozen-prompts',
      name: 'Frozen prompts',
      description: '',
      contributions: {
        prompts: [{ id: 'frozen-target', role: 'system', text: 'base:' }],
      },
      toolPolicy: { options: { 'test-injector': { 'test-injectorParam': {} } } },
    });
    const profile = registry.getProfile('profile:frozen-prompts')!;
    expect(Object.isFrozen(profile.contributions?.prompts)).toBe(true);
    expect(Object.isFrozen(profile.contributions?.prompts?.[0])).toBe(true);

    const promptPlugins = new Map<string, PromptConcatTool>();
    defineTool({
      toolId: 'test-injector',
      displayName: 'Test injector',
      description: 'Injects a prompt child',
      configSchema: z.object({}),
      async onProcessPrompts(context) {
        context.injectContent({
          targetId: 'frozen-target',
          position: 'child',
          content: 'injected',
        });
      },
    }, { pluginRegistry: promptPlugins });
    const context: WorkflowContext = {
      storage: createTestStorage(),
      llmProvider: {
        name: 'unused',
        chat: async () => ({ type: 'finish', finishReason: 'stop' }),
      },
      tools: { registerTool: () => {}, getTool: () => undefined, listTools: () => [] },
      promptPlugins,
      syncAdapters: [],
      network: { start: async () => undefined, stop: async () => undefined },
    };

    const messages = await buildLlmMessages(
      context,
      profile,
      [],
    );

    expect(messages.map(message => message.content)).toEqual(['base:injected']);
    expect(profile.contributions?.prompts?.[0]?.children).toBeUndefined();
  });
});
