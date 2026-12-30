import { createScriptToolApi } from 'memeloop/scripts';
import { Ajv } from 'ajv';
import { expect, it, vi } from 'vitest';
import { assertWikiPromptInput, createWikiDirectory, createWikiHost, wikiPromptTags as tag } from './index.js';
import { bootWiki } from './node.js';

const rows = Array.from({ length: 32 }, (_, i) => 'Row-' + String(i).padStart(2, '0'));
const schema = {
  type: 'object', properties: { category: { type: 'string' } }, required: ['category'], additionalProperties: false,
};
const query = { title: 'Find', tags: [tag.DataSource], filter: '[tag<category>sort[title]]', parameters: JSON.stringify(schema) };
const scope = { conversationId: 'chat' };

async function setup() {
  const instance = await bootWiki({ tiddlers: [
    ...rows.map(title => ({ title, tags: ['Event'] })), query,
    { ...query, title: 'Strict', parameters: JSON.stringify({
      ...schema, maxProperties: 1, properties: { ...schema.properties, other: { type: 'string' } },
      not: { properties: { category: { const: 'Forbidden' } } },
    }) },
    { ...query, title: 'Collision', filter: '[tag<offset>sort[title]]', parameters: JSON.stringify({
      type: 'object', properties: { offset: { type: 'string' }, limit: { type: 'boolean' } },
      required: ['offset', 'limit'], additionalProperties: false,
    }) },
    { title: 'Act', tags: [tag.Actions], parameters: query.parameters, text: '<$action-setfield $tiddler="Saved" value=<<category>>/>' },
  ] });
  const options = { instance, workspaceId: 'test', access: 'trusted' as const };
  const tools = await createWikiHost(options).resolveConversationTools(scope.conversationId);
  const prompts = structuredClone(createWikiDirectory(options).snapshot().promptTools);
  const get = (name: string) => tools.find(tool => tool.name === name)!;
  const consent = (name: string, input: Record<string, unknown>) => {
    assertWikiPromptInput(prompts.find(p => p.name === name)!, input);
  };
  const api = createScriptToolApi({
    list: () => tools,
    async call(name, input, signal) {
      consent(name, input);
      return get(name).execute(input, { ...scope, signal });
    },
  }, new AbortController().signal);
  return { instance, get, consent, api };
}

const variables = { category: 'Event' };
const page = { offset: 25, limit: 25 };
const first = { items: rows.slice(0, 25), total: 32, nextOffset: 25 };
const last = { items: rows.slice(25), total: 32 };

it('pages 32 real rows through discovery, serialized consent and host dispatch', async () => {
  const { instance, api, consent, get } = await setup();
  const tool = await api.describe('wiki:query:Find');
  const validate = new Ajv({ strict: true }).compile(tool.parameters as Record<string, unknown>);
  const widget = vi.spyOn(instance.rootWidget, 'makeFakeWidgetWithVariables');
  const next = { ...variables, ...page };
  expect(validate(next)).toBe(true);
  consent(tool.name, next);
  await expect(api.call(tool.name, variables)).resolves.toEqual(first);
  await expect(api.call(tool.name, next)).resolves.toEqual(last);
  expect(widget).toHaveBeenLastCalledWith(variables);
  await expect(api.call(tool.name, { ...variables, limit: 2 })).resolves.toEqual({ items: rows.slice(0, 2), total: 32, nextOffset: 2 });
  for (const invalid of [
    { offset: 25 }, { ...next, extra: 1 },
    ...[-1, 0.5, '25', Number.MAX_SAFE_INTEGER + 1].map(offset => ({ ...next, offset })),
    ...[0, 101, 1.5, '7'].map(limit => ({ ...next, limit })),
  ]) {
    expect(validate(invalid)).toBe(false);
    expect(() => { consent(tool.name, invalid); }).toThrow('Invalid');
    await expect(get(tool.name).execute(invalid, scope)).rejects.toThrow('Invalid');
  }
}, 30_000);

it('validates the original object independently of controls on both paths', async () => {
  const { get, consent } = await setup();
  const tool = get('wiki:query:Strict');
  const generic = get('wiki-run-query');
  consent(tool.name, { ...variables, ...page });
  await expect(tool.execute({ ...variables, ...page }, scope)).resolves.toEqual(last);
  await expect(generic.execute({ title: 'Strict', variables, ...page }, scope)).resolves.toEqual(last);
  for (const bad of [{ ...variables, other: 'x' }, { category: 'Forbidden' }, {}]) {
    await expect(generic.execute({ title: 'Strict', variables: bad, ...page }, scope)).rejects.toThrow('Invalid');
    expect(() => { consent(tool.name, { ...bad, ...page }); }).toThrow('Invalid');
    await expect(tool.execute({ ...bad, ...page }, scope)).rejects.toThrow('Invalid');
  }
}, 30_000);

it('keeps colliding variables and offers independent paging by title; Actions stay unchanged', async () => {
  const { instance, get, consent } = await setup();
  const tool = get('wiki:query:Collision');
  const collision = { offset: 'Event', limit: false };
  expect(tool.description).toContain('wiki-run-query');
  consent(tool.name, collision);
  await expect(tool.execute(collision, scope)).resolves.toEqual(first);
  const widget = vi.spyOn(instance.rootWidget, 'makeFakeWidgetWithVariables');
  const input = { title: 'Collision', variables: collision, ...page };
  const generic = get('wiki-run-query');
  expect(new Ajv({ strict: true }).compile(generic.parameters)(input)).toBe(true);
  await expect(generic.execute(input, scope)).resolves.toEqual(last);
  expect(widget).toHaveBeenLastCalledWith({ offset: 'Event', limit: 'false' });
  const action = get('wiki:action:Act');
  expect(action.parameters).toEqual(schema);
  await expect(action.execute({ ...variables, offset: 25 }, scope)).rejects.toThrow('Invalid');
  await expect(action.execute(variables, scope)).resolves.toEqual({ invoked: true, outcome: 'unknown', title: 'Act' });
  expect(instance.wiki.getTiddler('Saved')?.fields.value).toBe('Event');
}, 30_000);
