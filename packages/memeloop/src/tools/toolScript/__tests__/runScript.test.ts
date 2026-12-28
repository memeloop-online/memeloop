import { describe, expect, it, vi } from 'vitest';
import { runScript, type ScriptTools } from '../../../scripts.js';
import { toolSchemaToJsonSchema } from '../../schemaRegistry.js';
import { runToolScriptSchema } from '../schema.js';

describe('progressive tool discovery', () => {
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
        tools.list(), tools.search('  PAGE '), tools.search('WRITE'), tools.search('title'), tools.describe('wikiRead')
      ])`,
    });
    const brief = { name: read.name, description: `${description.replace('\n', ' ').slice(0, 157)}...` };
    expect(result).toEqual([
      [brief, { name: write.name }],
      [brief],
      [{ name: write.name }],
      [],
      { name: read.name, description, parameters },
    ]);
    expect(readSchema).toHaveBeenCalledOnce();
    expect(call).not.toHaveBeenCalled();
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
        const [known] = await tools.list();
        await tools.call(known.name);
        return Promise.all([
          tools.list(), tools.search('once'),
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
        expect(await tools.list()).toEqual([brief]);
        expect(await tools.search('PAGE')).toEqual([brief]);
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
    const child = `export default async ({tools}) => [await tools.list(), await tools.call('read')]`;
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
    for (const usage of ['tools.call(name, args)', 'tools.list()', 'tools.search(query)', 'tools.describe(name)', 'parameters', 'run-tool-script']) {
      expect(schema).toMatchObject({ properties: { source: { description: expect.stringContaining(usage) } } });
    }
  });
});

describe('tool script module', () => {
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
      return [(await tools.list())[1].name, rows.map(row => row.body), typeof process, typeof fetch];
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
