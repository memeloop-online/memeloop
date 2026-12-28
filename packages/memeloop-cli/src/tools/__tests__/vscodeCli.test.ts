import type { ToolInvocationContext } from 'memeloop';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerVscodeTools, vscodeToolSchemas } from '../vscodeCli.js';

const execute = vi.hoisted(() =>
  vi.fn((_file: string, args: string[], _options: unknown, done: (error: Error | null, stdout: string, stderr: string) => void) => {
    done(null, args.includes('--list-extensions') ? 'ext.one\r\next.two\n' : 'OK', '');
    return { stdin: { end: vi.fn() } };
  })
);
vi.mock('node:child_process', () => ({ execFile: execute }));

describe('VS Code CLI tools', () => {
  const tools = new Map<string, (args: Record<string, unknown>, context?: ToolInvocationContext) => unknown>();
  beforeEach(() => {
    vi.stubEnv('PATH', '');
    execute.mockClear();
    return registerVscodeTools({
      registerOwnedTool(id, run) {
        tools.set(id, run);
        return () => tools.delete(id);
      },
    });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('only exposes three real code CLI operations', () => {
    expect([...tools.keys()].sort()).toEqual(['vscode-list-extensions', 'vscode-open', 'vscode-run-cli']);
    expect(Object.keys(vscodeToolSchemas).sort()).toEqual([...tools.keys()].sort());
  });

  it.each(['src/a & b.ts', 'my project', '--status'])('opens a file or directory as one literal path: %s', async target => {
    const open = tools.get('vscode-open')!;
    expect(await open({})).toMatchObject({ error: expect.stringContaining("Missing 'path'") });
    expect(await open({ path: target })).toMatchObject({ path: target, stdout: 'OK', code: 0 });
    expect(execute).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledWith('code', ['--reuse-window', path.resolve(target)], expect.objectContaining({ shell: false }), expect.any(Function));
  });

  it('passes code arguments verbatim without --cli', async () => {
    const run = tools.get('vscode-run-cli')!;
    for (const args of [['--status'], ['--diff', 'a & b.ts', 'c.ts'], ['--version']]) {
      expect(await run({ args })).toMatchObject({ args, stdout: 'OK', code: 0 });
      expect(execute).toHaveBeenLastCalledWith('code', args, expect.objectContaining({ shell: false }), expect.any(Function));
    }
  });

  it('rejects editor command IDs and malformed arrays', async () => {
    const run = tools.get('vscode-run-cli')!;
    const invalid = [
      {},
      { command: 'workbench.action.problems.focus' },
      { args: [] },
      { args: ['--cli', 'x'] },
      { args: ['workbench.action.problems.focus'] },
      { args: ['--diff', 42] },
      { args: ['--status\0'] },
      { args: Array<string>(101).fill('--status') },
    ];
    for (const input of invalid) expect(await run(input)).toHaveProperty('error');
    expect(execute).not.toHaveBeenCalled();
  });

  it('parses installed extensions and respects cancellation', async () => {
    const list = tools.get('vscode-list-extensions')!;
    await expect(list({}, { conversationId: 'test', signal: AbortSignal.abort(new Error('cancelled')) })).rejects.toThrow('cancelled');
    expect(execute).not.toHaveBeenCalled();
    expect(await list({})).toMatchObject({ extensions: ['ext.one', 'ext.two'], code: 0 });
    expect(execute).toHaveBeenCalledWith('code', ['--list-extensions'], expect.any(Object), expect.any(Function));
  });
});
