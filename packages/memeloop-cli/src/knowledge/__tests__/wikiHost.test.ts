import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { TiddlyWikiWikiManager } from '../wikiManager.js';

function createWiki() {
  const base = mkdtempSync(join(tmpdir(), 'cli-wiki-host-'));
  onTestFinished(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const root = join(base, 'default');
  mkdirSync(join(root, 'tiddlers'), { recursive: true });
  writeFileSync(join(root, 'tiddlywiki.info'), '{}');
  writeFileSync(join(root, 'tiddlers', 'entries.json'), JSON.stringify([
    { title: 'Guide', tags: '$:/tags/AI/Prompt/Describe', text: 'From disk' },
    { title: 'Query', tags: '$:/tags/AI/Prompt/DataSource', filter: '[title[Guide]]' },
    { title: 'Action', tags: '$:/tags/AI/Prompt/Actions', text: '<$action-setfield $tiddler="Edited" text="Changed"/>' },
    {
      title: 'lookup.js', type: 'application/javascript', 'module-type': 'ai-tool', tags: '$:/tags/AI/Tool',
      name: 'wiki_lookup', description: 'Read the guide', parameters: '{"type":"object","properties":{}}',
      text: `exports.execute = (_, { $tw, workspaceId }) => [workspaceId, $tw.wiki.getTiddler('Guide').fields.text]`,
    },
    { title: 'Review', tags: '$:/tags/AI/Hook', 'ai-hook': 'review@1', 'ai-entry': 'review.js' },
    {
      title: 'review.js', type: 'application/javascript', 'module-type': 'ai-hook',
      text: 'exports.execute = (input, { workspaceId }) => [workspaceId, input]',
    },
  ]));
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
  const directory = available.filter(tool => !tool.name.startsWith('knowledge.'));
  expect(directory.map(tool => tool.name)).toEqual(['wiki_plugin_guide']);
  expect(available.map(tool => tool.name)).not.toContain('knowledge.editTiddler');
  expect(available.map(tool => tool.name)).not.toContain('knowledge.wikiOperation');
  const get = available.find(tool => tool.name === 'knowledge.getTiddler')!;
  await expect(get.execute({ title: 'Guide' }, invocation)).resolves.toMatchObject({ tiddler: { text: 'Only in memory' } });
  await expect(get.execute({ title: 'Guide', wikiId: 'other' }, invocation)).rejects.toThrow('Wiki unavailable');
  expect(await read.resolveWorkflowHookHandlers(hooks)).toEqual([]);
  const input = { operation: 'read', title: 'Guide' };
  await expect(directory[0].execute(input, invocation)).resolves.toMatchObject({ text: 'Only in memory' });
  const tools = await trusted.resolveConversationTools('chat');
  const lookup = tools.find(tool => tool.name === 'wiki_lookup')!;
  await expect(lookup.execute({}, invocation)).resolves.toEqual(['default', 'Only in memory']);
  const [handler] = await trusted.resolveWorkflowHookHandlers(hooks);
  expect(await handler.invoke('test', signal)).toEqual(['default', 'test']);
  await tools.find(tool => tool.name === 'wiki_run_query')!.execute({ title: 'Query' }, invocation);
  await tools.find(tool => tool.name === 'wiki_run_action')!.execute({ title: 'Action' }, invocation);
  expect(await manager.getTiddler('default', 'Edited')).toMatchObject({ text: 'Changed' });
  manager.clearWikiCache('default');
  expect(await trusted.resolveConversationTools('chat')).toEqual([]);
  await expect(lookup.execute({}, invocation)).rejects.toThrow('Wiki unavailable');
  await expect(async () => handler.invoke('test', signal)).rejects.toThrow('Wiki unavailable');
  await expect(directory[0].execute(input, invocation)).rejects.toThrow('Wiki unavailable');
  await expect(get.execute({ title: 'Guide' }, invocation)).rejects.toThrow('Wiki unavailable');
  const next = (await manager.getWikiHost('default'))!;
  const refreshed = (await next.resolveConversationTools('chat')).find(tool => tool.name === 'wiki_plugin_guide')!;
  await expect(refreshed.execute(input, invocation)).resolves.toMatchObject({ text: 'From disk' });
  manager.clearWikiCache();
  await expect(refreshed.execute(input, invocation)).rejects.toThrow('Wiki unavailable');
});
