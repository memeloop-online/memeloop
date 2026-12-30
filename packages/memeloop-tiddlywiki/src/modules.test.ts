import { describe, expect, it, vi } from 'vitest';
import { createWikiModules } from './modules.js';
import type { WikiInstance } from './types.js';

type TestWiki = WikiInstance & {
  boot: { argv: string[]; boot(done: () => void): void };
  preloadTiddler(fields: Record<string, unknown>): void;
  wiki: {
    deleteTiddler(title: string): void;
    setText(title: string, field: string, index: undefined, value: string): void;
  };
  modules: { define(title: string, type: string, source: string): void };
};
const { TiddlyWiki } = await vi.importActual<{ TiddlyWiki(): TestWiki }>('tiddlywiki');
const toolTitle = '$:/plugins/example/wiki/lookup.js';
const hookTitle = '$:/plugins/example/wiki/Review';
const hookKey = '$:/plugins/example/wiki/review.js';
const parameters = {
  type: 'object',
  properties: { count: { type: 'integer' }, flag: { type: 'boolean', default: true } },
  required: ['count'],
  additionalProperties: false,
};
const tool = {
  title: toolTitle,
  type: 'application/javascript',
  'module-type': 'ai-tool',
  tags: ['$:/tags/AI/Tool'],
  name: 'lookup',
  description: 'Look up notes',
  language: 'zh-Hans',
  parameters: JSON.stringify(parameters),
  text: `$tw.wiki.addTiddler({title: 'Tool loaded'});
    exports.execute = async (args, { $tw, workspaceId, signal }) => {
      return [workspaceId, args, $tw.wiki.getTiddler('State').fields.text, signal.aborted];
    };`,
};
const hook = { title: hookTitle, tags: ['$:/tags/AI/Hook'], 'ai-hook': 'example.review@2', 'ai-entry': hookKey };
const handler = {
  title: hookKey,
  type: 'application/javascript',
  'module-type': 'ai-hook',
  text: `$tw.wiki.addTiddler({title: 'Hook loaded'});
    exports.execute = async (input, { $tw, workspaceId, signal }) => {
      if (input === 'wait') await new Promise(done => signal.addEventListener('abort', done, {once: true}));
      return [workspaceId, input, $tw.wiki.getTiddler('State').fields.text];
    };`,
};

async function boot(extra: Record<string, unknown>[] = [], source = tool.text) {
  const instance = TiddlyWiki();
  instance.boot.argv = ['--version'];
  instance.preloadTiddler({
    title: '$:/plugins/example/wiki',
    type: 'application/json',
    'plugin-type': 'plugin',
    text: JSON.stringify({
      tiddlers: {
        [toolTitle]: { ...tool, text: source },
        [hookTitle]: hook,
        [hookKey]: handler,
      },
    }),
  });
  for (const entry of extra) instance.preloadTiddler(entry);
  await new Promise<void>(resolve => {
    instance.boot.boot(resolve);
  });
  instance.wiki.addTiddler({ title: 'State', text: 'live' });
  return { instance, wiki: instance.wiki, ...createWikiModules(instance, 'notes') };
}

// Each case boots a real wiki; checking changed JS also needs a second boot.
describe('native TiddlyWiki AI modules', { timeout: 30_000 }, () => {
  it('lists only public fields without running JS, then validates before loading the tool', async () => {
    const host = await boot();
    const [descriptor] = host.listTools();
    expect(descriptor).toEqual({
      title: toolTitle,
      source: { type: 'ai-tool', origin: 'shadow', pluginTitle: '$:/plugins/example/wiki', tiddlerTitle: toolTitle, language: 'zh-Hans' },
      name: tool.name,
      description: tool.description,
      language: 'zh-Hans',
      parameters,
      revision: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(host.listTools()).toEqual([descriptor]);
    const inherited = Object.create({ count: 1 }) as Record<string, unknown>;
    for (const input of [{}, { count: '2' }, { count: 1, other: true }, inherited]) {
      await expect(host.executeTool(descriptor, input)).rejects.toThrow(/arguments/);
    }
    expect(host.wiki.getTiddler('Tool loaded')).toBeUndefined();
    const input = { count: 2 };
    const result = await host.executeTool(structuredClone(descriptor), input);
    expect(result).toEqual(['notes', { count: 2 }, 'live', false]);
    expect(Object.getPrototypeOf(result)).toBe(Array.prototype);
    expect(input).toEqual({ count: 2 });
    expect(host.wiki.getTiddler('Tool loaded')).toBeDefined();
  });

  it('skips malformed tools independently and rejects pointers, drafts, aliases and late registrations', async () => {
    const schemas = [
      '{',
      '[]',
      '{"type":"string"}',
      '{"type":"object","$async":true}',
      '{"type":"object","required":2}',
      '{"type":"object","unknownKeyword":true}',
      '{"type":"object","$ref":"missing"}',
    ];
    const host = await boot([
      ...schemas.map((schema, index) => ({ ...tool, title: `Invalid ${index}`, parameters: schema })),
      { ...tool, title: 'Old', 'module-type': 'tidgi-ai-tool' },
      { ...tool, title: 'Wrong type', type: 'text/plain' },
      { ...tool, title: 'Hidden', tags: [] },
      { ...tool, title: 'Draft', 'draft.of': toolTitle, 'draft.title': toolTitle },
      { ...tool, title: 'Bad name', name: 'two words' },
      { ...tool, title: 'Missing description', description: ' ' },
      { ...tool, title: './relative.js' },
      { ...tool, title: 'Local', language: 'not a language', name: 'local', 'list-before': toolTitle },
      { ...handler, title: './review.js' },
    ]);
    const { wiki, instance } = host;
    wiki.addTiddler({ title: 'Pointer', tags: tool.tags, kind: 'module', module: toolTitle, name: 'old', description: 'old', parameters: tool.parameters });
    wiki.addTiddler({ ...tool, title: 'Later' });
    instance.modules.define('Later', 'ai-tool', tool.text);
    for (const key of ['node:fs', './review.js', hookKey.slice(0, -3), toolTitle, 'Later']) {
      wiki.addTiddler({ ...hook, title: `Invalid ${key}`, 'ai-entry': key });
    }
    for (const point of ['before', '@1', 'two words@1', 'review@01', 'review@0', 'review@1@2']) {
      wiki.addTiddler({ ...hook, title: `Point ${point}`, 'ai-hook': point });
    }
    expect(host.listTools().map(entry => [entry.title, entry.language])).toEqual([['Local', 'und'], [toolTitle, 'zh-Hans']]);
    expect(host.listHooks().map(entry => entry.title)).toEqual([hookTitle]);
    expect(wiki.getTiddler('Tool loaded')).toBeUndefined();
    expect(wiki.getTiddler('Hook loaded')).toBeUndefined();
  });

  it('pins metadata, schema, workspace and shadow ownership without exposing a mutable cached descriptor', async () => {
    const host = await boot();
    const [before] = host.listTools();
    const input = { count: 1 };
    const other = createWikiModules(host.instance, 'other');
    await expect(other.executeTool(before, input)).rejects.toThrow(/changed/);
    const altered = structuredClone(before);
    altered.parameters.required = [];
    await expect(host.executeTool(altered, {})).rejects.toThrow(/changed/);
    await expect(host.executeTool({ ...before, name: 'forged' }, input)).rejects.toThrow(/changed/);
    expect(host.listTools()).toEqual([before]);
    host.wiki.addTiddler(host.wiki.getTiddler(toolTitle));
    const [local] = host.listTools();
    expect(local.revision).not.toBe(before.revision);
    await expect(host.executeTool(before, input)).rejects.toThrow(/changed/);
    host.wiki.setText(toolTitle, 'language', undefined, 'en');
    await expect(host.executeTool(local, input)).rejects.toThrow(/changed/);
    const [english] = host.listTools();
    expect(english.language).toBe('en');
    host.wiki.setText(toolTitle, 'description', undefined, 'New');
    await expect(host.executeTool(english, input)).rejects.toThrow(/changed/);
    host.wiki.setText(toolTitle, 'parameters', undefined, '{');
    expect(host.listTools()).toEqual([]);
    await expect(host.executeTool(before, input)).rejects.toThrow(/changed/);
    host.wiki.deleteTiddler(toolTitle);
    expect(host.listTools()).toEqual([before]);
    expect(host.wiki.getTiddler('Tool loaded')).toBeUndefined();
  });

  it('requires a new boot for JS edits and rejects changed registry entries even with identical text', async () => {
    const host = await boot();
    const [before] = host.listTools();
    const source = 'exports.execute = () => 42;';
    host.wiki.setText(toolTitle, 'text', undefined, source);
    expect(host.listTools()).toEqual([]);
    await expect(host.executeTool(before, { count: 1 })).rejects.toThrow(/changed/);
    const fresh = await boot([], source);
    const [after] = fresh.listTools();
    await expect(fresh.executeTool(before, { count: 1 })).rejects.toThrow(/changed/);
    await expect(fresh.executeTool(after, { count: 1 })).resolves.toBe(42);
    const { titles } = fresh.instance.modules;
    titles[toolTitle] = { ...titles[toolTitle] };
    await expect(fresh.executeTool(after, { count: 1 })).rejects.toThrow(/changed/);
  });

  it('checks the live hook declaration and entry, passes the signal and discards a late result', async () => {
    const host = await boot();
    const [descriptor] = host.listHooks();
    expect(descriptor).toEqual({ title: hookTitle, point: hook['ai-hook'], revision: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const reason = new Error('stopped');
    await expect(host.executeHook(descriptor, null, AbortSignal.abort(reason))).rejects.toBe(reason);
    await expect(host.executeTool(host.listTools()[0], { count: 1 }, AbortSignal.abort(reason))).rejects.toBe(reason);
    await expect(host.executeHook({ ...descriptor, point: 'other@1' }, {})).rejects.toThrow(/changed/);
    for (const title of [hookTitle, hookKey]) {
      host.wiki.addTiddler(host.wiki.getTiddler(title));
      await expect(host.executeHook(descriptor, {})).rejects.toThrow(/changed/);
      host.wiki.setText(title, 'draft.of', undefined, title);
      host.wiki.setText(title, 'draft.title', undefined, title);
      expect(host.listHooks()).toEqual([]);
      host.wiki.deleteTiddler(title);
    }
    expect(host.wiki.getTiddler('Hook loaded')).toBeUndefined();
    expect(host.wiki.getTiddler('Tool loaded')).toBeUndefined();
    await expect(host.executeHook(descriptor, false)).resolves.toEqual(['notes', false, 'live']);
    const controller = new AbortController();
    const pending = host.executeHook(descriptor, 'wait', controller.signal);
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    host.wiki.setText(hookKey, 'text', undefined, 'exports.execute = () => 42;');
    await expect(host.executeHook(descriptor, true)).rejects.toThrow(/changed/);
  });
});
