import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { type TiddlyWikiInstance, TiddlyWikiWikiManager } from '../wikiManager.js';

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'cli-wiki-files-'));
  const manager = new TiddlyWikiWikiManager(base);
  const root = join(base, 'default');
  const folder = join(root, 'tiddlers');
  onTestFinished(() => {
    manager.clearWikiCache();
    rmSync(base, { recursive: true, force: true });
  });
  return { manager, root, folder };
}

type LiveWiki = TiddlyWikiInstance & {
  loadTiddlersFromPath(path: string): unknown[];
  syncadaptor: {
    saveTiddler(tiddler: unknown, done: (error?: Error) => void): void;
    deleteTiddler(title: string, done: (error?: Error) => void): void;
  };
  syncer: { isDirty(): boolean };
};

it('creates only default for instance access, keeps native Web defaults and autosaves ordinary actions only', async () => {
  const { manager, root, folder } = fixture();
  await expect(manager.withWikiInstance('unknown', () => true)).rejects.toThrow('Wiki unavailable');
  expect(existsSync(root)).toBe(false);
  const tw = await manager.withWikiInstance('default', async instance => instance as LiveWiki);
  expect(tw.wiki.tiddlerExists('$:/config/SyncFilter')).toBe(false);
  expect(tw.wiki.getTiddler('$:/config/SyncFilter')?.fields.text).toBeTruthy();
  for (const plugin of ['plugins/tiddlywiki/tiddlyweb', 'themes/tiddlywiki/vanilla', 'themes/tiddlywiki/snowwhite']) {
    expect(tw.wiki.tiddlerExists(`$:/${plugin}`)).toBe(true);
  }
  expect(readdirSync(folder)).toEqual([]);
  const save = vi.spyOn(tw.syncadaptor, 'saveTiddler');
  await manager.withWikiInstance(root, ({ wiki }) => {
    for (const title of ['$:/temp/Example', '$:/status/Example', '$:/state/Example', 'Action']) wiki.addTiddler({ title, text: 'native' });
  });
  await vi.waitFor(() => {
    expect(tw.syncer.isDirty()).toBe(false);
  });
  expect(save).toHaveBeenCalledOnce();
  expect(readdirSync(folder)).toEqual(['Action.tid']);
  expect(readFileSync(join(folder, 'Action.tid'), 'utf8')).toContain('native');
});

it('reloads changed files in place and drops removed titles without echoing changes to disk', async () => {
  const { manager, folder } = fixture();
  const tw = await manager.withWikiInstance('default', instance => instance as LiveWiki);
  const load = vi.spyOn(tw, 'loadTiddlersFromPath');
  const save = vi.spyOn(tw.syncadaptor, 'saveTiddler');
  const remove = vi.spyOn(tw.syncadaptor, 'deleteTiddler');
  const note = join(folder, 'Note.tid');
  await manager.listTiddlers('default');
  await manager.getTiddler('default', 'Note');
  expect(load).not.toHaveBeenCalled();
  writeFileSync(note, 'title: Note\n\nalpha');
  expect(await manager.getTiddler('default', 'Note')).toMatchObject({ text: 'alpha' });
  writeFileSync(note, 'title: Note\n\nbravo');
  expect(await manager.search('default', 'alpha')).toEqual([]);
  expect(await manager.listTiddlers('default')).toMatchObject([{ title: 'Note', text: 'bravo' }]);
  writeFileSync(note, 'title: Renamed\n\ncharlie');
  await manager.withWikiInstance('default', instance => {
    expect(instance === tw).toBe(true);
    expect(instance.wiki.getTiddler('Note')).toBeUndefined();
    expect(instance.wiki.getTiddler('Renamed')?.fields.text).toBe('charlie');
  });
  unlinkSync(note);
  expect(await manager.listTiddlers('default')).toEqual([]);
  expect(tw.syncer.isDirty()).toBe(false);
  expect(save).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect([...new Set(load.mock.calls.map(([path]) => path))]).toEqual([note]);
});

it('patches the external version and serializes overlapping saves without creating _1.tid', async () => {
  const { manager, root, folder } = fixture();
  await manager.createWiki('default');
  const note = join(folder, 'Note.tid');
  writeFileSync(note, 'title: Note\n\noutside');
  await manager.setTiddler('default', { title: 'Note', text: 'inside' });
  expect(readFileSync(note, 'utf8')).toContain('inside');
  writeFileSync(note, 'title: Note\n\noutside again');
  await manager.patchTiddler('default', 'Note', 'again', 'patched');
  expect(readFileSync(note, 'utf8')).toContain('outside patched');
  await Promise.all(['first', 'second'].map((text, index) => manager.setTiddler(index ? root : 'default', { title: 'Other', text })));
  expect(readFileSync(join(folder, 'Other.tid'), 'utf8')).toContain('second');
  expect(readdirSync(folder).sort()).toEqual(['Note.tid', 'Other.tid']);
});

it('refreshes a cached host before discovery and rejects a stale catalog snapshot', async () => {
  const { manager, folder } = fixture();
  await manager.createWiki('default');
  const host = (await manager.getWikiHost('default'))!;
  const guide = join(folder, 'Guide.tid');
  writeFileSync(guide, 'title: Guide\ntags: $:/tags/AI/Prompt/Describe\n\nexternal');
  const catalog = (await host.resolveConversationTools('chat')).find(tool => tool.name === 'wiki-catalog')!;
  const read = () => catalog.execute({ operation: 'read', title: 'Guide' }, { conversationId: 'chat' });
  await expect(read()).resolves.toMatchObject({ text: 'external' });
  unlinkSync(guide);
  await expect(read()).rejects.toThrow('changed');
  expect((await host.resolveConversationTools('chat')).some(tool => tool.name === 'wiki-catalog')).toBe(false);
});

it('uses TW metadata and shared imports without deleting sibling tiddlers', async () => {
  const { manager, folder } = fixture();
  await manager.createWiki('default');
  const sub = join(folder, 'sub');
  mkdirSync(sub);
  const file = join(sub, 'doc.txt');
  writeFileSync(file, 'body');
  writeFileSync(`${file}.meta`, 'title: Document\ntags: [[two words]]');
  expect(await manager.getTiddler('default', 'Document')).toMatchObject({ tags: ['two words'], text: 'body' });
  writeFileSync(`${file}.meta`, 'title: New');
  expect(await manager.getTiddler('default', 'Document')).toBeNull();
  expect(await manager.getTiddler('default', 'New')).toMatchObject({ text: 'body' });
  const shared = join(folder, 'shared.json');
  writeFileSync(shared, JSON.stringify([{ title: 'One' }, { title: 'Two' }]));
  await expect(manager.deleteTiddler('default', 'One')).rejects.toThrow('shared file');
  writeFileSync(shared, JSON.stringify([{ title: 'Two' }]));
  expect(await manager.getTiddler('default', 'One')).toBeNull();
  expect(await manager.getTiddler('default', 'Two')).toBeTruthy();
});

it('commits only successful adaptor operations, once, and recovers after a rejected write', async () => {
  const { manager } = fixture();
  const tw = await manager.withWikiInstance('default', instance => instance as LiveWiki);
  const save = vi.spyOn(tw.syncadaptor, 'saveTiddler');
  const remove = vi.spyOn(tw.syncadaptor, 'deleteTiddler');
  await manager.setTiddler('default', { title: 'Note', text: 'saved' });
  expect(tw.syncer.isDirty()).toBe(false);
  await manager.getTiddler('default', 'Note');
  expect(save).toHaveBeenCalledOnce();
  save.mockImplementationOnce((_, done) => {
    done(new Error('disk full'));
  });
  await expect(manager.setTiddler('default', { title: 'Note', text: 'failed' })).rejects.toThrow('disk full');
  remove.mockImplementationOnce((_, done) => {
    done(new Error('locked'));
  });
  await expect(manager.deleteTiddler('default', 'Note')).rejects.toThrow('locked');
  remove.mockImplementationOnce((_, done) => {
    done(); // The adaptor swallowed an unlink error and retained boot.files.
  });
  await expect(manager.deleteTiddler('default', 'Note')).rejects.toThrow('could not delete');
  expect(await manager.getTiddler('default', 'Note')).toMatchObject({ text: 'saved' });
  expect(await manager.deleteTiddler('default', 'Note')).toBe(true);
  expect(await manager.getTiddler('default', 'Note')).toBeNull();
  expect(tw.syncer.isDirty()).toBe(false);
  expect(save).toHaveBeenCalledTimes(2);
  expect(remove).toHaveBeenCalledTimes(3);
});
