import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { TiddlyWikiWikiManager } from '../wikiManager.js';

function createWiki(withSibling = false) {
  const base = mkdtempSync(join(tmpdir(), 'cli-wiki-host-'));
  onTestFinished(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const root = join(base, 'default');
  mkdirSync(join(root, 'tiddlers'), { recursive: true });
  writeFileSync(join(root, 'tiddlywiki.info'), '{}');
  const entries = [
    { title: 'Guide', tags: '$:/tags/AI/Prompt/Describe', text: 'From disk' },
    { title: 'Query', tags: '$:/tags/AI/Prompt/DataSource', filter: '[title[Guide]]' },
    { title: 'Action', tags: '$:/tags/AI/Prompt/Actions', text: '<$action-setfield $tiddler="Edited" text="Changed"/>' },
    { title: '$:/plugins/demo/installed', type: 'application/json', 'plugin-type': 'plugin', version: '1.2.3', text: '{"tiddlers":{}}' },
    { title: 'CustomPlugin', type: 'application/json', 'plugin-type': 'plugin', version: '1.0.0', text: '{"tiddlers":{}}' },
    { title: '$:/plugins/demo/not-a-plugin', type: 'application/json', text: '{}' },
    {
      title: 'lookup.js',
      type: 'application/javascript',
      'module-type': 'ai-tool',
      tags: '$:/tags/AI/Tool',
      name: 'wiki_lookup',
      description: 'Read the guide',
      parameters: '{"type":"object","properties":{}}',
      text: `exports.execute = (_, { $tw, workspaceId }) => [workspaceId, $tw.wiki.getTiddler('Guide').fields.text]`,
    },
    { title: 'Review', tags: '$:/tags/AI/Hook', 'ai-hook': 'review@1', 'ai-entry': 'review.js' },
    {
      title: 'review.js',
      type: 'application/javascript',
      'module-type': 'ai-hook',
      text: 'exports.execute = (input, { workspaceId }) => [workspaceId, input]',
    },
  ];
  writeFileSync(join(root, 'tiddlers', 'entries.json'), JSON.stringify(entries));
  if (withSibling) {
    mkdirSync(join(base, 'notes'));
    writeFileSync(join(base, 'notes', 'tiddlywiki.info'), '{}');
  }
  return new TiddlyWikiWikiManager(base);
}

it('binds the live default Wiki, separates access and revokes both tools and hooks on eviction', async () => {
  const manager = createWiki();
  const invocation = { conversationId: 'chat', toolCallId: 'call' };
  const hooks = { conversationId: 'chat', points: ['review@1'] };
  const signal = new AbortController().signal;
  await manager.setTiddler('default', { title: 'Guide', tags: ['$:/tags/AI/Prompt/Describe'], text: 'Only in memory' });
  const read = (await manager.getWikiHost('default'))!;
  const trusted = (await manager.getWikiHost('default', 'trusted'))!;
  const available = await read.resolveConversationTools('chat');
  expect(available.map(tool => tool.name).sort()).toEqual([
    'wiki-backlinks',
    'wiki-catalog',
    'wiki-list',
    'wiki-list-workspaces',
    'wiki-read',
    'wiki-recent',
    'wiki-search',
  ]);
  const directory = available.find(tool => tool.name === 'wiki-catalog')!;
  const get = available.find(tool => tool.name === 'wiki-read')!;
  await expect(get.execute({ title: 'Guide' }, invocation)).resolves.toMatchObject({ result: { tiddler: { text: 'Only in memory' } } });
  await expect(get.execute({ title: 'Guide', workspaceId: 'other' }, invocation)).rejects.toThrow('Wiki unavailable');
  expect(await read.resolveWorkflowHookHandlers(hooks)).toEqual([]);
  const input = { operation: 'read', title: 'Guide' };
  await expect(directory.execute(input, invocation)).resolves.toMatchObject({ text: 'Only in memory' });
  const tools = await trusted.resolveConversationTools('chat');
  const lookup = tools.find(tool => tool.name === 'wiki_lookup')!;
  await expect(lookup.execute({}, invocation)).resolves.toEqual(['default', 'Only in memory']);
  const [handler] = await trusted.resolveWorkflowHookHandlers(hooks);
  expect(await handler.invoke('test', signal)).toEqual(['default', 'test']);
  await tools.find(tool => tool.name === 'wiki-run-query')!.execute({ title: 'Query' }, invocation);
  await tools.find(tool => tool.name === 'wiki-run-action')!.execute({ title: 'Action' }, invocation);
  expect(await manager.getTiddler('default', 'Edited')).toMatchObject({ text: 'Changed' });
  manager.clearWikiCache('default');
  expect(await trusted.resolveConversationTools('chat')).toEqual([]);
  await expect(lookup.execute({}, invocation)).rejects.toThrow('Wiki unavailable');
  await expect(async () => handler.invoke('test', signal)).rejects.toThrow('Wiki unavailable');
  await expect(directory.execute(input, invocation)).rejects.toThrow('Wiki unavailable');
  await expect(get.execute({ title: 'Guide' }, invocation)).rejects.toThrow('Wiki unavailable');
  const next = (await manager.getWikiHost('default'))!;
  const refreshed = (await next.resolveConversationTools('chat')).find(tool => tool.name === 'wiki-catalog')!;
  await expect(refreshed.execute(input, invocation)).resolves.toMatchObject({ text: 'From disk' });
  manager.clearWikiCache();
  await expect(refreshed.execute(input, invocation)).rejects.toThrow('Wiki unavailable');
});

it('lists installed plugins and changes only the unique matched text in the bound Wiki', async () => {
  const manager = createWiki();
  const host = (await manager.getWikiHost('default', 'trusted'))!;
  const tools = await host.resolveConversationTools('chat');
  const call = (name: string, input: Record<string, unknown>) => tools.find(tool => tool.name === name)!.execute(input, { conversationId: 'chat' });
  expect(tools.some(tool => tool.name === 'wiki-delete')).toBe(false);
  const { result: { plugins } } = await call('wiki-list-plugins', {}) as { result: { plugins: { title: string }[] } };
  expect(plugins).toContainEqual({ title: '$:/plugins/demo/installed', version: '1.2.3' });
  expect(plugins.some(plugin => plugin.title === 'CustomPlugin')).toBe(true);
  expect(plugins.some(plugin => plugin.title === '$:/plugins/demo/not-a-plugin')).toBe(false);
  const title = 'Skill';
  const fields = { type: 'text/plain', owner: 'Local' };
  await call('wiki-put', { title, text: 'aaa only end', tags: ['Two words'], fields });
  await expect(call('wiki-recent', { daysAgo: 1 })).resolves.toMatchObject({
    result: { tiddlers: expect.arrayContaining([expect.objectContaining({ title, modified: expect.any(String) })]) },
  });
  await expect(call('wiki-put', { title })).rejects.toThrow();
  await expect(call('wiki-put', { title, text: 'cleared', workspaceId: 'other' })).rejects.toThrow('Wiki unavailable');
  for (const oldString of ['aa', 'absent']) {
    await expect(call('wiki-patch', { title, oldString, newString: '' })).rejects.toThrow('exactly once');
  }
  await call('wiki-patch', { title, oldString: 'only', newString: '$&' });
  await expect(call('wiki-read', { title })).resolves.toMatchObject({
    result: { tiddler: { ...fields, title, text: 'aaa $& end', tags: ['Two words'] } },
  });
  manager.clearWikiCache();
  await expect(call('wiki-patch', { title, oldString: 'end', newString: '' })).rejects.toThrow('Wiki unavailable');
});

it('keeps explicit writes separate from default reads across access modes', async () => {
  const manager = createWiki(true);
  const trusted = (await manager.getWikiHost('default', 'trusted'))!;
  const read = (await manager.getWikiHost('default', 'read'))!;
  const writers = await trusted.resolveConversationTools('chat');
  const readers = await read.resolveConversationTools('chat');
  const invocation = { conversationId: 'chat' };
  const note = { workspaceId: 'notes', title: 'Guide' };
  await writers.find(t => t.name === 'wiki-put')!.execute({ ...note, text: 'Separate' }, invocation);
  const get = readers.find(t => t.name === 'wiki-read')!;
  await expect(get.execute(note, invocation)).resolves.toMatchObject({ result: { tiddler: { text: 'Separate' } } });
  await expect(get.execute({ title: note.title }, invocation)).resolves.toMatchObject({ result: { tiddler: { text: 'From disk' } } });
  manager.clearWikiCache();
});
