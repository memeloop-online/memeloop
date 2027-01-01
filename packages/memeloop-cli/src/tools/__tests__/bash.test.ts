import { mkdtempSync, realpathSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { runTerminalStart, TerminalSessionManager } from '../../terminal/index.js';

describe('terminal-start explicit Bash mode', () => {
  it('preserves quoting, env, pipes, stderr and a nonzero exit', async () => {
    const manager = new TerminalSessionManager();
    const result = await runTerminalStart({
      command: 'printf "%s" "$VALUE" | cat; echo "an error" >&2; exit 42',
      shell: 'bash',
      background: false,
      env: { VALUE: 'two words' },
    }, manager);
    expect(result).toMatchObject({ stdout: 'two words', stderr: expect.stringContaining('an error'), ok: false, exitCode: 42 });
    expect(await manager.list()).toMatchObject([{ status: 'exited', command: 'Bash' }]);
  });

  it('uses the requested cwd without re-parsing spaces', async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'memeloop bash '));
    try {
      const result = await runTerminalStart({
        command: process.platform === 'win32' ? 'pwd -W' : 'pwd',
        shell: 'bash',
        background: false,
        cwd,
      }, new TerminalSessionManager()) as { stdout: string; exitCode: number };
      expect(result.exitCode).toBe(0);
      expect(path.relative(realpathSync(result.stdout.trim()), realpathSync(cwd))).toBe('');
    } finally {
      rmdirSync(cwd);
    }
  });

  it('applies a managed deadline to the shell process tree', async () => {
    const manager = new TerminalSessionManager();
    const result = await runTerminalStart({ command: 'sleep 15', shell: 'bash', background: false, timeoutMs: 1500 }, manager);
    expect(result).toMatchObject({ timedOut: true, done: true, status: 'killed', ok: false });
    expect(await manager.list()).toMatchObject([{ status: 'killed' }]);
  });
});
