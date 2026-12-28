import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}));

const execute = vi.hoisted(() => vi.fn(async () => ({ stdout: 'GIT_STDOUT', stderr: 'GIT_STDERR' })));
vi.mock('node:util', () => ({ promisify: () => execute }));

import { registerGenericNodeTools } from '../genericNodeTools.js';

class FakeRegistry {
  tools = new Map<string, (args: Record<string, unknown>) => unknown>();
  registerOwnedTool(id: string, impl: unknown): () => boolean {
    this.tools.set(id, impl as (args: Record<string, unknown>) => unknown);
    return () => this.tools.delete(id);
  }
}

describe('genericNodeTools', () => {
  let registry: FakeRegistry;

  beforeEach(() => {
    registry = new FakeRegistry();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response('hello', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })
      ),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([['html', '<h1>Heading</h1>'], ['markdown', '# Heading'], ['text', 'Heading']])('honors web-fetch format %s', async (format, expected) => {
    registerGenericNodeTools(registry);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<h1>Heading</h1>')));
    const result = await registry.tools.get('web-fetch')!({ url: 'https://example.com', format }) as { text: string };
    expect(result.text.split('\n\n').at(-1)).toBe(expected);
  });

  it('uses timeoutMs for bounded fetch and rejects obsolete timeout keys', async () => {
    registerGenericNodeTools(registry);
    const url = 'https://example.com';
    const fetch = registry.tools.get('web-fetch')!;
    expect(await fetch({ url, timeout: 200 })).toHaveProperty('error');
    expect(await registry.tools.get('git-run')!({ timeout: 200 })).toHaveProperty('error');
    vi.useFakeTimers();
    vi.stubGlobal('fetch', (_url: string, { signal }: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
        });
      }));
    const pending = fetch({ url, timeoutMs: 200 });
    await vi.advanceTimersByTimeAsync(200);
    await expect(pending).resolves.toMatchObject({ error: expect.stringContaining('response_timeout') });
  });

  it('git rejects unsupported subcommand', async () => {
    registerGenericNodeTools(registry as any);
    const git = registry.tools.get('git-run')!;
    const res = await git({ subcommand: 'unknown' });
    expect(res).toMatchObject({ error: expect.stringContaining('Unsupported subcommand') });
  });

  it('git allows allowed subcommand', async () => {
    registerGenericNodeTools(registry as any);
    const git = registry.tools.get('git-run')!;
    const res = (await git({ subcommand: 'status', timeoutMs: 4321 })) as any;
    expect(execute).toHaveBeenCalledWith('git', ['status'], expect.objectContaining({ timeout: 4321 }));
    expect(res.output).toContain('GIT_STDOUT');
    expect(res.output).toContain('GIT_STDERR');
    expect(res.isReadOnly).toBe(true);
    expect(res.subcommand).toBe('status');
  });

  it('web-fetch validates url', async () => {
    registerGenericNodeTools(registry as any);
    const tool = registry.tools.get('web-fetch')!;
    const res1 = await tool({});
    expect(res1).toMatchObject({ error: "Missing 'url'" });
  });

  it('web-fetch success path returns ok/status/text', async () => {
    registerGenericNodeTools(registry as any);
    const tool = registry.tools.get('web-fetch')!;
    const res = (await tool({ url: 'https://example.com' })) as any;
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(res.text).toContain('example.com');
    expect(res.text).toContain('hello');
  });

  it('registers and disposes Git and Web without exposing a text-truncation tool', () => {
    const dispose = registerGenericNodeTools(registry);
    expect([...registry.tools.keys()].sort()).toEqual(['git-run', 'web-fetch']);
    expect(registry.tools.has('summary')).toBe(false);
    dispose();
    expect(registry.tools.size).toBe(0);
  });

  it('git defaults subcommand to status when missing', async () => {
    registerGenericNodeTools(registry as any);
    const git = registry.tools.get('git-run')!;
    const res = (await git({}) as any) ?? {};
    expect(res.subcommand).toBe('status');
    expect(res.isReadOnly).toBe(true);
  });

  it('does not claim a host-owned summary action on registration or teardown', () => {
    const hostSummary = vi.fn();
    registry.registerOwnedTool('summary', hostSummary);
    const dispose = registerGenericNodeTools(registry);
    expect(registry.tools.get('summary')).toBe(hostSummary);
    dispose();
    expect(registry.tools.get('summary')).toBe(hostSummary);
  });
});
