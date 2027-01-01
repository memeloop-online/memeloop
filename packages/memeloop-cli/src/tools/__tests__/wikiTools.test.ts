import { describe, expect, it, vi } from 'vitest';
import type { IWikiManager } from '../../knowledge/wikiManager.js';
import { ToolRegistry } from '../../runtime/toolRegistry.js';
import { isCliWikiToolName, registerWikiTools, wikiConversationTools } from '../wikiTools.js';

function managerFixture() {
  const notes = [
    { title: 'A/1', text: 'see [[B]]', type: 'text/plain', tags: ['x'], modified: '2025-01-01' },
    { title: 'A/2', text: 'see [[B]]', type: 'text/plain', tags: ['x'], modified: new Date() },
    { title: 'A/3', text: 'other', type: 'text/html', tags: ['x'] },
    { title: 'A/4', text: 'other', type: 'text/plain', tags: ['y'] },
    { title: 'B', text: 'other', type: 'text/plain', tags: ['x'] },
  ];
  return {
    createWiki: vi.fn(async (folder: string) => ({ workspaceId: folder, title: folder })),
    deleteTiddler: vi.fn(async () => true),
    listTiddlers: vi.fn(async () => notes),
    search: vi.fn(async () => notes),
    getTiddler: vi.fn(async (_id: string, title: string) => notes.find(note => note.title === title) ?? null),
    setTiddler: vi.fn(async () => undefined),
    listPlugins: vi.fn(async () => []),
    patchTiddler: vi.fn(async () => undefined),
    listAgentDefinitionsFromWiki: vi.fn(async () => []),
    clearWikiCache: vi.fn(),
  } satisfies IWikiManager;
}

function setup(access: 'read' | 'trusted', manager = managerFixture()) {
  const registry = new ToolRegistry();
  const dispose = registerWikiTools(registry, manager, 'bound', access);
  const call = (name: string, input: Record<string, unknown> = {}) => {
    const handler = registry.getTool(name) as (data: Record<string, unknown>) => Promise<unknown>;
    return handler(input).then(value => (value as { result: unknown }).result);
  };
  return { manager, registry, dispose, call };
}

describe('ordinary CLI Wiki tools', () => {
  it('exposes exactly the permitted capabilities on registry and scoped routes', () => {
    for (const access of ['read', 'trusted'] as const) {
      const { manager, registry, dispose } = setup(access);
      const names = ['tiddler-search', 'tiddler-read', 'tiddler-list', 'tiddler-backlinks', 'tiddler-recent', 'wiki-list'];
      if (access === 'trusted') names.push('tiddler-put', 'tiddler-patch', 'tiddler-delete', 'wiki-create', 'wiki-list-plugins');
      const scoped = wikiConversationTools(manager, 'bound', access, () => true);
      expect(registry.listTools().sort()).toEqual(names.sort());
      expect(scoped.map(t => t.name).sort()).toEqual(names);
      expect(names.every(isCliWikiToolName)).toBe(true);
      expect(registry.getToolParameterSchema('tiddler-search')).toMatchObject({ properties: { mode: { enum: ['keyword'] } } });
      expect(registry.getToolParameterSchema('tiddler-list')).not.toHaveProperty('properties.filter');
      expect(registry.getToolParameterSchema('wiki-list')).toMatchObject({ properties: {}, additionalProperties: false });
      dispose();
      expect(registry.listTools()).toEqual([]);
    }
    expect(isCliWikiToolName('wiki-catalog')).toBe(false);
    expect(isCliWikiToolName('wiki-run-action')).toBe(false);
    expect(isCliWikiToolName('wiki-delete')).toBe(false);
  });

  it('exposes scoped reads as structured script results with JSON dates', async () => {
    const read = wikiConversationTools(managerFixture(), 'bound', 'read', () => true).find(t => t.name === 'tiddler-read')!;
    await expect(read.execute({ title: 'A/2' }, { conversationId: 'chat' })).resolves.toMatchObject({
      result: { found: true, tiddler: { text: 'see [[B]]', modified: expect.any(String) } },
    });
  });

  it('uses the current conversation Wiki unless a workspace is explicit', async () => {
    const registry = new ToolRegistry();
    const manager = managerFixture();
    const resolveWiki = vi.fn(async (id: string) => id === 'chat' ? 'notes' : undefined);
    const dispose = registerWikiTools(registry, manager, 'bound', 'trusted', resolveWiki);
    const call = (name: string, input: Record<string, unknown>, conversationId = 'chat') => {
      const handler = registry.getTool(name) as (data: Record<string, unknown>, scope: { conversationId: string }) => Promise<unknown>;
      return handler(input, { conversationId });
    };
    await call('tiddler-put', { title: 'New', text: 'ok' });
    expect(manager.setTiddler).toHaveBeenCalledWith('notes', expect.objectContaining({ title: 'New' }));
    await call('tiddler-read', { title: 'New' }, 'other');
    await call('tiddler-read', { title: 'New', workspaceId: 'explicit' });
    expect(manager.getTiddler.mock.calls).toEqual([['bound', 'New'], ['explicit', 'New']]);
    await call('wiki-list', {});
    await call('wiki-create', { folder: 'second' });
    expect(manager.createWiki).toHaveBeenCalledWith('second');
    expect(resolveWiki.mock.calls).toEqual([['chat'], ['other']]);
    dispose();
  });

  it('routes explicit reads and trusted writes without enumerating the directory on every call', async () => {
    const workspaces = [{ workspaceId: 'bound', title: 'Home' }, { workspaceId: 'other', title: 'Notes' }];
    const manager = { ...managerFixture(), listWorkspaces: vi.fn(() => workspaces) };
    const { call } = setup('read', manager);
    await expect(call('wiki-list')).resolves.toEqual({ workspaces });
    await call('tiddler-read', { title: 'A/1', workspaceId: 'other' });
    expect(manager.getTiddler).toHaveBeenCalledWith('other', 'A/1');
    const trusted = setup('trusted', manager);
    await trusted.call('tiddler-put', { workspaceId: 'other', title: 'New', text: 'ok' });
    expect(manager.setTiddler).toHaveBeenCalledWith('other', expect.objectContaining({ title: 'New' }));
    expect(manager.listWorkspaces).toHaveBeenCalledOnce();
    expect(manager.setTiddler).toHaveBeenCalledOnce();
  });

  it('keeps host-selected workspace and query semantics, and rejects unknown branches', async () => {
    const { manager, call } = setup('read');
    await expect(call('tiddler-search', { query: 'test', limit: 1 })).resolves.toMatchObject({ workspaceId: 'bound', count: 1 });
    expect(manager.search).toHaveBeenCalledWith('bound', 'test');
    await expect(call('tiddler-read', { title: 'A/1', workspaceId: 'bound' })).resolves.toMatchObject({ found: true, tiddler: { text: 'see [[B]]' } });
    await expect(call('tiddler-read', { title: 'missing' })).resolves.toMatchObject({ found: false });
    await call('tiddler-read', { title: 'A/1', workspaceId: 'other' });
    expect(manager.getTiddler).toHaveBeenCalledWith('other', 'A/1');
    await expect(call('tiddler-read', { title: 'A/1', wikiId: 'other' })).rejects.toThrow();
    await expect(call('tiddler-search', { mode: 'filter', filter: '[all[]]' })).rejects.toThrow();
    await expect(call('tiddler-list', { filter: '[all[]]' })).rejects.toThrow();
    expect(manager.search).toHaveBeenCalledOnce();
    expect(manager.listTiddlers).not.toHaveBeenCalled();
    await expect(call('wiki-list')).resolves.toEqual({ workspaces: [{ workspaceId: 'bound', title: 'bound' }] });
  });

  it('combines constraints before paging and projects only requested fields', async () => {
    const { call } = setup('read');
    await expect(call('tiddler-list', { prefix: 'A/', tag: 'x', type: 'text/plain', offset: 1, limit: 1, fields: ['title', 'text'] }))
      .resolves.toEqual({ workspaceId: 'bound', count: 1, total: 2, tiddlers: [{ title: 'A/2', text: 'see [[B]]' }] });
    await expect(call('tiddler-backlinks', { title: 'B', limit: 1 })).resolves.toMatchObject({ count: 1, total: 2 });
    await expect(call('tiddler-recent', { daysAgo: 1 })).resolves.toMatchObject({ count: 1, tiddlers: [{ title: 'A/2' }] });
  });

  it('requires full explicit body for put, including an intentional empty body', async () => {
    const { manager, call, registry } = setup('trusted');
    expect(registry.getToolEffect('tiddler-patch')).toBe('update');
    expect(registry.getToolEffect('wiki-create')).toBe('create');
    expect(registry.getToolEffect('tiddler-delete')).toBe('delete');
    await expect(call('tiddler-put', { title: 'B', tags: ['changed'] })).rejects.toThrow();
    await expect(call('tiddler-put', { title: 'B', text: 'note', fields: { text: '' } })).rejects.toThrow();
    await call('tiddler-patch', { title: 'B', workspaceId: 'elsewhere', oldString: 'x', newString: '' });
    expect(manager.patchTiddler).toHaveBeenCalledWith('elsewhere', 'B', 'x', '');
    expect(manager.setTiddler).not.toHaveBeenCalled();
    await call('tiddler-put', { title: 'B', text: '', fields: { type: 'text/plain' }, tags: [] });
    expect(manager.setTiddler).toHaveBeenCalledWith('bound', { title: 'B', text: '', type: 'text/plain', tags: [], modified: expect.any(Date) });
  });
});
