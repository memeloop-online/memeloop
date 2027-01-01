import { describe, expect, it } from 'vitest';
import { fileToolSchemas, registerFileTools } from '../../tools/fileSystem.js';
import { registerCoreNodeTools } from '../../tools/registerCoreNodeTools.js';

import { ToolRegistry } from '../toolRegistry.js';

describe('ToolRegistry', () => {
  it('applies blocklist/allowlist for getTool and listTools', () => {
    const r = new ToolRegistry({ allowlist: ['a'], blocklist: ['b'] });
    r.registerTool('a', () => 'a');
    r.registerTool('b', () => 'b');
    r.registerTool('c', () => 'c');

    // blocklist branch in getTool()
    expect(r.getTool('b')).toBeUndefined();

    // Catalog visibility must apply both lists, just like getTool().
    expect(r.listTools()).toEqual(['a']);
    expect(r.getTool('c')).toBeUndefined();
  });

  it('filters by allowlist when blocklist is empty', () => {
    const r = new ToolRegistry({ allowlist: ['b', 'c'], blocklist: [] });
    r.registerTool('a', () => 'a');
    r.registerTool('b', () => 'b');
    r.registerTool('c', () => 'c');

    // allowlist branch in getTool()
    expect(r.getTool('a')).toBeUndefined();

    // allowlist branch in listTools()
    expect(r.listTools().sort()).toEqual(['b', 'c']);
  });

  it('never advertises tools outside the effective permission intersection', () => {
    const r = new ToolRegistry({
      allowlist: ['allowed', 'blocked'],
      blocklist: ['blocked'],
    });
    const schema = {
      type: 'object',
      properties: {},
      additionalProperties: false,
    } as const;
    r.registerTool('allowed', () => true, schema);
    r.registerTool('blocked', () => false, schema);
    r.registerTool('unlisted', () => false, schema);

    expect(r.listTools()).toEqual(['allowed']);
    expect(r.getToolEffect('allowed')).toBe('execute');
    expect(r.getToolParameterSchema('allowed')).toBe(schema);
    for (const name of ['blocked', 'unlisted']) {
      r.setToolScriptAccess(name, true);
      expect(r.getTool(name)).toBeUndefined();
      expect(r.canCallFromScript(name)).toBe(false);
    }
  });
});

it('approves the real ordinary file tools without granting shell or replacement tools script access', () => {
  const registry = new ToolRegistry();
  const disposeCore = registerCoreNodeTools(registry);
  const disposeFiles = registerFileTools(registry, undefined, { nodeId: 'node' });
  for (const id of ['read_file', 'write_file', 'edit_file']) {
    expect(registry.hasTool(id)).toBe(false);
    expect(registry.canCallFromScript(id)).toBe(false);
  }
  for (const id of ['file-search', 'file-find', ...Object.keys(fileToolSchemas)]) {
    expect(registry.getToolParameterSchema(id)).toBeDefined();
    expect(registry.canCallFromScript(id)).toBe(true);
  }
  expect(registry.getToolEffect('file-edit')).toBe('update');
  expect(registry.hasTool('bash')).toBe(false);
  expect(registry.canCallFromScript('code-lookup')).toBe(false);
  registry.replaceTool('file-edit', () => 'replacement');
  expect(registry.canCallFromScript('file-edit')).toBe(false);
  disposeFiles();
  expect(registry.canCallFromScript('file-read')).toBe(false);
  expect(registry.hasTool('file-edit')).toBe(true);
  disposeCore();
});

it('denies empty allowlists and gives blocks precedence over explicit grants', () => {
  for (const policy of [{ allowlist: [] }, { allowlist: ['echo'], blocklist: ['echo'] }]) {
    const registry = new ToolRegistry(policy);
    registry.registerTool({ name: 'echo', description: 'Echo', parameters: {}, execute: () => 1 });
    registry.setToolScriptAccess('echo', true);
    expect(registry.listTools()).toEqual([]);
    expect(registry.getTool('echo')).toBeUndefined();
    expect(registry.getToolMetadata('echo')).toBeUndefined();
    expect(registry.canCallFromScript('echo')).toBe(false);
  }
});

it('allows named calls without a list and clears replaced metadata', () => {
  const registry = new ToolRegistry();
  const dispose = registry.registerOwnedTool({ name: 'echo', description: 'Echo', parameters: {}, execute: args => args.value });
  expect((registry.getTool('echo') as (args: object) => unknown)({ value: 5 })).toBe(5);
  expect(registry.getToolMetadata('echo')).toEqual({ displayName: 'echo', description: 'Echo' });
  registry.replaceTool('echo', () => 2);
  expect(dispose()).toBe(false);
  expect(registry.getToolMetadata('echo')).toBeUndefined();
});

it('uses the file-list schema description only for the current registration', () => {
  const registry = new ToolRegistry();
  const schema = fileToolSchemas['file-list'];
  registry.registerTool('file-list', () => [], schema);
  expect(registry.getToolMetadata('file-list')?.description).toBe(schema.description);
  registry.replaceTool('file-list', () => [], { ...schema, description: 'List files' });
  expect(registry.getToolMetadata('file-list')?.description).toBe('List files');
  registry.replaceTool('file-list', () => [], { ...schema, description: '   ' });
  expect(registry.getToolMetadata('file-list')).toBeUndefined();
});
