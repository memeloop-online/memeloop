import { describe, expect, it, vi } from 'vitest';

import { getBuiltinToolPlugins } from '../../loopAPI/plugins/builtinToolsPlugin.js';
import { RuntimeToolRegistry } from '../runtimeToolRegistry.js';
import { ToolSchemaRegistry } from '../schemaRegistry.js';

describe('runtime script capabilities', () => {
  it('opts in real image plugins only while their host capability and owned registration exist', () => {
    const host = { registerTool: vi.fn(), getTool: () => undefined, listTools: () => [] };
    const registry = new RuntimeToolRegistry(host, new Map(), new ToolSchemaRegistry());
    const context = {
      storage: {},
      llmProvider: { name: 'test', chat: vi.fn() },
      tools: registry,
      toolRegistry: registry,
      syncAdapters: [],
      network: { start: vi.fn(), stop: vi.fn() },
      imageTools: { generateImage: vi.fn(), updateAvatar: vi.fn() },
    };
    for (const [pluginId, toolId] of [['builtin:generate-image', 'image-generate'], ['builtin:update-avatar', 'conversation-set-avatar']]) {
      const plugin = getBuiltinToolPlugins().find(item => item.id === pluginId)!;
      const dispose = plugin.install!(context);
      expect(registry.getToolParameterSchema(toolId)).toBeDefined();
      expect(registry.canCallFromScript(toolId)).toBe(true);
      if (typeof dispose === 'function') dispose();
      expect(registry.canCallFromScript(toolId)).toBe(false);
    }
  });

  it('delegates native schema IDs and argument policy to the host without granting shadowed tools access', () => {
    const access = vi.fn((id: string, args?: Record<string, unknown>) => id === 'wiki-operation' && args?.operation !== 'invokeActionString');
    const host = { registerTool: vi.fn(), getTool: () => undefined, listTools: () => [], canCallFromScript: access };
    const registry = new RuntimeToolRegistry(host, new Map(), new ToolSchemaRegistry());
    expect(registry.canCallFromScript('wiki-operation', { operation: 'write' })).toBe(true);
    expect(access).toHaveBeenLastCalledWith('wiki-operation', { operation: 'write' });
    expect(registry.canCallFromScript('wiki-operation', { operation: 'invokeActionString' })).toBe(false);
    const unregister = registry.registerOwnedTool('wiki-operation', () => undefined);
    expect(registry.canCallFromScript('wiki-operation')).toBe(false);
    registry.setToolScriptAccess('wiki-operation', true);
    expect(registry.canCallFromScript('wiki-operation')).toBe(true);
    unregister();
    expect(registry.canCallFromScript('wiki-operation')).toBe(true);
    registry.registerTool('wiki-operation', () => undefined);
    expect(registry.canCallFromScript('wiki-operation')).toBe(false);
  });
});

it('binds metadata and script grants to the current local registration only', () => {
  const host = { registerTool: vi.fn(), getTool: () => undefined, listTools: () => [] };
  const registry = new RuntimeToolRegistry(host, new Map(), new ToolSchemaRegistry());
  const tool = { name: 'echo', description: 'Old', parameters: {}, execute: () => 1 };
  const dispose = registry.registerOwnedTool(tool);
  registry.setToolScriptAccess('echo', true);
  registry.replaceTool({ ...tool, description: 'New' });
  expect(dispose()).toBe(false);
  expect(registry.canCallFromScript('echo')).toBe(false);
  expect(registry.getToolMetadata('echo')?.description).toBe('New');
  registry.dispose();
  expect(registry.getToolMetadata('echo')).toBeUndefined();
});
