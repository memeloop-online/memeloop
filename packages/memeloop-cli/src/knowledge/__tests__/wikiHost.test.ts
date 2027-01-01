import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { wikiConversationTools } from '../../tools/wikiTools.js';
import { TiddlyWikiWikiManager } from '../wikiManager.js';

function createWiki(withSibling = false) {
  const base = mkdtempSync(join(tmpdir(), 'cli-wiki-host-'));
  onTestFinished(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const root = join(base, 'default');
  mkdirSync(join(root, 'tiddlers'), { recursive: true });
  writeFileSync(join(root, 'tiddlywiki.info'), '{}');
  writeFileSync(join(root, 'tiddlers', 'Guide.tid'), 'title: Guide\ntags: $:/tags/AI/Prompt/Describe\n\nFrom disk');
  const entries = [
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

it('reopens a bound absolute Wiki after restart and uses native .tid files before and after info edits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cli-wiki-project-'));
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const base = join(root, 'wikis');
  const folder = join(root, 'repo', '.memeloop', 'wiki');
  const first = new TiddlyWikiWikiManager(base, { agentWiki: true });
  const selected = await first.createWiki(folder);
  expect(selected).toEqual({ title: 'wiki', workspaceId: folder });
  await first.createWiki('notes');
  expect(first.listWorkspaces()).toEqual([{ title: 'notes', workspaceId: 'notes' }, selected]);
  await first.setTiddler(folder, { title: 'Project', text: 'Initial' });
  const tid = join(folder, 'tiddlers', 'Project.tid');
  expect(readdirSync(join(folder, 'tiddlers'))).toEqual(['Project.tid']);
  expect(readFileSync(tid, 'utf8')).toContain('Initial');
  first.clearWikiCache();

  const info = JSON.stringify({ description: 'Updated', plugins: ['tiddlywiki/filesystem'] }, null, 2);
  writeFileSync(join(folder, 'tiddlywiki.info'), info);
  const restarted = new TiddlyWikiWikiManager(base, { agentWiki: true });
  expect(restarted.listWorkspaces()).toEqual([{ title: 'notes', workspaceId: 'notes' }]);
  const tools = wikiConversationTools(restarted, 'default', 'trusted', () => true, async () => selected.workspaceId);
  const call = (name: string, input: Record<string, unknown>) => tools.find(tool => tool.name === name)!.execute(input, { conversationId: 'chat' });
  await expect(call('tiddler-read', { title: 'Project' })).resolves.toMatchObject({ result: { workspaceId: folder, tiddler: { text: 'Initial' } } });
  expect(restarted.listWorkspaces()).toContainEqual(selected);
  await call('tiddler-patch', { title: 'Project', oldString: 'Initial', newString: 'Revised' });
  expect(readFileSync(tid, 'utf8')).toContain('Revised');
  await expect(call('wiki-create', { folder })).resolves.toEqual({ result: selected });
  expect(readFileSync(join(folder, 'tiddlywiki.info'), 'utf8')).toBe(info);
  expect(existsSync(join(base, 'default'))).toBe(false);
  restarted.clearWikiCache();
});

it('starts empty, creates only a requested Wiki or the first default put, and persists managed tiddlers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cli-agent-wiki-'));
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const base = join(root, 'wikis');
  const manager = new TiddlyWikiWikiManager(base, { agentWiki: true });
  const host = (await manager.getWikiHost('default', 'trusted'))!;
  const tools = await host.resolveConversationTools('chat');
  const call = (name: string, input: Record<string, unknown> = {}) => tools.find(tool => tool.name === name)!.execute(input, { conversationId: 'chat' });
  const title = 'Journal/日记';
  await expect(call('wiki-list')).resolves.toEqual({ result: { workspaces: [] } });
  await expect(call('tiddler-read', { title })).resolves.toMatchObject({ result: { found: false } });
  await expect(call('tiddler-list')).resolves.toMatchObject({ result: { tiddlers: [] } });
  await expect(call('tiddler-search', { query: 'note' })).resolves.toMatchObject({ result: { tiddlers: [] } });
  await expect(call('tiddler-put', { workspaceId: 'typo', title, text: 'note' })).rejects.toThrow('Wiki unavailable');
  expect(existsSync(base)).toBe(false);
  const workspace = { workspaceId: 'notes', title: 'notes' };
  await expect(call('wiki-create', { folder: 'notes' })).resolves.toEqual({ result: workspace });
  await expect(call('wiki-list')).resolves.toEqual({ result: { workspaces: [workspace] } });
  expect(existsSync(join(base, 'default'))).toBe(false);
  await call('tiddler-put', { title, text: 'note', tags: ['Two words'] });
  await call('tiddler-patch', { title, oldString: 'note', newString: 'updated' });
  expect(existsSync(join(base, 'default', 'tiddlywiki.info'))).toBe(true);
  manager.clearWikiCache();
  await expect(call('tiddler-read', { title })).rejects.toThrow('Wiki unavailable');
  expect(await manager.getTiddler('default', title)).toMatchObject({ title, text: 'updated', tags: ['Two words'] });
  expect(await manager.deleteTiddler('default', title)).toBe(true);
  manager.clearWikiCache();
  expect(await manager.getTiddler('default', title)).toBeNull();
});

it('binds the live default Wiki, separates access and revokes both tools and hooks on eviction', async () => {
  const manager = createWiki();
  const invocation = { conversationId: 'chat', toolCallId: 'call' };
  const hooks = { conversationId: 'chat', points: ['review@1'] };
  const signal = new AbortController().signal;
  await manager.setTiddler('default', { title: 'Guide', tags: ['$:/tags/AI/Prompt/Describe'], text: 'Saved guide' });
  const read = (await manager.getWikiHost('default'))!;
  const trusted = (await manager.getWikiHost('default', 'trusted'))!;
  const available = await read.resolveConversationTools('chat');
  expect(available.map(tool => tool.name).sort()).toEqual([
    'tiddler-backlinks',
    'tiddler-list',
    'tiddler-read',
    'tiddler-recent',
    'tiddler-search',
    'wiki-catalog',
    'wiki-list',
  ]);
  const directory = available.find(tool => tool.name === 'wiki-catalog')!;
  const get = available.find(tool => tool.name === 'tiddler-read')!;
  await expect(get.execute({ title: 'Guide' }, invocation)).resolves.toMatchObject({ result: { tiddler: { text: 'Saved guide' } } });
  await expect(get.execute({ title: 'Guide', workspaceId: 'other' }, invocation)).resolves.toMatchObject({ result: { found: false } });
  expect(await read.resolveWorkflowHookHandlers(hooks)).toEqual([]);
  const input = { operation: 'read', title: 'Guide' };
  await expect(directory.execute(input, invocation)).resolves.toMatchObject({ text: 'Saved guide' });
  const tools = await trusted.resolveConversationTools('chat');
  const lookup = tools.find(tool => tool.name === 'wiki_lookup')!;
  await expect(lookup.execute({}, invocation)).resolves.toEqual(['default', 'Saved guide']);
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
  await expect(refreshed.execute(input, invocation)).resolves.toMatchObject({ text: 'Saved guide' });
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
  await call('tiddler-put', { title, text: 'aaa only end', tags: ['Two words'], fields });
  await expect(call('tiddler-recent', { daysAgo: 1 })).resolves.toMatchObject({
    result: { tiddlers: expect.arrayContaining([expect.objectContaining({ title, modified: expect.any(String) })]) },
  });
  await expect(call('tiddler-put', { title })).rejects.toThrow();
  await expect(call('tiddler-put', { title, text: 'cleared', workspaceId: 'other' })).rejects.toThrow('Wiki unavailable');
  for (const oldString of ['aa', 'absent']) {
    await expect(call('tiddler-patch', { title, oldString, newString: '' })).rejects.toThrow('exactly once');
  }
  await call('tiddler-patch', { title, oldString: 'only', newString: '$&' });
  await expect(call('tiddler-read', { title })).resolves.toMatchObject({
    result: { tiddler: { ...fields, title, text: 'aaa $& end', tags: ['Two words'] } },
  });
  manager.clearWikiCache();
  await expect(call('tiddler-patch', { title, oldString: 'end', newString: '' })).rejects.toThrow('Wiki unavailable');
});

it('keeps explicit writes separate from default reads across access modes', async () => {
  const manager = createWiki(true);
  const trusted = (await manager.getWikiHost('default', 'trusted'))!;
  const read = (await manager.getWikiHost('default', 'read'))!;
  const writers = await trusted.resolveConversationTools('chat');
  const readers = await read.resolveConversationTools('chat');
  const invocation = { conversationId: 'chat' };
  const note = { workspaceId: 'notes', title: 'Guide' };
  await writers.find(t => t.name === 'tiddler-put')!.execute({ ...note, text: 'Separate' }, invocation);
  const get = readers.find(t => t.name === 'tiddler-read')!;
  await expect(get.execute(note, invocation)).resolves.toMatchObject({ result: { tiddler: { text: 'Separate' } } });
  await expect(get.execute({ title: note.title }, invocation)).resolves.toMatchObject({ result: { tiddler: { text: 'From disk' } } });
  manager.clearWikiCache();
});
