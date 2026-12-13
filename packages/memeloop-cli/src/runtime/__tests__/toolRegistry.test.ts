import { createManagedToolDescriptors } from 'memeloop';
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

  it('never advertises tools outside the effective permission intersection', async () => {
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

    const descriptors = await createManagedToolDescriptors(r, 'permission-node');
    expect(new Set(descriptors.map((descriptor) => descriptor.name))).toEqual(
      new Set(['allowed']),
    );
    expect(descriptors).toHaveLength(1);
    expect(descriptors[0]?.effect).toBe('execute');
  });
});

it('approves the real ordinary file tools without granting shell or replacement tools script access', () => {
  const registry = new ToolRegistry();
  const disposeCore = registerCoreNodeTools(registry);
  const disposeFiles = registerFileTools(registry, undefined, { nodeId: 'node' });
  for (const id of ['read_file', 'write_file', 'edit_file', 'grep', 'glob', ...Object.keys(fileToolSchemas)]) {
    expect(registry.getToolParameterSchema(id)).toBeDefined();
    expect(registry.canCallFromScript(id)).toBe(true);
  }
  expect(registry.canCallFromScript('bash')).toBe(false);
  expect(registry.canCallFromScript('lsp')).toBe(false);
  registry.replaceTool('read_file', () => 'replacement');
  expect(registry.canCallFromScript('read_file')).toBe(false);
  disposeFiles();
  expect(registry.canCallFromScript('file.read')).toBe(false);
  disposeCore();
});
