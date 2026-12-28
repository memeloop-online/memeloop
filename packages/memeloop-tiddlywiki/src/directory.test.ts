import { describe, expect, it, vi } from 'vitest';
import { createWikiDirectory, createWikiHost, wikiOperations, wikiPromptTags as tag } from './index.js';
import { bootWiki } from './node.js';

const source = '$:/plugins/example/calendar';
const intro = { title: 'Introduction', tags: [tag.Describe], language: 'en', text: 'Plan {{Topic}}.' };
const action = {
  title: 'Calendar/Add',
  tags: [tag.Actions],
  language: 'zh-Hans',
  caption: '新建日程',
  description: '传入 caption 和 startDate（ISO 8601）',
  text: '跨日 {{Topic}}\n\n<$action-setfield $tiddler="Scheduled" caption=<<caption>> startDate=<<startDate>>/>',
};
const query = {
  title: 'Calendar/Find',
  tags: [tag.DataSource],
  type: 'text/plain',
  language: 'en',
  caption: 'Find events',
  description: 'Includes overnight events',
  filter: '[tag[Event]sort[title]]',
  text: 'Keep {{Topic}} as is.',
};
const js = {
  title: `${source}/find.js`,
  tags: [tag.Tool],
  type: 'application/javascript',
  'module-type': 'ai-tool',
  language: 'xx_INVALID',
  name: 'calendar_total',
  description: 'Total',
  parameters: '{"type":"object"}',
  text: 'exports.execute = () => "private module body";',
};
async function setup() {
  const instance = await bootWiki({
    tiddlers: [
      { title: 'Topic', text: 'meetings' },
      { title: 'B', tags: ['Event'] },
      { title: 'A', tags: ['Event'] },
      { title: 'Draft', tags: [tag.Describe], 'draft.of': 'Introduction', 'draft.title': 'Introduction', text: 'draft' },
      { title: `${source}/Unowned`, tags: [tag.DataSource], caption: 'Loose', filter: '[tag[Event]]' },
      {
        title: source,
        'plugin-type': 'plugin',
        type: 'application/json',
        text: JSON.stringify({ tiddlers: Object.fromEntries([intro, query, action, js].map(item => [item.title, item])) }),
      },
    ],
  });
  const options = { instance, workspaceId: 'calendar', access: 'trusted' as const };
  const directory = createWikiDirectory(options);
  const snapshot = directory.snapshot();
  const guide = (input: Record<string, unknown>) => directory.execute('wiki-catalog', input, snapshot.revision);
  return { instance, wiki: instance.wiki, options, snapshot, directory, guide };
}

describe('live Wiki catalog', { timeout: 30_000 }, () => {
  it('revalidates the current conversation, worker, visible titles and action revision before dispatch', async () => {
    const { wiki, instance } = await setup();
    const current = { active: true, allowed: true, show: true };
    const host = createWikiHost({
      instance,
      workspaceId: 'notes',
      access: 'trusted',
      isActive: () => current.active,
      allowConversation: id => current.allowed && id === 'one',
      visible: title => title !== js.title || current.show,
    });
    const scope = { conversationId: 'one', runId: 'test' };
    const catalog = () => host.resolveConversationTools(scope.conversationId, scope.runId);
    expect(await host.resolveConversationTools('another')).toEqual([]);
    const original = await catalog();
    expect(original.map(tool => tool.name)).toEqual(['wiki-catalog', 'wiki-run-query', 'wiki-run-action', js.name]);
    const call = original.find(tool => tool.name === 'wiki-run-action')!;
    const find = original.find(tool => tool.name === 'wiki-catalog')!;
    const module = original.find(tool => tool.name === js.name)!;
    await expect(call.execute({ title: action.title }, { ...scope, runId: 'another' })).rejects.toThrow();
    current.show = false;
    await expect(module.execute({}, scope)).rejects.toThrow();
    await expect(find.execute({ operation: 'browse' }, scope)).rejects.toThrow('changed');
    current.show = true;
    wiki.addTiddler({ ...action, description: 'Changed description' });
    await expect(call.execute({ title: action.title }, scope)).rejects.toThrow('changed');
    const fresh = (await catalog()).find(tool => tool.name === 'wiki-catalog')!;
    await expect(fresh.execute({ operation: 'search', query: 'Changed description' }, scope)).resolves.toMatchObject({
      total: 1,
      items: [{ origin: 'override', root: source, title: action.title }],
    });
    current.allowed = false;
    await expect(fresh.execute({ operation: 'browse' }, scope)).rejects.toThrow();
    current.allowed = true;
    current.active = false;
    expect(await catalog()).toEqual([]);
    expect(wiki.getTiddler('Scheduled')).toBeUndefined();
  });

  it('only offers directory reading by default, and does not interpret untrusted WikiText', async () => {
    const { instance } = await setup();
    const host = createWikiHost({ instance, workspaceId: 'read' });
    const tools = await host.resolveConversationTools('one');
    expect(tools.map(tool => tool.name)).toEqual(['wiki-catalog']);
    expect(tools[0].guide).toContain('{{Topic}}');
    await expect(tools[0].execute({ operation: 'read', title: js.title }, { conversationId: 'one' }))
      .resolves.toMatchObject({ parameters: { type: 'object' } });
    expect(await host.resolveWorkflowHookHandlers({ conversationId: 'one', points: ['agent.beforeTurnEnd@1'] })).toEqual([]);
  });
  it('uses the actual shadow source, keeps local orphans, excludes drafts and exposes a single branch level', async () => {
    const { snapshot, guide } = await setup();
    expect(snapshot.summary).toBe(`${source} (en) Introduction: Plan meetings.`);
    expect(guide({})).toEqual(guide({ operation: 'browse' }));
    expect(guide({})).toMatchObject({
      total: 2,
      items: [
        { kind: 'local', root: 'local', count: 1, next: { operation: 'browse', root: 'local' } },
        { kind: 'plugin', root: source, count: 4, next: { operation: 'browse', root: source } },
      ],
    });
    expect(guide({ root: 'local' })).toMatchObject({
      items: [{ root: 'local', origin: 'local', caption: 'Loose', role: 'DataSource' }],
    });
    expect(guide({ operation: 'browse', root: source })).toMatchObject({ total: 4 });
    expect(guide({ operation: 'search', query: '新建' })).toMatchObject({
      items: [{ title: action.title, language: 'zh-Hans', description: action.description, root: source, role: 'Actions' }],
    });
  });

  it('counts unique misses by language before pagination and never searches JavaScript', async () => {
    const { guide } = await setup();
    expect(guide({ operation: 'search', query: 'calendar/', root: source, limit: 1 })).toMatchObject({
      total: 3,
      nextOffset: 1,
      missed: 1,
      missedByLanguage: { en: 1 },
    });
    expect(guide({ operation: 'search', query: 'meetings', root: source, limit: 1 })).toMatchObject({ total: 4, missed: 0, missedByLanguage: {} });
    expect(guide({ operation: 'search', query: '跨日', root: source, fullText: true })).toMatchObject({ total: 1, missedByLanguage: { en: 2, und: 1 } });
    expect(guide({ operation: 'search', query: 'private module body', fullText: true })).toMatchObject({ total: 0 });
    expect(guide({ operation: 'search', query: 'calendar_total' })).toMatchObject({ items: [{ name: 'calendar_total' }] });
    const definition = guide({ operation: 'read', title: js.title });
    expect(definition).toMatchObject({ parameters: { type: 'object' }, language: 'und' });
    expect(definition).not.toHaveProperty('text');
  });

  it('paginates groups, entries, search results and queries independently, and scopes reads by root', async () => {
    const { guide, directory, snapshot } = await setup();
    expect(guide({ limit: 1 })).toMatchObject({ total: 2, nextOffset: 1, items: [{ root: 'local' }] });
    expect(guide({ limit: 1, offset: 1 })).toMatchObject({ total: 2, items: [{ root: source }] });
    expect(guide({ root: source, limit: 1, offset: 1 })).toMatchObject({ total: 4, nextOffset: 2, items: [{ title: action.title }] });
    expect(guide({ operation: 'search', root: source, query: 'calendar/', offset: 2, limit: 1 }))
      .toMatchObject({ total: 3, items: [{ title: query.title }] });
    expect(guide({ operation: 'read', root: source, title: query.title })).toMatchObject({ root: source, filter: query.filter });
    expect(() => guide({ operation: 'read', root: 'local', title: query.title })).toThrow('unavailable');
    expect(() => guide({ operation: 'read', title: source })).toThrow('unavailable');
    expect(directory.execute('wiki-run-query', { title: query.title, offset: 1 }, snapshot.revision)).toEqual({ items: ['B'], total: 2 });
  });

  it('runs the published examples and rejects invalid combinations before evaluating filters or actions', async () => {
    const { wiki, guide, directory, snapshot } = await setup();
    const filter = vi.spyOn(wiki, 'filterTiddlers');
    const invoke = vi.spyOn(wiki, 'invokeActionString');
    const invalidCatalogInputs = [
      { source },
      { root: '' },
      { root: '   ' },
      { root: 1 },
      { title: query.title },
      { query: 'events' },
      { fullText: false },
      { operation: 'other' },
      { operation: 'browse', query: 'events' },
      { operation: 'browse', title: query.title },
      { operation: 'search' },
      { operation: 'search', query: '  ' },
      { operation: 'search', query: 'x', fullText: 1 },
      { operation: 'search', query: 'x', title: query.title },
      { operation: 'read' },
      { operation: 'read', title: '\n' },
      ...[{ offset: 0 }, { limit: 1 }, { fullText: false }, { query: 'x' }].map(extra => ({ operation: 'read', title: query.title, ...extra })),
      { limit: 0 },
      { limit: 101 },
      { offset: -1 },
      { limit: 1.5 },
      { offset: Number.MAX_SAFE_INTEGER + 1 },
    ];
    for (const input of invalidCatalogInputs) expect(() => guide(input)).toThrow('Invalid wiki-catalog arguments');
    for (const extra of [{ root: source }, { variables: {} }, { offset: -1 }, { limit: 0 }, { limit: 101 }]) {
      expect(() => directory.execute('wiki-run-query', { title: query.title, ...extra }, snapshot.revision)).toThrow('Invalid wiki-run-query arguments');
    }
    for (const extra of [{ root: source }, { limit: 1 }, { variables: { ['__proto__']: 'x' } }, { variables: { constructor: 'x' } }, { variables: { '': 'x' } }]) {
      expect(() => directory.execute('wiki-run-action', { title: action.title, ...extra }, snapshot.revision)).toThrow('Invalid wiki-run-action arguments');
    }
    expect(filter).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    for (const operation of snapshot.operations) {
      for (const example of wikiOperations[operation].parameters.examples) {
        expect(() => directory.execute(operation, example, snapshot.revision)).not.toThrow();
      }
    }
    expect(invoke).toHaveBeenCalledOnce();
  });

  it('does not associate unrelated local notes with a standalone introduction', async () => {
    const { wiki, directory } = await setup();
    wiki.addTiddler({ title: 'Standalone', tags: [tag.Describe], text: 'Unicorns' });
    const { revision } = directory.snapshot();
    expect(directory.execute('wiki-catalog', { operation: 'search', query: 'unicorns' }, revision))
      .toMatchObject({ total: 1, items: [{ title: 'Standalone' }] });
  });

  it('reads without invoking a query or action, and runs by title with original variables', async () => {
    const { wiki, guide, directory, snapshot } = await setup();
    const invoke = vi.spyOn(wiki, 'invokeActionString');
    const filter = vi.spyOn(wiki, 'filterTiddlers');
    expect(guide({ operation: 'read', title: query.title })).toMatchObject({ filter: query.filter, text: query.text });
    expect(guide({ operation: 'read', title: action.title })).toMatchObject({ text: expect.stringContaining('跨日 meetings') });
    expect(filter.mock.calls.some(([value]) => value === query.filter)).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
    expect(wiki.getTiddler('Scheduled')).toBeUndefined();
    expect(directory.execute('wiki-run-query', { title: query.title, limit: 1 }, snapshot.revision)).toEqual({ items: ['A'], total: 2, nextOffset: 1 });
    const variables = { caption: 'Breakfast <$action-log/>', startDate: '2026-05-07T08:00:00+08:00' };
    expect(directory.execute('wiki-run-action', { title: action.title, variables }, snapshot.revision)).toEqual({ invoked: true, title: action.title });
    expect(wiki.getTiddler('Scheduled')?.fields).toMatchObject(variables);
    expect(() => directory.execute('wiki-run-action', { title: query.title }, snapshot.revision)).toThrow();
    expect(() => directory.execute('wiki-run-action', { title: action.title, variables: { amount: 2 } }, snapshot.revision)).toThrow();
  });
});
