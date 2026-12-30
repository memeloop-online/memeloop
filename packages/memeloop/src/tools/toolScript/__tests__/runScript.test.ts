import { describe, expect, it, vi } from 'vitest';
import { runScript, type ScriptTools } from '../../../scripts.js';
import { toolSchemaToJsonSchema } from '../../schemaRegistry.js';
import { searchCatalog } from '../catalog.js';
import { runToolScriptSchema } from '../schema.js';

describe('progressive tool discovery', () => {
  it('ranks direct hits before private context and pages stable ties', () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({
      name: 'entry-' + (11 - i).toString().padStart(2, '0'),
      searchContext: 'private ORBIT-map 星图 mcp',
    }));
    const tools = [...rows, { name: 'zzz', description: 'orbit map' }];
    const first = searchCatalog(tools, 'orbit map');
    expect(first).toMatchObject({ total: 13, nextOffset: 10, missed: 0 });
    expect(first.items).toHaveLength(10);
    const last = searchCatalog(tools, 'orbit map', { offset: first.nextOffset });
    expect(last.items).toHaveLength(3);
    expect(last.nextOffset).toBeUndefined();
    expect([...first.items, ...last.items]).toEqual([tools[12], ...rows.map(({ name }) => ({ name })).reverse()]);
    expect(searchCatalog(rows, '星图').total).toBe(12);
    for (const query of ['星', 'or', 'mcp', 'map orbit']) expect(searchCatalog(rows, query).total).toBe(0);
  });

  it('projects only public Wiki provenance and keeps plugin and local roots distinct', async () => {
    const pluginTitle = '$:/plugins/author/calendar';
    const root = `wiki:plugin:${pluginTitle}`;
    const source = { type: 'ai-tool', origin: 'shadow', pluginTitle, tiddlerTitle: 'Total.js', language: 'en-US' } as const;
    const actions = { type: 'Actions', origin: 'override', pluginTitle, tiddlerTitle: 'Add event', language: 'zh-CN' } as const;
    const query = { type: 'DataSource', origin: 'local', tiddlerTitle: 'List' } as const;
    const catalog = [
      { name: 'total', source: { ...source, language: 'en-us', text: 'private' }, parameters: { type: 'object' } },
      { name: 'wiki:action:Add event', source: actions },
      { name: 'wiki:query:List', source: query },
    ];
    const rows = [{ name: 'total', source }, catalog[1]];
    await expect(runScript({
      tools: { list: () => catalog, call: vi.fn() },
      script: `export default async ({tools}) => {
        const groups = await tools.tree();
        const first = await tools.search('author/calendar', {limit: 1});
        return [groups, await tools.tree(groups[1].root), first,
          await tools.search('author/calendar', {offset: first.nextOffset, limit: 1}),
          await tools.search('Total.js'), await tools.search('private'), await tools.describe('total')];
      }`,
    })).resolves.toEqual([
      [{ root: 'wiki:local', count: 1 }, { root, count: 2 }],
      rows,
      { items: [rows[0]], total: 2, nextOffset: 1, missed: 1, missedByLanguage: { und: 1 } },
      { items: [rows[1]], total: 2, missed: 1, missedByLanguage: { und: 1 } },
      { items: [rows[0]], total: 1, missed: 2, missedByLanguage: { 'zh-CN': 1, und: 1 } },
      { items: [], total: 0, missed: 3, missedByLanguage: { 'en-US': 1, 'zh-CN': 1, und: 1 } },
      { name: 'total', source, parameters: { type: 'object' } },
    ]);
  });

  it('starts without consulting the host and calls a known name without enumerating tools or loading schemas', async () => {
    const list = vi.fn(() => {
      throw new Error('unexpected enumeration');
    });
    const get = vi.fn((name: string) => ({
      name,
      get parameters() {
        throw new Error('unexpected schema access');
      },
    }));
    const call = vi.fn(async (_name: string, args: Record<string, unknown>) => args.title);
    const tools = { list, get, call };
    await expect(runScript({ script: 'export default () => 42', tools })).resolves.toBe(42);
    expect(get).not.toHaveBeenCalled();
    await expect(runScript({ script: `export default ({tools}) => tools.call('read', {title: 'Home'})`, tools })).resolves.toBe('Home');
    expect(get.mock.calls).toEqual([['read']]);
    expect(list).not.toHaveBeenCalled();
    expect(call).toHaveBeenCalledOnce();
  });

  it('returns short summaries and transfers only the requested full definition across the worker boundary', async () => {
    const description = `Read a page.\n${'details '.repeat(30)}`;
    const parameters = { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false };
    const readSchema = vi.fn(() => parameters);
    const read = {
      name: 'wikiRead',
      description,
      hostOnly: () => {},
      get parameters() {
        return readSchema();
      },
    };
    const write = {
      name: 'wikiWrite',
      get parameters() {
        throw new Error('unrelated schema accessed');
      },
    };
    const call = vi.fn();
    const result = await runScript({
      tools: { list: () => [read, write], call },
      script: `export default async ({tools}) => Promise.all([
        tools.tree(), tools.tree('wiki'),
        ...['  PAGE ', 'WRITE', 'title'].map(async q => (await tools.search(q)).items),
        tools.describe('wikiRead')
      ])`,
    });
    const brief = { name: read.name, description: `${description.replace('\n', ' ').slice(0, 157)}...` };
    expect(result).toEqual([
      [{ root: 'wiki', count: 2 }],
      [brief, { name: write.name }],
      [brief],
      [{ name: write.name }],
      [],
      { name: read.name, description, parameters },
    ]);
    expect(readSchema).toHaveBeenCalledOnce();
    expect(call).not.toHaveBeenCalled();
  });

  it('separates products from protocols, ranks localized intents, and keeps keywords local', async () => {
    const catalog = [
      { name: 'run-tool-script', description: 'Try terminal, files, MCP and Wiki.' },
      { name: 'tidgi-ui-snapshot', description: 'Read a page via MCP.' },
      { name: 'tidgi-ui-screenshot' },
      { name: 'mcp-discover' },
      { name: 'mcp-server-ui-snapshot' },
      { name: 'terminal-start' },
      { name: 'background-task-read' },
      { name: 'board-open', keywords: ['看板', 'タスクボード'], root: 'project' },
    ];
    const found = await runScript({
      tools: { list: () => catalog, call: vi.fn() },
      script: `export default async ({tools}) => {
        if ('list' in tools) throw Error('flat discovery still exposed');
        return Promise.all(['太记截图', '太極快照', 'ＭＣＰ', 'SHell', '后台任务', 'タスクボード', '  ', 'tidgi ui snapshot']
          .map(async q => (await tools.search(q)).items));
      }`,
    });
    expect(found).toEqual([
      [catalog[2]],
      [catalog[1]],
      [catalog[3], catalog[4]],
      [catalog[5]],
      [catalog[6]],
      [{ name: 'board-open' }],
      [],
      [catalog[1]],
    ]);
  });

  it('pages each branch and query, prioritizes exact names and never reads schemas for discovery', async () => {
    const rows = Array.from({ length: 111 }, (_, i) => ({
      name: `file-read-${100 + i}`,
      get parameters(): never {
        throw Error('lazy');
      },
    }));
    await runScript({
      tools: { list: () => [...rows, { name: 'file-read' }], call: vi.fn() },
      script: async ({ tools }) => {
        expect(await tools.tree()).toEqual([{ root: 'file', count: 112 }]);
        expect(await tools.tree('file')).toHaveLength(20);
        expect(await tools.tree('file', { offset: 110, limit: 5 })).toEqual([{ name: 'file-read-209' }, { name: 'file-read-210' }]);
        expect(await tools.tree('unknown')).toEqual([]);
        expect((await tools.search('file-read')).items).toHaveLength(10);
        expect((await tools.search('file-read')).items[0]).toEqual({ name: 'file-read' });
        expect((await tools.search('read local files')).items[0]).toEqual({ name: 'file-read' });
        expect((await tools.search('读取本地文件')).items[0]).toEqual({ name: 'file-read' });
        expect((await tools.search('read remote files')).items).toEqual([]);
        expect((await tools.search('读取文件', { offset: 1, limit: 1 })).items).toEqual([{ name: 'file-read-100' }]);
        await expect(tools.tree('file', { limit: 101 })).rejects.toThrow('limit');
        await expect(tools.search('file', { offset: -1 })).rejects.toThrow('offset');
      },
    });
  });

  it('does not fall back to enumeration when the authorized lookup rejects a name', async () => {
    const list = vi.fn(() => [{ name: 'disabled' }]);
    const call = vi.fn();
    const result = await runScript({
      tools: { list, get: () => undefined, call },
      script: `export default async ({tools}) => Promise.all([
        tools.describe('disabled').catch(error => error.message),
        tools.call('disabled').catch(error => error.message)
      ])`,
    });
    expect(result).toEqual(['Unknown script tool: disabled', 'Unknown script tool: disabled']);
    expect(list).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });

  it('rechecks the current grant on every operation even if a script has seen the tool before', async () => {
    let enabled = true;
    const call = vi.fn(async () => {
      enabled = false;
    });
    const result = await runScript({
      tools: { list: () => enabled ? [{ name: 'once' }] : [], call },
      script: `export default async ({tools}) => {
        const [known] = await tools.tree('other');
        await tools.call(known.name);
        return Promise.all([
          tools.tree(), tools.search('once').then(page => page.items),
          tools.describe(known.name).catch(error => error.message),
          tools.call(known.name).catch(error => error.message)
        ]);
      }`,
    });
    expect(result).toEqual([[], [], 'Unknown script tool: once', 'Unknown script tool: once']);
    expect(call).toHaveBeenCalledOnce();
  });

  it('gives imported workflows the same API without sharing host definitions', async () => {
    const tool = { name: 'read', description: 'Read a page', parameters: { type: 'object' }, hostOnly: true };
    const call = vi.fn(async () => 'ok');
    await runScript({
      tools: { list: () => [tool], call },
      script: async ({ tools }) => {
        const brief = { name: 'read', description: 'Read a page' };
        expect(await tools.tree('other')).toEqual([brief]);
        expect((await tools.search('PAGE')).items).toEqual([brief]);
        const details = await tools.describe('read');
        expect(details).toEqual({ ...brief, parameters: tool.parameters });
        expect(details.parameters).not.toBe(tool.parameters);
        details.name = 'disabled';
        await expect(tools.call(details.name)).rejects.toThrow('Unknown script tool');
        await expect(tools.call('read')).resolves.toBe('ok');
      },
    });
    expect(call).toHaveBeenCalledOnce();
  });

  it('allows a recursive run-tool-script call under the child invocation’s own grant', async () => {
    const child = `export default async ({tools}) => [await tools.tree('other'), await tools.call('read')]`;
    const tools: ScriptTools = {
      list: () => [{ name: 'run-tool-script' }],
      call: async (name, args, signal) => {
        expect(name).toBe('run-tool-script');
        return runScript({ script: String(args.source), signal, tools: { list: () => [{ name: 'read' }], call: async () => 'page' } });
      },
    };
    const result = await runScript({
      input: child,
      script: `export default ({tools, input}) => tools.call('run-tool-script', {source: input})`,
      tools,
    });
    expect(result).toEqual([[{ name: 'read' }], 'page']);
  });

  it('documents direct calls, discovery and recursion in the native source schema', () => {
    const schema = toolSchemaToJsonSchema(runToolScriptSchema);
    expect(schema).toMatchObject({ type: 'object', required: ['source'], additionalProperties: false });
    for (const usage of ['tools.call(name, args)', 'tools.tree()', 'tools.tree(root)', 'tools.search(query)', 'tools.describe(name)', 'parameters', 'run-tool-script']) {
      expect(schema).toMatchObject({ properties: { source: { description: expect.stringContaining(usage) } } });
    }
  });

  it('runs the advertised example directly and projects only the requested fields across UTF-8 pages', async () => {
    const script = runToolScriptSchema.shape.source.description?.split('\n').find(line => line.startsWith('export default'));
    if (!script) throw new Error('Missing runnable tool script example');
    const first = '{"title":"项目';
    const nextByteOffset = Buffer.byteLength(first);
    const call = vi.fn(async (name: string, args: Record<string, unknown>) => {
      expect(name).toBe('file-read');
      expect(args.format).toBe('json');
      if (args.path === 'a.json' && args.byteOffset === 0) return { content: first, nextByteOffset };
      if (args.path === 'a.json' && args.byteOffset === nextByteOffset) return { content: ' A","body":"long"}' };
      if (args.path === 'b.json' && args.byteOffset === 0) return { content: '{"title":"B","body":"long"}' };
      throw new Error('Unexpected read');
    });
    const list = vi.fn(() => [{ name: 'file-read' }]);
    const get = (name: string) => name === 'file-read' ? { name } : undefined;
    await expect(runScript({ script, tools: { get, list, call } })).resolves.toEqual(['项目 A', 'B']);
    expect(call).toHaveBeenCalledTimes(3);
    expect(list).not.toHaveBeenCalled();
  });
});

describe('tool script module', () => {
  it('reports one-based source coordinates and safe guidance before starting a worker', async () => {
    const createWorker = vi.fn();
    const line = '  const md = `a `privateMarker`;';
    const script = ['export default () => {', line, '}'].join('\r\n');
    await expect(runScript({ script, createWorker })).rejects.toMatchObject({
      message: 'Tool script syntax error at line 2, column 18: Unexpected token. Use quoted strings for Markdown backticks; use String.raw for nested node -e escapes.',
    });
    const duplicate = 'const privateMarker = 1; const privateMarker = 2;';
    await expect(runScript({ script: duplicate, createWorker })).rejects.toMatchObject({
      message: expect.stringMatching(/^Tool script syntax error at line 1, column 32: Invalid JavaScript\. Check quotes/),
    });
    expect(createWorker).not.toHaveBeenCalled();
  });

  it.each([
    '/* export default */ export default (async ({input}) => double(input)); function double(x) { return x * 2 }',
    'export default function run({input}) { return input ? run({input: 0}) : 42; }',
  ])('preserves module syntax: %s', async script => {
    await expect(runScript({ script, input: 21 })).resolves.toBe(42);
  });

  it('uses one result to select parallel reads and returns only their projection', async () => {
    const call = vi.fn(async (name: string, args: Record<string, unknown>) => name === 'search' ? ['a', 'b', 'c'] : { title: args.title, body: `body:${String(args.title)}` });
    const result = await runScript({
      script: `export default async ({ tools }) => {
      const titles = await tools.call('search');
      const rows = await Promise.all(titles.slice(1).map(title => tools.call('read', {title})));
      return [(await tools.tree('other'))[0].name, rows.map(row => row.body), typeof process, typeof fetch];
    }`,
      tools: { list: () => [{ name: 'search' }, { name: 'read' }], call },
    });
    expect(result).toEqual(['read', ['body:b', 'body:c'], 'undefined', 'undefined']);
    expect(call.mock.calls.map(([name]) => name)).toEqual(['search', 'read', 'read']);
  });

  it('propagates cancellation to an outstanding call and releases the worker', async () => {
    const stop = new AbortController();
    let childSignal: AbortSignal | undefined;
    const execution = runScript({
      script: `export default ({tools}) => tools.call('read')`,
      tools: {
        list: () => [{ name: 'read' }],
        call: (_name, _args, signal) => {
          childSignal = signal;
          stop.abort(new Error('user stopped'));
          return new Promise(() => {});
        },
      },
      signal: stop.signal,
    });
    await expect(execution).rejects.toThrow('user stopped');
    expect(childSignal?.aborted).toBe(true);
  });

  it('preserves a caught child error and rejects host module imports', async () => {
    const tools = {
      list: () => [{ name: 'read' }],
      call: async () => {
        throw new Error('page was deleted');
      },
    };
    await expect(runScript({
      script: `export default async ({tools}) => {
      try { await tools.call('read'); } catch (error) { return error.message; }
    }`,
      tools,
    })).resolves.toBe('page was deleted');
    await expect(runScript({ script: `import fs from 'node:fs'; export default () => fs;`, tools })).rejects.toThrow();
  });

  it('interrupts a synchronous loop and allows a fresh invocation afterwards', async () => {
    const stop = new AbortController();
    const execution = runScript({
      script: `export default async ({tools}) => { await tools.call('started'); while(true) {} }`,
      tools: {
        list: () => [{ name: 'started' }],
        call: async () => {
          setTimeout(() => {
            stop.abort(new Error('user stopped'));
          }, 50);
        },
      },
      signal: stop.signal,
    });
    await expect(execution).rejects.toThrow('user stopped');
    await expect(runScript({ script: 'export default ({input}) => input * 2', input: 21 })).resolves.toBe(42);
  });

  it('runs an imported workflow with only input and a cancellation signal', async () => {
    const stop = new AbortController();
    const task = runScript({
      input: 23,
      signal: stop.signal,
      script: ({ input, signal }) => {
        expect(input).toBe(23);
        expect(signal.aborted).toBe(false);
        return new Promise(() => {});
      },
    });
    stop.abort(new Error('stop workflow'));
    await expect(task).rejects.toThrow('stop workflow');
  });
});
