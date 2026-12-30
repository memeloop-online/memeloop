import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TiddlyWikiWikiManager } from '../wikiManager.js';

const bootWiki = vi.hoisted(() => vi.fn());
vi.mock('@memeloop/tiddlywiki/node', () => ({ bootWiki }));

type Fields = Record<string, unknown> & { title?: string; type?: string; text?: string; tags?: any };

function makeMockTiddlyWiki(args: {
  getTiddlerMap: Record<string, Fields | undefined>;
  filterTiddlersImpl: (filterStr: string) => string[];
}) {
  const { getTiddlerMap, filterTiddlersImpl } = args;
  const wiki = {
    getTiddler: (title: string) => {
      const v = getTiddlerMap[title];
      if (!v) return undefined;
      return { fields: v as any };
    },
    addTiddler: vi.fn(),
    search: vi.fn(() => ['t1']),
    filterTiddlers: (filterStr: string) => {
      return filterTiddlersImpl(filterStr);
    },
  };

  class Tiddler {
    fields: Fields;
    constructor(fields: Fields) {
      this.fields = fields;
    }
  }

  const instance = { wiki, Tiddler };

  return { instance, wiki };
}

describe('wikiManager', () => {
  const tmpDirs: string[] = [];
  let basePath = '';

  beforeEach(() => {
    bootWiki.mockReset();
    basePath = fs.mkdtempSync(path.join(os.tmpdir(), 'memeloop-wiki-'));
    tmpDirs.push(basePath);
  });

  afterEach(() => {
    for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
    tmpDirs.length = 0;
  });

  it('discovers only direct Wiki folders without booting or following junctions', () => {
    const manager = new TiddlyWikiWikiManager(basePath);
    const folder = path.join(basePath, 'notes');
    fs.mkdirSync(folder);
    fs.mkdirSync(path.join(basePath, 'empty'));
    fs.symlinkSync(folder, path.join(basePath, 'alias'), 'junction');
    expect(manager.listWorkspaces()).toEqual([]);
    fs.writeFileSync(path.join(folder, 'tiddlywiki.info'), '{}');
    expect(manager.listWorkspaces()).toEqual([{ workspaceId: 'notes', title: 'notes' }]);
    expect(bootWiki).not.toHaveBeenCalled();
  });

  it('does not boot an incidental directory without a Wiki', async () => {
    fs.mkdirSync(path.join(basePath, 'default'));
    const manager = new TiddlyWikiWikiManager(basePath);
    expect(await manager.getWikiHost('default')).toBeUndefined();
    expect(await manager.listAgentDefinitionsFromWiki('default')).toEqual([]);
    expect(bootWiki).not.toHaveBeenCalled();
  });

  it('boots wiki, caches, and supports get/set/list/search/agentDefinitions', async () => {
    const wikiId = 'default';
    const wikiDir = path.join(basePath, wikiId);
    fs.mkdirSync(wikiDir, { recursive: true });
    fs.writeFileSync(path.join(wikiDir, 'tiddlywiki.info'), '{}');

    const persona = { id: 'agent-x', name: 'X', description: '', contributions: { prompts: [] } };
    const getTiddlerMap: Record<string, Fields | undefined> = {
      t1: { title: 't1', type: 'text/plain', tags: ['tag1'], text: 'hello', modified: '2026-01-01' },
      t2: { title: 't2', type: 'text/plain', tags: ['$:/tags/MemeLoop/AgentDefinition'], text: JSON.stringify(persona), modified: '2026-02-01' },
      incomplete: { title: 'incomplete', type: 'text/plain', tags: ['$:/tags/MemeLoop/AgentDefinition'], text: '{"id":"incomplete"}' },
      invalid: { title: 'invalid', type: 'text/plain', tags: ['$:/tags/MemeLoop/AgentDefinition'], text: 'not-json', modified: '2026-03-01' },
    };

    const mock = makeMockTiddlyWiki({
      getTiddlerMap,
      filterTiddlersImpl: (filterStr) => {
        expect(filterStr).toBe('[all[tiddlers]!is[system]sort[title]]');
        return ['t1', 't2', 'invalid', 'incomplete'];
      },
    });

    bootWiki.mockResolvedValue(mock.instance);

    const warn = vi.fn();
    const manager = new TiddlyWikiWikiManager(basePath, { logger: { warn } });

    // getTiddler found / not found
    const t1 = await manager.getTiddler(wikiId, 't1');
    expect(bootWiki).toHaveBeenCalledWith({ path: wikiDir });
    expect(t1?.title).toBe('t1');

    const missing = await manager.getTiddler(wikiId, 'missing');
    expect(missing).toBeNull();

    // setTiddler defaults title to "" when missing (branch)
    await manager.setTiddler(wikiId, { text: 'x', type: 'text/plain', tags: [] } as any);
    expect((mock.wiki.addTiddler as any).mock.calls.length).toBe(1);

    // listTiddlers branches: default/tag/type
    await manager.listTiddlers(wikiId);
    const listTag = await manager.listTiddlers(wikiId, { tag: 'tag1' });
    expect(listTag.length).toBe(1);
    const listType = await manager.listTiddlers(wikiId, { type: 'text/plain' });
    expect(listType.map(t => t.title)).toEqual(['t1', 't2', 'invalid', 'incomplete']);
    expect(await manager.listTiddlers(wikiId, { tag: 'tag1', type: 'application/json' })).toEqual([]);

    // Search input stays literal instead of being interpolated into a TW filter.
    const res = await manager.search(wikiId, 'a]b\\c');
    expect(res.length).toBeGreaterThan(0);
    expect(mock.wiki.search).toHaveBeenCalledWith('a]b\\c', { field: ['title', 'text', 'tags'] });

    // listAgentDefinitionsFromWiki parses valid JSON only
    const agents = await manager.listAgentDefinitionsFromWiki(wikiId);
    expect(agents).toStrictEqual([persona]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("wiki agent definition tiddler 'invalid' contains invalid JSON"),
      expect.any(Error),
    );

    // clearWikiCache(wikiId) and cache reload
    expect(bootWiki).toHaveBeenCalledOnce();
    manager.clearWikiCache(wikiId);
    await manager.getTiddler(wikiId, 't1');
    expect(bootWiki).toHaveBeenCalledTimes(2);

    // clearWikiCache() clears all
    manager.clearWikiCache();
    await manager.getTiddler(wikiId, 't1');
    expect(bootWiki).toHaveBeenCalledTimes(3);
  });

  it('does not mutate an instance evicted while it was loading', async () => {
    fs.mkdirSync(path.join(basePath, 'default'));
    fs.writeFileSync(path.join(basePath, 'default', 'tiddlywiki.info'), '{}');
    const mock = makeMockTiddlyWiki({ getTiddlerMap: {}, filterTiddlersImpl: () => [] });
    bootWiki.mockResolvedValue(mock.instance);
    const manager = new TiddlyWikiWikiManager(basePath);
    const pending = manager.setTiddler('default', { title: 'Note', text: 'changed' });
    manager.clearWikiCache('default');
    await expect(pending).rejects.toThrow('Wiki unavailable');
    expect(mock.wiki.addTiddler).not.toHaveBeenCalled();
  });

  it('rejects wikiId path escaping base directory', async () => {
    fs.mkdirSync(path.join(basePath, 'safe'), { recursive: true });

    const manager = new TiddlyWikiWikiManager(basePath);
    await expect(manager.getTiddler('../evil', 'x')).rejects.toThrow('wikiId escapes base path');
    expect(bootWiki).not.toHaveBeenCalled();
  });
});
