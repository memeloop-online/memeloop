import { describe, expect, it, vi } from 'vitest';
import type { PortableLlmRequest } from 'memeloop';
import type { WikiInstance } from './types.js';
import { createWikiProviderHost, parseWikiProviderDefinition, wikiProviderTag } from './providers.js';

const model = {
  modelId: 'writer', wireModelId: 'writer-v1', apiMode: 'chat-completions',
  limit: { context: 32768 }, reasoning: true, reasoningEfforts: ['low', 'medium'],
  requestDefaults: { reasoningEffort: 'low' },
};
const config = { plugin: 'example', id: 'local', name: 'Writer', baseUrl: 'https://example.org/v1', models: [model] };

describe('Wiki provider declarations', () => {
  it('does not accept transport credentials or inconsistent reasoning defaults', () => {
    for (const input of [{ ...config, apiKey: 'invalid' }, { ...config, models: [{ ...model, reasoning: false }] }]) {
      expect(parseWikiProviderDefinition('notes', JSON.stringify(input))).toBeUndefined();
    }
  });
});

type TestWiki = WikiInstance & {
  boot: { argv: string[]; boot(done: () => void): void };
  preloadTiddler(fields: Record<string, unknown>): void;
};
const { TiddlyWiki } = await vi.importActual<{ TiddlyWiki(): TestWiki }>('tiddlywiki');
async function collect(parts: AsyncIterable<unknown>) {
  const result = [];
  for await (const part of parts) result.push(part);
  return result;
}

async function fixture(module = false) {
  const instance = TiddlyWiki();
  instance.boot.argv = ['--version'];
  const title = 'Writer';
  const entry = 'writer.js';
  instance.preloadTiddler({ title, tags: [wikiProviderTag], text: JSON.stringify(config), ...(module && { 'ai-entry': entry }) });
  if (module) instance.preloadTiddler({
    title: entry, type: 'application/javascript', 'module-type': 'ai-provider',
    text: "exports.execute = (input, { $tw }) => {" +
      "if (Object.keys(input).length !== 3) throw Error('unexpected fields');" +
      "return input.phase === 'request' ? [...input.messages, {role:'user',content:$tw.wiki.getTiddler('State').fields.text}] : input.text.toUpperCase() }",
  });
  await new Promise<void>(resolve => { instance.boot.boot(resolve); });
  const options = { instance, workspaceId: 'notes' };
  const host = createWikiProviderHost({ ...options, access: 'trusted' });
  const [{ account, revision }] = host.list();
  const { providerId } = account;
  const selection = { providerId, revision, modelId: model.modelId, conversationId: 'chat' };
  const request: PortableLlmRequest = {
    providerId, logicalModelId: model.modelId, wireModelId: model.wireModelId, apiMode: 'chat-completions',
    conversationId: 'chat', messages: [{ role: 'user', content: 'hello' }],
  };
  const chat = vi.fn((_input: PortableLlmRequest) => 'answer');
  const grant = {
    revision, account: { ...account, providerId: 'owner' }, provider: { name: providerId, chat }, isCurrent: () => true,
  };
  return { host, options, selection, request, grant, chat, wiki: instance.wiki };
}

it('delivers the registered route through the live trusted module only with separate approval', async () => {
  const { host, selection, options, wiki, grant, chat, request } = await fixture(true);
  expect(createWikiProviderHost(options).list()).toEqual([]);
  await expect(host.resolve(selection, async () => grant)).rejects.toThrow('unavailable');
  const route = await host.resolve(selection, async () => ({ ...grant, trustedModuleRevision: selection.revision }));
  expect(route).toMatchObject({ limit: model.limit, parameters: model.requestDefaults, catalogModel: { reasoning: true } });
  wiki.addTiddler({ title: 'State', text: 'live' });
  expect(await collect(await route.provider.chat(request) as AsyncIterable<unknown>)).toEqual([
    { type: 'text-delta', id: 'wiki', text: 'ANSWER' },
  ]);
  expect(chat).toHaveBeenCalledWith(expect.objectContaining({ reasoningEffort: 'low', messages: [...request.messages, { role: 'user', content: 'live' }] }));
  wiki.addTiddler({ title: 'writer.js', text: 'changed' });
  await expect(collect(await route.provider.chat(request) as AsyncIterable<unknown>)).rejects.toThrow('unavailable');
  expect(chat).toHaveBeenCalledTimes(1);
});

it('requires the pinned selection and owner grant, including after an asynchronous approval', async () => {
  const { host, selection, grant, wiki } = await fixture();
  const authorize = vi.fn(async () => grant);
  await expect(host.resolve({ ...selection, revision: 'old' }, authorize)).rejects.toThrow('unavailable');
  expect(authorize).not.toHaveBeenCalled();
  await expect(host.resolve(selection, async () => ({ ...grant, revision: 'old' }))).rejects.toThrow('unavailable');
  await expect(host.resolve(selection, async () => {
    wiki.addTiddler({ title: 'Writer', tags: [wikiProviderTag], text: JSON.stringify({ ...config, name: 'edited' }) });
    return grant;
  })).rejects.toThrow('unavailable');
});

it.each(['offline', 'revoke', 'abort'])('stops delivery and closes the transport on %s', async change => {
  const { host, selection, grant, request } = await fixture();
  const controller = new AbortController();
  let current = true;
  const closed = vi.fn();
  const route = await host.resolve({ ...selection, signal: controller.signal }, async () => ({
    ...grant, isCurrent: () => current,
    provider: { ...grant.provider, async *chat(input) {
      expect(input.signal).toBe(controller.signal);
      try {
        for (const text of ['first', 'second']) yield { type: 'text-delta' as const, id: '1', text };
      } finally { closed(); }
    } },
  }));
  const parts = (await route.provider.chat(request) as AsyncIterable<unknown>)[Symbol.asyncIterator]();
  expect(await parts.next()).toMatchObject({ value: { text: 'first' } });
  if (change === 'abort') controller.abort();
  else if (change === 'offline') host.dispose();
  else current = false;
  await expect(parts.next()).rejects.toThrow();
  expect(closed).toHaveBeenCalledOnce();
});
