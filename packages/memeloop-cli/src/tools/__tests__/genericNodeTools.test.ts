import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}));

// genericNodeTools does: `const execFileAsync = promisify(execFile)`,
// then destructures `{ stdout, stderr }` from the returned value.
// Mock `promisify()` to match that shape.
vi.mock('node:util', () => ({
  promisify: () =>
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    (async () => ({
      stdout: 'GIT_STDOUT',
      stderr: 'GIT_STDERR',
    })) as any,
}));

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
    vi.unstubAllGlobals();
  });

  it('git rejects unsupported subcommand', async () => {
    registerGenericNodeTools(registry as any);
    const git = registry.tools.get('git')!;
    const res = await git({ subcommand: 'unknown' });
    expect(res).toMatchObject({ error: expect.stringContaining('Unsupported subcommand') });
  });

  it('git allows allowed subcommand', async () => {
    registerGenericNodeTools(registry as any);
    const git = registry.tools.get('git')!;
    const res = (await git({ subcommand: 'status' })) as any;
    expect(res.output).toContain('GIT_STDOUT');
    expect(res.output).toContain('GIT_STDERR');
    expect(res.isReadOnly).toBe(true);
    expect(res.subcommand).toBe('status');
  });

  it('webFetch validates url', async () => {
    registerGenericNodeTools(registry as any);
    const tool = registry.tools.get('webFetch')!;
    const res1 = await tool({});
    expect(res1).toMatchObject({ error: "Missing 'url'" });
  });

  it('webFetch success path returns ok/status/text', async () => {
    registerGenericNodeTools(registry as any);
    const tool = registry.tools.get('webFetch')!;
    const res = (await tool({ url: 'https://example.com' })) as any;
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(res.text).toContain('example.com');
    expect(res.text).toContain('hello');
  });

  it('registers and disposes Git and Web without exposing a text-truncation tool', () => {
    const dispose = registerGenericNodeTools(registry);
    expect([...registry.tools.keys()].sort()).toEqual(['git', 'webFetch']);
    expect(registry.tools.has('summary')).toBe(false);
    dispose();
    expect(registry.tools.size).toBe(0);
  });

  it('git defaults subcommand to status when missing', async () => {
    registerGenericNodeTools(registry as any);
    const git = registry.tools.get('git')!;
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
