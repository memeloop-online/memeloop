import { describe, expect, it, vi } from 'vitest';
import { createWikiTools, createWikiToolSchemas, type WikiToolHandlers, type WikiToolName } from './index.js';

describe('ordinary Wiki contracts', () => {
  it('leaves result budgets and tag counts to ordinary Wiki handlers', async () => {
    const handler = vi.fn();
    const tools = createWikiTools({
      handlers: { 'wiki-search': handler, 'wiki-list': handler, 'wiki-backlinks': handler, 'wiki-recent': handler, 'wiki-put': handler },
      searchModes: ['keyword', 'filter'],
    });
    const get = (name: WikiToolName) => tools.find(tool => tool.name === name)!;
    for (const name of ['wiki-search', 'wiki-list', 'wiki-backlinks', 'wiki-recent'] as const) {
      const input = name === 'wiki-search' ? { query: 'x' } : name === 'wiki-backlinks' ? { title: 'Note' } : {};
      await get(name).execute({ ...input, limit: 500 });
      expect(handler).toHaveBeenLastCalledWith({ ...input, limit: 500 }, undefined);
      for (const limit of [0, -1, 1.5]) expect(() => get(name).parse({ ...input, limit })).toThrow();
    }
    const note = { title: 'Note', text: '', tags: Array.from({ length: 101 }, (_, index) => `tag${index}`) };
    await get('wiki-put').execute(note);
    expect(handler).toHaveBeenLastCalledWith(note, undefined);
    expect(() => get('wiki-put').parse({ ...note, tags: [''] })).toThrow();
  });

  it('isolates single and selectable schemas and rejects overrides before dispatch', async () => {
    const inputs: Record<WikiToolName, Record<string, unknown>> = {
      'wiki-search': { query: 'x' }, 'wiki-read': { title: 'x' }, 'wiki-list': {},
      'wiki-put': { title: 'x', text: '', fields: { workspaceId: 'metadata' } },
      'wiki-patch': { title: 'x', oldString: 'x', newString: '' },
      'wiki-delete': { title: 'x' }, 'wiki-backlinks': { title: 'x' }, 'wiki-recent': {},
      'wiki-tree': { root: 'x' }, 'wiki-list-plugins': {}, 'wiki-list-workspaces': {},
      'wiki-reindex': {}, 'wiki-errors': {},
    };
    const handler = vi.fn();
    const handlers: WikiToolHandlers = Object.fromEntries(Object.keys(inputs).map(name => [name, handler]));
    const modes = { searchModes: ['keyword', 'filter', 'vector'] } as const;
    const single = { ...modes, workspaceSelection: 'single' } as const;
    const schemas = createWikiToolSchemas(single);
    const tools = createWikiTools({ ...single, handlers });
    const defaults = createWikiToolSchemas(modes);
    expect(defaults).toEqual(createWikiToolSchemas({ ...modes, workspaceSelection: 'selectable' }));
    const [search] = createWikiTools({ ...modes, handlers: { 'wiki-search': handler } });
    expect(tools).toHaveLength(Object.keys(inputs).length);
    for (const tool of tools) {
      expect(tool.parameters).toEqual(schemas[tool.name]);
      expect(tool.parameters.properties).not.toHaveProperty('workspaceId');
      if (tool.name !== 'wiki-list-workspaces') expect(defaults[tool.name].properties).toHaveProperty('workspaceId');
      const input = inputs[tool.name];
      const override = { ...input, workspaceId: 'other' };
      handler.mockClear();
      expect(() => tool.parse(override)).toThrow();
      await expect(tool.execute(override)).rejects.toThrow();
      expect(handler).not.toHaveBeenCalled();
      await tool.execute(input);
      expect(handler).toHaveBeenCalledWith(input, undefined);
    }
    expect(schemas['wiki-search'].oneOf).toHaveLength(3);
    for (const branch of schemas['wiki-search'].oneOf as { properties: object }[]) {
      expect(branch.properties).not.toHaveProperty('workspaceId');
    }
    for (const input of [{ query: 'x' }, { mode: 'filter', filter: 'x' }, { mode: 'vector', query: 'x' }]) {
      const override = { ...input, workspaceId: 'other' };
      expect(search.parse(override)).toEqual(override);
      expect(() => tools[0].parse(override)).toThrow();
      await expect(tools[0].execute(override)).rejects.toThrow();
      await tools[0].execute(input);
    }
  });

  it('offers only implemented names and branches, without coercing or dropping unsupported input', async () => {
    const search = vi.fn(() => ['found']);
    const tools = createWikiTools({
      handlers: { 'wiki-search': search, 'wiki-list': () => [] },
      listOptions: ['tag', 'limit'],
    });
    expect(tools.map(tool => tool.name)).toEqual(['wiki-search', 'wiki-list']);
    expect(tools[0].parameters.properties).not.toHaveProperty('filter');
    expect(tools[0].parameters.properties).not.toHaveProperty('threshold');
    expect(Object.keys(tools[1].parameters.properties as object)).toEqual(['workspaceId', 'tag', 'limit']);
    const invocation = { conversationId: 'chat' };
    await expect(tools[0].execute({ query: 'note' }, invocation)).resolves.toEqual(['found']);
    expect(search).toHaveBeenCalledWith({ query: 'note' }, invocation);
    await expect(tools[0].execute({ mode: 'vector', query: 'note' })).rejects.toThrow();
    await expect(tools[1].execute({ filter: '[all[]]' })).rejects.toThrow();
    await expect(tools[1].execute({ limit: '1' })).rejects.toThrow();
    expect(search).toHaveBeenCalledOnce();
  });

  it('validates all three search branches before dispatch and during approval', async () => {
    const search = vi.fn();
    const [tool] = createWikiTools({ handlers: { 'wiki-search': search }, searchModes: ['keyword', 'filter', 'vector'] });
    for (const input of [{ query: 'x' }, { mode: 'keyword', query: 'x' }, { mode: 'filter', filter: '[tag[x]]' }, { mode: 'vector', query: 'x', threshold: 0 }]) {
      expect(tool.parse(input)).toEqual(input);
      await tool.execute(input);
    }
    for (const input of [{ filter: 'x' }, { query: 'x', threshold: 0 }, { mode: 'filter', query: 'x', filter: 'x' }, { mode: 'vector', query: 'x', threshold: 2 }]) {
      expect(() => tool.parse(input)).toThrow();
      await expect(tool.execute(input)).rejects.toThrow();
    }
    expect(search).toHaveBeenCalledTimes(4);
  });

  it('keeps title, text and tags authoritative; checks abort before invoking the host', async () => {
    const handler = vi.fn();
    const handlers: WikiToolHandlers = Object.fromEntries(Object.keys(createWikiToolSchemas()).map(name => [name, handler]));
    const tools = createWikiTools({ handlers });
    expect(tools).toHaveLength(13);
    const get = (name: WikiToolName) => tools.find(tool => tool.name === name)!;
    for (const fields of [{ title: 'elsewhere' }, { text: '' }, { tags: 'other' }, { constructor: 'x' }]) {
      await expect(get('wiki-put').execute({ title: 'Note', text: 'body', fields })).rejects.toThrow();
    }
    await expect(get('wiki-put').execute({ title: 'Note' })).rejects.toThrow();
    await expect(get('wiki-patch').execute({ title: 'Note', oldString: '', newString: '' })).rejects.toThrow();
    await expect(get('wiki-read').execute({ title: 'Note' }, { conversationId: 'chat', signal: AbortSignal.abort() })).rejects.toThrow();
    expect(handler).not.toHaveBeenCalled();
  });
});
