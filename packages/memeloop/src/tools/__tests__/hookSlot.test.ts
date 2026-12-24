import { describe, expect, it, vi } from 'vitest';

import { createAgentFrameworkHooks, runProcessPromptsHooks } from '../pluginRegistry.js';

describe('hook slots', () => {
  it.each(['throw', 'reject', 'callback'] as const)('stops the series on %s and preserves the error', async failure => {
    const hooks = createAgentFrameworkHooks();
    const error = new Error('tap failed');
    const next = vi.fn((_context: unknown, done: () => void) => {
      done();
    });
    hooks.processPrompts.tapAsync('fail', (_context, done) => {
      if (failure === 'throw') throw error;
      if (failure === 'reject') return Promise.reject(error);
      done(error);
      return undefined;
    });
    hooks.processPrompts.tapAsync('next', next);

    await expect(runProcessPromptsHooks(hooks, {})).rejects.toBe(error);
    expect(next).not.toHaveBeenCalled();
  });

  it('waits for each callback even when a returned promise fulfills first', async () => {
    const hooks = createAgentFrameworkHooks();
    const order: string[] = [];
    hooks.processPrompts.tapAsync('first', (context: string[], done) => {
      setImmediate(() => {
        context.push('first');
        done();
      });
      return Promise.resolve();
    });
    hooks.processPrompts.tapAsync('second', async (context: string[], done) => {
      await Promise.resolve();
      context.push('second');
      done();
    });

    await expect(runProcessPromptsHooks(hooks, order)).resolves.toBe(order);
    expect(order).toEqual(['first', 'second']);
  });
});
