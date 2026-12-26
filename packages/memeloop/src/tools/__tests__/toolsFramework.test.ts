import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { defineTool } from '../defineTool.js';
import { createWorkflowHooks, createHooksWithPlugins, runProcessPromptsHooks, runResponseCompleteHooks } from '../pluginRegistry.js';
import { ToolSchemaRegistry } from '../schemaRegistry.js';
import type { PromptConcatTool } from '../types.js';
import type { DefineToolWorkflowContext } from '../types.js';

describe('tools framework', () => {
  it('registers tool parameter schema', () => {
    const schemas = new ToolSchemaRegistry();
    schemas.registerToolParameterSchema('demo', { type: 'object' }, { displayName: 'Demo', description: 'Demo tool' });
    expect(schemas.getToolParameterSchema('demo')).toEqual({ type: 'object' });
  });

  it('does not let a stale owner delete a later host schema', () => {
    const schemas = new ToolSchemaRegistry();
    const dispose = schemas.registerOwnedToolParameterSchema('owned-schema', { type: 'object' });
    schemas.registerToolParameterSchema('owned-schema', { type: 'string' });

    expect(dispose()).toBe(false);
    expect(schemas.getToolParameterSchema('owned-schema')).toEqual({ type: 'string' });
  });

  it('allows defining and registering a tool', async () => {
    const promptPlugins = new Map<string, PromptConcatTool>();
    const configSchema = z.object({});
    const def = defineTool({
      toolId: 'test-tool',
      displayName: 'Test Tool',
      description: 'A test tool',
      configSchema,
      async onProcessPrompts(ctx) {
        (ctx.prompts as { id: string }[]).push({ id: 'injected' });
      },
    }, { pluginRegistry: promptPlugins });

    expect(def.toolId).toBe('test-tool');
    expect(promptPlugins.has('test-tool')).toBe(true);

    const hooks = createWorkflowHooks();
    const tool = promptPlugins.get('test-tool');
    if (tool) tool(hooks);

    const result = await runProcessPromptsHooks(hooks, {
      prompts: [],
      messages: [],
      toolConfig: {
        toolId: 'test-tool',
        id: 'plugin-1',
        'test-toolParam': {},
      },
      workflowContext: {} as DefineToolWorkflowContext,
    });

    expect(result.prompts).toHaveLength(1);
  });

  it('onResponseComplete yieldToHuman mutates shared payload.actions', async () => {
    const promptPlugins = new Map<string, PromptConcatTool>();
    const configSchema = z.object({ flag: z.boolean().optional() });
    defineTool({
      toolId: 'yield-tool',
      displayName: 'Yield Tool',
      description: 'Sets yield',
      configSchema,
      async onResponseComplete(ctx) {
        ctx.yieldToHuman();
      },
    }, { pluginRegistry: promptPlugins });

    const { hooks } = await createHooksWithPlugins({
      options: { 'yield-tool': { 'yield-toolParam': { flag: true } } },
    }, { pluginRegistry: promptPlugins });

    const persist = vi.fn().mockResolvedValue(undefined);
    const payload = {
      workflowContext: {
        persistAgentMessage: persist,
        agent: { id: 'agent-1', messages: [] },
      } as unknown as DefineToolWorkflowContext,
      response: { status: 'done' as const, content: 'ok' },
      toolCalls: [],
      isParallel: false,
      toolPolicy: {
        options: { 'yield-tool': { 'yield-toolParam': { flag: true } } },
      },
      requestId: undefined,
      actions: {} as { yieldNextRoundTo?: 'human' | 'self' },
    };

    await runResponseCompleteHooks(hooks, payload);
    expect(payload.actions.yieldNextRoundTo).toBe('human');
  });
});
