import { describe, expect, it, vi } from 'vitest';
import { createWikiTools, createWikiToolSchemas, type WikiToolHandlers, type WikiToolName } from './index.js';

describe('ordinary Wiki contracts', () => {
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
