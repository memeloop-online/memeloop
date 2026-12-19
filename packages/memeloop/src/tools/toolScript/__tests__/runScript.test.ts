import { describe, expect, it, vi } from 'vitest';
import { runScript } from '../../../scripts.js';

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
      return [tools.list()[1].name, rows.map(row => row.body), typeof process, typeof fetch];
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
