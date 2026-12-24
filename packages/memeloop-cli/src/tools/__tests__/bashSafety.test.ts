import { execFile } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { bashTool } from '../bash.js';

// These inputs must never reach a real subprocess, even if the guard regresses.
vi.mock('node:child_process', () => ({
  execFile: vi.fn(() => {
    throw new Error('Blocked commands must not launch Bash');
  }),
}));

it.each(['rm -rf /', 'dd if=/dev/zero of=/dev/sda'])('blocks dangerous input before spawning: %s', async command => {
  const result = await bashTool.execute({ command });
  expect(result.output).toContain('Blocked dangerous');
  expect(result.metadata.blocked).toBe(true);
  expect(execFile).not.toHaveBeenCalled();
});

it.runIf(process.platform === 'win32')('does not fall back to WSL or a relative PATH entry when Bash is unavailable', async () => {
  vi.stubEnv('PATH', `${process.env.SystemRoot}\\System32;.;bin`);
  vi.stubEnv('ProgramFiles', undefined);
  vi.stubEnv('ProgramFiles(x86)', undefined);
  vi.stubEnv('LOCALAPPDATA', undefined);
  try {
    const result = await bashTool.execute({ command: 'echo hello' });
    expect(result.metadata.exitCode).toBe(127);
    expect(result.output).toContain('Git for Windows');
    expect(execFile).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});
