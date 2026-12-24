import { createManagedToolDescriptors, toolSchemaToJsonSchema } from 'memeloop';
import { describe, expect, it, vi } from 'vitest';

import { ToolRegistry } from '../../runtime/toolRegistry.js';
import { registerNodeEnvironmentTools } from '../registerNodeEnvironmentTools.js';

describe('default Node environment managed-tool catalog', () => {
  it('registers a portable schema for every model-visible host tool', async () => {
    const registry = new ToolRegistry();
    const dispose = registerNodeEnvironmentTools(registry, {
      terminalManager: {} as never,
      wikiManager: {} as never,
      includeVscodeCli: true,
      fileBaseDir: '/tmp/memeloop-schema-catalog',
      nodeId: 'schema-node',
    });

    const toolIds = registry.listTools().sort();
    expect(toolIds.length).toBeGreaterThan(30);

    const missingSchemas = toolIds.filter(
      (toolId) => registry.getToolParameterSchema(toolId) === undefined,
    );
    expect(missingSchemas).toEqual([]);

    for (const toolId of toolIds) {
      expect(registry.canCallFromScript(toolId), toolId).toBe(true);
      const schema = toolSchemaToJsonSchema(
        registry.getToolParameterSchema(toolId),
      );
      expect(schema, toolId).toMatchObject({ type: 'object', properties: expect.any(Object) });
    }
    const schema = (id: string) => toolSchemaToJsonSchema(registry.getToolParameterSchema(id));
    expect(schema('terminal.execute')).toMatchObject({
      required: ['command'],
      properties: {
        args: { type: 'array', items: { type: 'string' } },
        env: { type: 'object', additionalProperties: { type: 'string' } },
        waitMode: { enum: ['until-exit', 'until-timeout', 'detached'] },
      },
    });
    expect(schema('terminal.start')).toMatchObject({ dependencies: { parentConversationId: ['parentTurnId'] } });
    expect(schema('knowledge.wikiSearch')).toMatchObject({ required: ['query'] });
    expect(schema('knowledge.editTiddler')).toMatchObject({ required: ['title'] });
    expect(schema('file.write')).toMatchObject({ required: ['path', 'content'] });
    expect(schema('git')).toMatchObject({ properties: { subcommand: { enum: expect.arrayContaining(['status', 'diff']) } } });

    const descriptors = await createManagedToolDescriptors(
      registry,
      'schema-node',
    );
    expect(descriptors).toHaveLength(toolIds.length);
    expect(
      [...new Set(descriptors.map((descriptor) => descriptor.name))].sort(),
    ).toEqual(toolIds);
    expect(
      descriptors.every((descriptor) => /^sha256:[a-f0-9]{64}$/.test(descriptor.schemaDigest)),
    ).toBe(true);
    expect(
      descriptors.find((descriptor) => descriptor.name === 'file.read')?.effect,
    ).toBe('read');
    expect(
      descriptors.find((descriptor) => descriptor.name === 'file.write')?.effect,
    ).toBe('update');
    expect(
      descriptors.find((descriptor) => descriptor.name === 'bash')?.effect,
    ).toBe('execute');
    dispose();
    expect(toolIds.some(id => registry.canCallFromScript(id))).toBe(false);
  });

  it('grants only the current, permitted environment registrations', () => {
    const registry = new ToolRegistry({
      allowlist: ['plugin', 'terminal.execute', 'terminal.list', 'file.read', 'knowledge.wikiSearch'],
      blocklist: ['terminal.list', 'file.read'],
    });
    registry.registerOwnedTool('plugin', vi.fn(), { type: 'object' });
    const dispose = registerNodeEnvironmentTools(registry, {
      nodeId: 'cli',
      terminalManager: {} as never,
      wikiManager: {} as never,
    });
    expect(registry.listTools().filter(id => registry.canCallFromScript(id)).sort()).toEqual(['knowledge.wikiSearch', 'terminal.execute']);
    for (const id of ['terminal.list', 'file.read', 'knowledge.editTiddler', 'bash']) {
      expect(registry.hasTool(id)).toBe(true);
      expect(registry.getTool(id)).toBeUndefined();
      expect(registry.canCallFromScript(id)).toBe(false);
    }
    const replacement = vi.fn();
    registry.replaceTool('terminal.execute', replacement, { type: 'object' });
    expect(registry.canCallFromScript('terminal.execute')).toBe(false);
    dispose();
    expect(registry.getTool('terminal.execute')).toBe(replacement);
  });

  it('rolls back the grant and registration together on failure', () => {
    const registry = new ToolRegistry();
    const grant = registry.setToolScriptAccess.bind(registry);
    vi.spyOn(registry, 'setToolScriptAccess').mockImplementation((id, allowed) => {
      grant(id, allowed);
      if (id === 'terminal.list') throw new Error('failed grant');
    });
    expect(() => registerNodeEnvironmentTools(registry, { nodeId: 'cli', terminalManager: {} as never })).toThrow('failed grant');
    expect(registry.listTools()).toEqual([]);
  });

  it('does not invent a schema for a schema-less host registration', async () => {
    const registry = new ToolRegistry();
    registry.registerTool('schema.collision', async () => 'local');

    expect(registry.getToolParameterSchema('schema.collision')).toBeUndefined();
    await expect(
      createManagedToolDescriptors(registry, 'isolated-node'),
    ).resolves.toEqual([]);

    registry.unregisterTool('schema.collision');
    registry.registerTool('schema.collision', async () => 'local', {
      type: 'object',
      properties: { current: { type: 'string' } },
      additionalProperties: false,
    });
    const descriptors = await createManagedToolDescriptors(
      registry,
      'isolated-node',
    );
    expect(descriptors).toHaveLength(1);
    expect(descriptors[0]?.effect).toBe('execute');
    expect(descriptors[0]?.inputSchema).toEqual({
      type: 'object',
      properties: { current: { type: 'string' } },
      additionalProperties: false,
    });
  });
});
