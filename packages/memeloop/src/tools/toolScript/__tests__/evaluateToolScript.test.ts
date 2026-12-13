import { describe, expect, it, vi } from 'vitest';
import { evaluateToolScript } from '../evaluateToolScript.js';

describe('tool script module', () => {
  it('uses one result to select parallel reads and returns only their projection', async () => {
    const call = vi.fn(async (name: string, args: Record<string, unknown>) => name === 'search' ? ['a', 'b', 'c'] : { title: args.title, body: `body:${String(args.title)}` });
    const result = await evaluateToolScript(
      `export default async ({ tools }) => {
      const titles = await tools.call('search');
      const rows = await Promise.all(titles.slice(1).map(title => tools.call('read', {title})));
      return [tools.list()[1].name, rows.map(row => row.body), typeof process, typeof fetch];
    }`,
      { list: () => [{ name: 'search' }, { name: 'read' }], call },
    );
    expect(result).toEqual(['read', ['body:b', 'body:c'], 'undefined', 'undefined']);
    expect(call.mock.calls.map(([name]) => name)).toEqual(['search', 'read', 'read']);
  });

  it('propagates cancellation to an outstanding call and releases the interpreter', async () => {
    const stop = new AbortController();
    let childSignal: AbortSignal | undefined;
    const execution = evaluateToolScript(`export default ({tools}) => tools.call('read')`, {
      list: () => [{ name: 'read' }],
      call: (_name, _args, signal) => {
        childSignal = signal;
        stop.abort(new Error('user stopped'));
        return new Promise(() => {});
      },
    }, stop.signal);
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
    await expect(evaluateToolScript(
      `export default async ({tools}) => {
      try { await tools.call('read'); } catch (error) { return error.message; }
    }`,
      tools,
    )).resolves.toBe('page was deleted');
    await expect(evaluateToolScript(`import fs from 'node:fs'; export default () => fs;`, tools)).rejects.toThrow();
  });

  it('interrupts a synchronous loop and allows a fresh invocation afterwards', async () => {
    const tools = { list: () => [], call: vi.fn() };
    await expect(evaluateToolScript('export default () => { while (true) {} }', tools)).rejects.toThrow(/interrupt|CPU/i);
    await expect(evaluateToolScript('export default () => 42', tools)).resolves.toBe(42);
  });
});
