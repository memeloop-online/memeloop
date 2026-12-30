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
async function setup(actionText = action.text) {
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
        text: JSON.stringify({ tiddlers: Object.fromEntries([intro, query, { ...action, text: actionText }, js].map(item => [item.title, item])) }),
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
  it('keeps equal captions, punctuation, lookalike names and long titles independently callable', async () => {
    const titles = ['add-event', 'addEvent', 'add%2Devent', 'add event', 'add event ', '会议', '会议'.repeat(100), '会议'.repeat(301)];
    const instance = await bootWiki({ tiddlers: titles.map(title => ({ ...action, title })) });
    const host = createWikiHost({ instance, workspaceId: 'notes', access: 'trusted' });
    const actions = (await host.resolveConversationTools('one')).filter(tool => tool.source?.type === 'Actions');
    expect(actions).toHaveLength(titles.length);
    expect(new Set(actions.map(tool => tool.name)).size).toBe(titles.length);
    for (const tool of actions) {
      expect(new TextEncoder().encode(tool.name).length).toBeLessThanOrEqual(512);
      expect(tool.name.trim()).toBe(tool.name);
      await expect(tool.execute({}, { conversationId: 'one' })).resolves.toEqual({ invoked: true, outcome: 'unknown', title: tool.source?.tiddlerTitle });
    }
  });

  it('retains the exact calendar title and directs untyped actions to their published variable notes', async () => {
    const plugin = '$:/plugins/linonetwo/tw-calendar';
    const title = `${plugin}/agent/Actions`;
    const event = { ...action, title, description: '', text: `Pass the event caption.\n\n${action.text}` };
    const instance = await bootWiki({
      tiddlers: [{ title: plugin, 'plugin-type': 'plugin', type: 'application/json', text: JSON.stringify({ tiddlers: { [title]: event } }) }],
    });
    const host = createWikiHost({ instance, workspaceId: 'notes', access: 'trusted' });
    const tools = await host.resolveConversationTools('one');
    const add = tools.find(tool => tool.source?.type === 'Actions')!;
    expect(add.name).toBe(`wiki:action:${title}`);
    expect(add.source).toEqual({ type: 'Actions', pluginTitle: plugin, origin: 'shadow', tiddlerTitle: title, language: 'zh-Hans' });
    expect(add.description).toContain('variables');
    expect(add.description).toContain('wiki-catalog');
    expect(add.description).toContain('source.tiddlerTitle');
    expect(Object.keys(add.parameters.properties as object)).toEqual(['variables']);
    const scope = { conversationId: 'one' };
    const read = tools.find(tool => tool.name === 'wiki-catalog')!;
    await expect(read.execute({ operation: 'read', title: add.source!.tiddlerTitle }, scope)).resolves.toMatchObject({
      text: expect.stringContaining('Pass the event caption.'),
    });
    await add.execute({ variables: { caption: 'Breakfast' } }, scope);
    expect(instance.wiki.getTiddler('Scheduled')?.fields.caption).toBe('Breakfast');
  });

  it('pins qualified names and provenance across caption edits, local overrides and permission changes', async () => {
    const { wiki, options } = await setup();
    let hidden: string | undefined;
    const host = createWikiHost({ ...options, visible: (_title, _role, name) => !hidden || hidden !== name });
    const scope = { conversationId: 'notes' };
    const list = () => host.resolveConversationTools(scope.conversationId);
    const tools = await list();
    const add = tools.find(tool => tool.source?.type === 'Actions')!;
    expect(add.source).toEqual({ type: 'Actions', origin: 'shadow', pluginTitle: source, tiddlerTitle: action.title, language: 'zh-Hans' });
    expect(tools.find(tool => tool.name === js.name)?.source).toEqual({ type: 'ai-tool', origin: 'shadow', pluginTitle: source, tiddlerTitle: js.title, language: 'und' });
    expect(tools.find(tool => tool.name === `wiki:query:${source}/Unowned`)?.source)
      .toEqual({ type: 'DataSource', origin: 'local', tiddlerTitle: `${source}/Unowned`, language: 'und' });
    const find = tools.find(tool => tool.source?.tiddlerTitle === query.title)!;
    await expect(find.execute({ limit: 1 }, scope)).resolves.toEqual({ items: ['A'], total: 2, nextOffset: 1 });
    await expect(find.execute({ filter: '[all[tiddlers]]' }, scope)).rejects.toThrow();
    await expect(add.execute({ title: 'Other' }, scope)).rejects.toThrow();
    await expect(add.execute({ source: 'code' }, scope)).rejects.toThrow();
    hidden = add.name;
    expect((await list()).some(tool => tool.name === add.name)).toBe(false);
    await expect(add.execute({}, scope)).rejects.toThrow('changed');
    hidden = undefined;
    wiki.addTiddler({ ...action, caption: 'Renamed', plugin: 'forged' });
    await expect(add.execute({}, scope)).rejects.toThrow('changed');
    expect(wiki.getTiddler('Scheduled')).toBeUndefined();
    const refreshed = (await list()).find(tool => tool.name === add.name)!;
    expect(refreshed.source).toEqual({ ...add.source, origin: 'override' });
    await refreshed.execute({ variables: { caption: 'Breakfast' } }, scope);
    expect(wiki.getTiddler('Scheduled')?.fields.caption).toBe('Breakfast');
  });

  it('executes declared arguments as variables, never as filter syntax, and fails closed on schema changes', async () => {
    const { options, wiki } = await setup();
    const parameters = { type: 'object', properties: { category: { type: 'string' } }, required: ['category'], additionalProperties: false };
    const entry = { ...query, parameters: JSON.stringify(parameters), filter: '[tag<category>sort[title]]' };
    wiki.addTiddler(entry);
    const host = createWikiHost(options);
    const scope = { conversationId: 'chat' };
    const list = () => host.resolveConversationTools('chat');
    const tool = (await list()).find(item => item.source?.tiddlerTitle === query.title)!;
    expect(tool.parameters).toEqual({
      ...parameters,
      properties: {
        ...parameters.properties,
        offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: 'Start at 0 or pass nextOffset from the previous page of the same request.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 25, description: 'Maximum number of items per page.' },
      },
    });
    await expect(tool.execute({ category: 'Event' }, scope)).resolves.toEqual({ items: ['A', 'B'], total: 2 });
    await expect(tool.execute({ category: 'Event]] [all[tiddlers' }, scope)).resolves.toEqual({ items: [], total: 0 });
    await expect(tool.execute({ category: 'Event', progress: 1 }, scope)).rejects.toThrow('Invalid');
    await expect(tool.execute({}, scope)).rejects.toThrow('Invalid');
    wiki.addTiddler({ ...entry, parameters: '{"type":"object"}' });
    await expect(tool.execute({ category: 'Event' }, scope)).rejects.toThrow('changed');
    wiki.addTiddler({ ...entry, parameters: '{' });
    const updated = await list();
    expect(updated.some(item => item.name === tool.name)).toBe(false);
    await expect(updated[0].execute({ operation: 'read', title: query.title }, scope)).resolves.toMatchObject({ role: 'Documentation' });
  });

  it('keeps malformed contributions readable without publishing a query or action', async () => {
    const instance = await bootWiki({
      tiddlers: [
        { title: 'Guide only', tags: [tag.DataSource], text: 'Reference for meetings' },
        { title: 'Blank filter', tags: [tag.DataSource], filter: ' \n ' },
        { title: 'Broken syntax', tags: [tag.DataSource], filter: '[tag[Event]', text: 'Calendar notes' },
        { title: 'No action', tags: [tag.Actions], description: 'Still being written' },
        { title: 'Blank action', tags: [tag.Actions], text: '\n\t' },
      ],
    });
    const scope = { conversationId: 'one' };
    const host = createWikiHost({ instance, workspaceId: 'demo', access: 'trusted' });
    const tools = await host.resolveConversationTools(scope.conversationId);
    expect(tools.map(tool => tool.name)).toEqual(['wiki-catalog']);
    const catalog = tools[0];
    expect(catalog.guide).toBeUndefined();
    await expect(catalog.execute({ root: 'local' }, scope)).resolves.toMatchObject({
      total: 5,
      items: Array.from({ length: 5 }, () => ({ role: 'Documentation' })),
    });
    await expect(catalog.execute({ operation: 'read', title: 'Guide only' }, scope)).resolves.toMatchObject({
      role: 'Documentation',
      declaredRole: 'DataSource',
      text: 'Reference for meetings',
    });
    await expect(catalog.execute({ operation: 'search', query: 'still being' }, scope)).resolves.toMatchObject({
      items: [{ title: 'No action', role: 'Documentation', declaredRole: 'Actions' }],
    });
    await expect(catalog.execute({ operation: 'read', title: 'Broken syntax' }, scope)).resolves.not.toHaveProperty('filter');
    const read = createWikiHost({ instance, workspaceId: 'demo', visible: (_, role) => role === 'DataSource' });
    const [filtered] = await read.resolveConversationTools(scope.conversationId);
    await expect(filtered.execute({}, scope)).resolves.toMatchObject({ items: [{ count: 3 }] });
    await expect(filtered.execute({ operation: 'read', title: 'No action' }, scope)).rejects.toThrow('unavailable');
  });

  it('rejects incomplete entries even when valid peers enable the operation, and rechecks edits', async () => {
    const { wiki, directory, snapshot } = await setup();
    wiki.addTiddler({ ...query, filter: ' ' });
    wiki.addTiddler({ ...action, text: '' });
    wiki.addTiddler({ ...action, title: 'Valid action' });
    const invoke = vi.spyOn(wiki, 'invokeActionString');
    const filter = vi.spyOn(wiki, 'filterTiddlers');
    const changed = directory.snapshot();
    expect(changed.operations).toEqual(['wiki-catalog', 'wiki-run-query', 'wiki-run-action']);
    expect(() => directory.execute('wiki-run-action', { title: action.title }, snapshot.revision)).toThrow('changed');
    expect(() => directory.execute('wiki-run-action', { title: action.title }, changed.revision)).toThrow('wrong role');
    expect(() => directory.execute('wiki-run-query', { title: query.title }, changed.revision)).toThrow('wrong role');
    expect(invoke).not.toHaveBeenCalled();
    expect(filter.mock.calls.some(([value]) => value === ' ')).toBe(false);
    wiki.addTiddler(query);
    const repaired = directory.snapshot();
    expect(() => directory.execute('wiki-run-query', { title: query.title }, changed.revision)).toThrow('changed');
    expect(directory.execute('wiki-run-query', { title: query.title }, repaired.revision)).toMatchObject({ items: ['A', 'B'] });
  });

  it('isolates local notes, literal escape prefixes and ordinary plugin roots on every catalog path', async () => {
    const plugins = [source, 'local', 'plugin:local', 'plugin:plugin:local', 'plugin:', 'Unusual name/%'];
    const instance = await bootWiki({
      tiddlers: [
        { title: 'Home', tags: [tag.Describe], text: 'Personal' },
        ...plugins.map((title, index) => {
          const guide = { title: `Guide ${index}`, tags: [tag.Describe], text: `Marker ${index}` };
          const data = { ...query, title: `Data ${index}` };
          return { title, 'plugin-type': 'plugin', type: 'application/json', text: JSON.stringify({ tiddlers: { [guide.title]: guide, [data.title]: data } }) };
        }),
      ],
    });
    const directory = createWikiDirectory({ instance, workspaceId: 'demo' });
    const { revision } = directory.snapshot();
    const catalog = (input: Record<string, unknown>) => directory.execute('wiki-catalog', input, revision);
    const page = catalog({});
    if (!('items' in page)) throw new Error('Expected a group page');
    const groups = page.items as Array<{ type: string; root: string; next: { root: string }; introductions: Array<{ title: string }> }>;
    for (const group of groups) expect(group).not.toHaveProperty('kind');
    expect(new Set(groups.map(group => group.root)).size).toBe(plugins.length + 1);
    expect(catalog({ root: 'local' })).toMatchObject({ total: 1, items: [{ title: 'Home' }] });
    for (const [index, plugin] of plugins.entries()) {
      const title = `Guide ${index}`;
      expect(instance.wiki.getShadowSource(title)).toBe(plugin);
      const group = groups.find(item => item.introductions.some(entry => entry.title === title))!;
      const { root } = group;
      if (plugin === source) expect(root).toBe(source);
      expect(group).toMatchObject({ type: 'plugin', count: 2, next: { operation: 'browse', root } });
      expect(catalog(group.next)).toMatchObject({ items: [{ title: `Data ${index}`, root }, { title, root }] });
      expect(catalog({ operation: 'search', query: `Marker ${index}` })).toMatchObject({ total: 2 });
      expect(catalog({ operation: 'read', title, root })).toMatchObject({ title, root });
      expect(() => catalog({ operation: 'read', title, root: 'local' })).toThrow('unavailable');
    }
  });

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
    expect(original.map(tool => tool.name)).toEqual([
      'wiki-catalog',
      'wiki-run-query',
      'wiki-run-action',
      js.name,
      `wiki:query:${source}/Unowned`,
      'wiki:action:Calendar/Add',
      'wiki:query:Calendar/Find',
    ]);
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
    expect(snapshot.summary).toBe('Wiki plugins (en):\n- calendar: Plan meetings.');
    expect(guide({})).toEqual(guide({ operation: 'browse' }));
    expect(guide({})).toMatchObject({
      total: 2,
      items: [
        { type: 'local', root: 'local', count: 1, next: { operation: 'browse', root: 'local' } },
        { type: 'plugin', root: source, count: 4, next: { operation: 'browse', root: source } },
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

  it('reports the actual title from each native create action', async () => {
    const { wiki, directory, snapshot } = await setup(
      '<$action-createtiddler $basetitle="Receipt" text="saved"><$action-sendmessage $message="tm-ai-action-result" status="success" createdTitle=<<createTiddler-title>>/></$action-createtiddler>',
    );
    const run = () => directory.execute('wiki-run-action', { title: action.title }, snapshot.revision) as { createdTitle: string };
    const first = run();
    const second = run();
    expect(first).toMatchObject({ outcome: 'success', createdTitle: 'Receipt' });
    expect(second.createdTitle).not.toBe(first.createdTitle);
    expect(wiki.getTiddler(second.createdTitle)?.fields.text).toBe('saved');
  });

  it('isolates failure, no-op and invalid reports between calls', async () => {
    const report = '<$action-sendmessage $message="tm-ai-action-result" status=<<result>> message=<<reason>>/>';
    const { directory, snapshot } = await setup(
      '<$list filter="[<result>!is[blank]]">' + report + '<$list filter="[<result>match[success]]">' + report + '</$list></$list>',
    );
    const run = (result: string, reason = 'blocked') => directory.execute('wiki-run-action', { title: action.title, variables: { result, reason } }, snapshot.revision);
    expect(run('failure')).toMatchObject({ invoked: true, outcome: 'failure', message: 'blocked' });
    for (const response of [run(''), run('bad'), run('success'), run('failure', 'x'.repeat(1025))]) {
      expect(response).toEqual({ invoked: true, title: action.title, outcome: 'unknown' });
    }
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
    expect(directory.execute('wiki-run-action', { title: action.title, variables }, snapshot.revision)).toEqual({ invoked: true, outcome: 'unknown', title: action.title });
    expect(wiki.getTiddler('Scheduled')?.fields).toMatchObject(variables);
    expect(() => directory.execute('wiki-run-action', { title: query.title }, snapshot.revision)).toThrow();
    expect(() => directory.execute('wiki-run-action', { title: action.title, variables: { amount: 2 } }, snapshot.revision)).toThrow();
  });
});

function describePlugin(root: string, text: string, language = 'zh-Hans', extra = false) {
  const title = root + '/agent/Describe';
  const guide = { title, tags: [tag.Describe], language, text };
  const other = { ...guide, title: root + '/extra', text: 'Extra' };
  return { title: root, 'plugin-type': 'plugin', type: 'application/json', text: JSON.stringify({ tiddlers: { [title]: guide, ...(extra && { [other.title]: other }) } }) };
}

const samples = [
  ['activity-log-tools', '按习惯和日期统计打卡次数、活跃天数和连续天数。'],
  ['contacts', '按姓名或姓名片段查找通讯录中的联系人。'],
  ['markdown-transformer', '将 Markdown 条目转换为太微 WikiText，可以预览结果或就地转换原条目。'],
  ['super-tag', '超级标签把多个标签的字段定义合成一张表单，可查询某个条目的字段含义、类型和可选值。'],
  ['tw-calendar', '查看日历，参考过去的作息和活动安排新日程。'],
  ['wmo', 'WMO 提供太微标准字段和官网专用字段的定义、译名与说明，可供超级标签和动态表格复用。'],
];

it('routes six sample plugin introductions to visible tools or the knowledge catalog', async () => {
  const plugins = samples.map(([name, text], index) => {
    const root = '$:/plugins/linonetwo/' + name;
    const plugin = describePlugin(root, text);
    if (name === 'wmo') return plugin;
    const data = JSON.parse(plugin.text);
    const title = root + (index === 0 ? '/find.js' : '/prompt');
    data.tiddlers[title] = { ...(index === 0 ? js : index === 4 ? action : query), title, language: index === 0 ? '' : 'zh-Hans' };
    data.tiddlers[root + '/foreign'] = { ...intro, title: root + '/foreign', text: 'English only' };
    data.tiddlers[root + '/neutral'] = { ...intro, title: root + '/neutral', language: '', text: 'Neutral' };
    return { ...plugin, text: JSON.stringify(data) };
  });
  const instance = await bootWiki({ tiddlers: plugins });
  const options = { instance, workspaceId: 'demo', access: 'trusted' as const };
  const tools = await createWikiHost(options).resolveConversationTools('demo');
  expect(tools.filter(tool => tool.source)).toHaveLength(5);
  for (const [index, plugin] of plugins.entries()) {
    const tool = tools.find(candidate => index === 5 ? candidate.name === 'wiki-catalog' : candidate.source?.pluginTitle === plugin.title);
    const expected = [samples[index][1]];
    if (index === 0) expected.push('English only');
    if (index !== 5) expected.push('Neutral');
    expect(tool).toMatchObject({ searchContext: expected.join('\n') });
  }
  const hidden = await createWikiHost({ ...options, visible: (_, role) => role !== 'Describe' && role !== 'Actions' }).resolveConversationTools('demo');
  expect(hidden.filter(tool => tool.source)).toHaveLength(4);
  for (const tool of hidden) expect(tool).not.toHaveProperty('searchContext');
});

it('compacts six real plugin shadows without shortening catalog identities', async () => {
  const plugins = samples.map(([name, text]) => describePlugin('$:/plugins/linonetwo/' + name, text, 'zh-hans'));
  const instance = await bootWiki({ tiddlers: [...plugins].reverse() });
  const directory = createWikiDirectory({ instance, workspaceId: 'demo' });
  const { summary, revision } = directory.snapshot();
  expect(summary).toBe(['Wiki plugins (zh-Hans):', ...samples.map(([name, text]) => '- ' + name + ': ' + text)].join('\n'));
  const previous = plugins.map(({ title: root }, index) => {
    const title = root + '/agent/Describe';
    expect(instance.wiki.getShadowSource(title)).toBe(root);
    const text = samples[index][1];
    expect(directory.execute('wiki-catalog', { operation: 'read', root, title }, revision)).toMatchObject({ root, title, text });
    return root + ' (zh-Hans) ' + title + ': ' + text;
  }).join('\n');
  expect([JSON.stringify(previous).length, JSON.stringify(summary).length]).toEqual([760, 320]);
});

it('qualifies only visible collisions and keeps each description on one line', async () => {
  const instance = await bootWiki({
    tiddlers: [
      describePlugin('$:/plugins/a/contacts', 'First\r\n- second', 'EN', true),
      describePlugin('$:/plugins/b/contacts', 'Other', 'en'),
      describePlugin('$:/plugins/a/calendar', '日期'),
      { ...intro, title: 'calendar', text: 'Local' },
    ],
  });
  const options = { instance, workspaceId: 'demo' };
  expect(createWikiDirectory(options).snapshot().summary).toBe([
    'Wiki plugins (en):',
    '- a/contacts: Extra',
    '- a/contacts: First - second',
    '- b/contacts: Other',
    '- calendar: Local',
    'Wiki plugins (zh-Hans):',
    '- a/calendar: 日期',
  ].join('\n'));
  const visible = (title: string) => title.startsWith('$:/plugins/a/') && title.endsWith('/Describe');
  expect(createWikiDirectory({ ...options, visible }).snapshot().summary).toBe(
    'Wiki plugins (en):\n- contacts: First - second\nWiki plugins (zh-Hans):\n- calendar: 日期',
  );
});
