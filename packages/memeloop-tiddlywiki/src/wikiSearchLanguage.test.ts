import { createScriptToolApi } from 'memeloop/scripts';
import { expect, it } from 'vitest';
import { createWikiHost, wikiPromptTags as tag } from './index.js';
import { bootWiki } from './node.js';

it('counts authorized Wiki languages consistently across catalog and script search pages', async () => {
  const pluginTitle = '$:/plugins/example/search';
  const js = {
    title: 'Orchid/Count.js', tags: [tag.Tool], type: 'application/javascript', 'module-type': 'ai-tool',
    name: 'orchid_count', description: 'Orchid count', language: 'EN-us', parameters: '{"type":"object"}',
    text: 'exports.execute = () => "privateMarker";',
  };
  const query = { title: 'Orchid/Find', tags: [tag.DataSource], filter: '[tag[Flower]]', language: 'fr' };
  const action = { title: 'Orchid/Add', tags: [tag.Actions], text: '<$action-setfield $tiddler="Flower"/>' };
  const instance = await bootWiki({
    tiddlers: [
      {
        title: pluginTitle, 'plugin-type': 'plugin', type: 'application/json',
        text: JSON.stringify({ tiddlers: { [js.title]: js, [query.title]: query } }),
      },
      { ...query, language: 'zh-hans' },
      action,
      { ...action, title: 'Other', language: 'bad_tag' },
      { ...query, title: 'Hidden', language: 'de' },
    ],
  });
  const host = createWikiHost({ instance, workspaceId: 'flowers', access: 'trusted', visible: title => title !== 'Hidden' });
  const authorized = await host.resolveConversationTools('session');
  const generic = authorized.filter(tool => !tool.source).length;
  expect(generic).toBeGreaterThan(0);
  expect(authorized).toHaveLength(generic + 4);
  const tools = createScriptToolApi({
    list: () => authorized,
    async call(name, input, signal) {
      const tool = authorized.find(candidate => candidate.name === name);
      if (!tool) throw new Error('Unavailable');
      return tool.execute(input, { conversationId: 'session', signal });
    },
  }, new AbortController().signal);

  const sources = [];
  for (const offset of [0, 1, 2]) {
    const page = { offset, limit: 1 };
    const catalog = await tools.call('wiki-catalog', { operation: 'search', query: 'orchid', ...page });
    const result = await tools.search('orchid', page);
    expect(catalog).toMatchObject({ total: 3, missed: 1, missedByLanguage: { und: 1 } });
    expect(result).toMatchObject({ total: 3, missed: generic + 1, missedByLanguage: { und: generic + 1 } });
    for (const response of [catalog, result]) {
      expect(response).toHaveProperty('items.length', 1);
      if (offset < 2) expect(response).toHaveProperty('nextOffset', offset + 1);
      else expect(response).not.toHaveProperty('nextOffset');
      expect(JSON.stringify(response)).not.toContain('privateMarker');
    }
    sources.push(result.items[0].source);
  }
  expect(sources).toEqual(expect.arrayContaining([
    { type: 'ai-tool', tiddlerTitle: js.title, origin: 'shadow', pluginTitle, language: 'en-US' },
    { type: 'DataSource', tiddlerTitle: query.title, origin: 'override', pluginTitle, language: 'zh-Hans' },
    { type: 'Actions', tiddlerTitle: action.title, origin: 'local', language: 'und' },
  ]));

  const empty = { items: [], total: 0 };
  const languages = { 'en-US': 1, 'zh-Hans': 1, und: 2 };
  expect(await tools.call('wiki-catalog', { operation: 'search', query: 'privateMarker', fullText: true }))
    .toEqual({ ...empty, missed: 4, missedByLanguage: languages });
  expect(await tools.search('privateMarker')).toEqual({
    ...empty, missed: 4 + generic, missedByLanguage: { ...languages, und: 2 + generic },
  });
}, 30_000);
