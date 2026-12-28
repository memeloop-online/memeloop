import { afterEach, describe, expect, it, vi } from 'vitest';

import { ToolRegistry } from '../../runtime/toolRegistry.js';
import { registerFileTools } from '../fileSystem.js';
import { registerGenericNodeTools } from '../genericNodeTools.js';
import { registerCoreNodeTools } from '../registerCoreNodeTools.js';

function lookup(id: string) {
  const registry = new ToolRegistry();
  registerCoreNodeTools(registry);
  registerGenericNodeTools(registry);
  registerFileTools(registry, undefined, { nodeId: 'test' });
  return registry.getTool(id) as (args: Record<string, unknown>, invocation: { signal: AbortSignal }) => Promise<unknown>;
}

describe('Node tool cancellation', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each(['git-run', 'file-find', 'file-read', 'file-write', 'file-edit', 'file-search', 'code-lookup'])('rejects %s before starting cancelled work', async name => {
    const reason = new Error('turn stopped');
    await expect(lookup(name)({ command: 'echo unused', subcommand: 'status' }, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
  });

  it.each(
    [
      ['web-fetch', undefined],
      ['web-search', undefined],
      ['web-search', 'https://search.example.test'],
    ] as const,
  )('interrupts %s (%s) without reporting fake search results or a timeout', async (name, endpoint) => {
    vi.stubEnv('MEMELOOP_WEB_SEARCH_ENDPOINT', endpoint);
    const controller = new AbortController();
    const reason = new Error('turn stopped');
    let received: AbortSignal | undefined;
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
      received = init.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        received?.addEventListener('abort', () => {
          reject(new Error('network interrupted'));
        }, { once: true });
      });
    });
    const pending = lookup(name)(name === 'web-fetch' ? { url: 'https://example.test' } : { query: 'test' }, { signal: controller.signal });
    expect(received?.aborted).toBe(false);
    controller.abort(reason);
    expect(received?.aborted).toBe(true);
    await expect(pending).rejects.toBe(reason);
  });
});
