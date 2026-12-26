import { expect, it, vi } from 'vitest';
import { bashCommand } from '../bash.js';

// Pure normalization only: even a guard regression must not execute these strings.
it.each(['rm -rf /', 'dd if=/dev/zero of=/dev/sda'])('rejects dangerous Bash text: %s', command => {
  expect(bashCommand(command)).toMatchObject({ error: expect.stringContaining('Blocked dangerous') });
});

it.runIf(process.platform === 'win32')('does not fall back to WSL or a relative PATH entry', () => {
  vi.stubEnv('PATH', `${process.env.SystemRoot}\\System32;.;bin`);
  vi.stubEnv('ProgramFiles', undefined);
  vi.stubEnv('ProgramFiles(x86)', undefined);
  vi.stubEnv('LOCALAPPDATA', undefined);
  try {
    expect(bashCommand('echo hello')).toMatchObject({ error: expect.stringContaining('Git for Windows') });
  } finally {
    vi.unstubAllEnvs();
  }
});
