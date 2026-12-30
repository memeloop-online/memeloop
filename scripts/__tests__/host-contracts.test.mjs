// After workspace build: node --test scripts/__tests__/host-contracts.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { createManagedToolDescriptors } from '../../packages/memeloop/dist/index.js';
import { createScriptToolApi } from '../../packages/memeloop/dist/scripts.js';
import { ToolRegistry } from '../../packages/memeloop-cli/dist/runtime.js';
import { createMcpToolSource } from '../../packages/memeloop-mcp/dist/index.js';
import { createWikiTools } from '../../packages/memeloop-tiddlywiki/dist/index.js';

test('host exposes only approved single Wiki and borrowed MCP tools', async () => {
  const reads = [];
  const wiki = createWikiTools({
    workspaceSelection: 'single',
    handlers: {
      'wiki-read': async ({ title }, invocation) => {
        reads.push(invocation.signal);
        return { title };
      },
    },
  });
  const inputSchema = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] };
  const reply = { content: [{ type: 'text', text: 'ok' }], structuredContent: { count: 2 } };
  const calls = [];
  let closed = false;
  const source = createMcpToolSource({
    client: {
      async listTools() {
        return { tools: [
          { name: 'erase', inputSchema },
          { name: 'lookup', description: 'Lookup by ID', inputSchema },
        ] };
      },
      async callTool(request, _schema, { signal }) {
        calls.push({ request, signal });
        return reply;
      },
      async close() { closed = true; },
    },
  });

  const registry = new ToolRegistry();
  const read = wiki.find(tool => tool.name === 'wiki-read');
  const lookup = (await source.listTools()).find(tool => tool.name === 'lookup');
  const removeWiki = registry.registerOwnedTool({ ...read, effect: 'read' });
  const removeMcp = registry.registerOwnedTool({ ...lookup, name: 'remote-lookup' });
  assert.deepEqual(registry.listTools().sort(), ['remote-lookup', 'wiki-read']);
  for (const id of ['erase', 'remote-erase', 'lookup', 'wiki-put']) {
    assert.equal(registry.getTool(id), undefined);
    assert.equal(registry.canCallFromScript(id), false);
  }
  for (const id of registry.listTools()) {
    assert.equal(registry.canCallFromScript(id), false);
    registry.setToolScriptAccess(id, true);
    assert.equal(registry.canCallFromScript(id), true);
  }
  assert.equal(registry.getToolMetadata('wiki-read').description, read.description);
  assert.equal(registry.getToolEffect('wiki-read'), 'read');
  const schema = registry.getToolParameterSchema('wiki-read');
  assert.deepEqual(schema.required, ['title']);
  assert.equal('workspaceId' in schema.properties, false);
  assert.deepEqual(registry.getToolParameterSchema('remote-lookup'), inputSchema);
  assert.equal(registry.getToolMetadata('remote-lookup').description, 'Lookup by ID');
  assert.equal(registry.getToolEffect('remote-lookup'), 'unknown');

  const catalog = await createManagedToolDescriptors(registry, 'smoke');
  assert.deepEqual(catalog.map(tool => tool.name), ['remote-lookup', 'wiki-read']);
  for (const tool of catalog) {
    assert.deepEqual(tool.inputSchema, registry.getToolParameterSchema(tool.name));
    assert.equal(tool.description, registry.getToolMetadata(tool.name).description);
    assert.equal(tool.effect, registry.getToolEffect(tool.name));
  }
  const denied = new ToolRegistry({ allowlist: [] });
  denied.registerTool(lookup);
  denied.setToolScriptAccess('lookup', true);
  assert.equal(denied.canCallFromScript('lookup'), false);
  assert.equal(denied.getTool('lookup'), undefined);
  assert.deepEqual(await createManagedToolDescriptors(denied, 'smoke'), []);

  const { signal } = new AbortController();
  const scripts = createScriptToolApi({
    list: () => registry.listTools().filter(id => registry.canCallFromScript(id)).map(name => ({
      name,
      description: registry.getToolMetadata(name).description,
      parameters: registry.getToolParameterSchema(name),
    })),
    call: (name, input, signal) => registry.getTool(name)(input, { signal }),
  }, signal);
  assert.deepEqual((await scripts.describe('remote-lookup')).parameters, inputSchema);
  await assert.rejects(scripts.call('remote-erase'), /Unknown script tool/);
  const cancelled = AbortSignal.abort();
  const note = { title: 'Example' };
  const get = registry.getTool('wiki-read');
  await assert.rejects(get({ ...note, workspaceId: 'other' }, { signal }), /Invalid wiki-read/);
  await assert.rejects(get(note, { signal: cancelled }), { name: 'AbortError' });
  assert.equal(reads.length, 0);
  assert.deepEqual(await scripts.call('wiki-read', note), note);
  assert.equal(reads[0], signal);
  assert.equal(removeWiki(), true);
  assert.equal(registry.getTool('wiki-read'), undefined);
  assert.equal(registry.canCallFromScript('wiki-read'), false);

  await assert.rejects(scripts.call('wiki-read', note), /Unknown script tool/);
  const invoke = registry.getTool('remote-lookup');
  const args = { id: 'a' };
  await assert.rejects(invoke(args, { signal: cancelled }), { name: 'AbortError' });
  assert.deepEqual(await scripts.call('remote-lookup', args), { result: reply });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].request, { name: 'lookup', arguments: args });
  assert.equal(calls[0].signal, signal);
  assert.equal(removeMcp(), true);
  assert.deepEqual(registry.listTools(), []);
  await source.dispose();
  assert.equal(closed, false);
});
