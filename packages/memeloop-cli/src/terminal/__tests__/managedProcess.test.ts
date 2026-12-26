import { ChildProcess, spawn } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';

import { spawnInProcessGroup } from '../managedProcess.js';

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: vi.fn(),
}));
vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number) =>
    new Promise<void>(resolve => {
      setTimeout(resolve, ms);
    }),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('uses only the owned Unix group and continues checking after the leader and all streams closed', async () => {
  vi.useFakeTimers();
  const child = Object.assign(new ChildProcess(), { pid: 45678 });
  vi.mocked(spawn).mockReturnValue(child);
  let empty = false;
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
    if (empty) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    return true;
  });
  const proc = spawnInProcessGroup({ command: 'test', args: [], cwd: '/test', env: {} });
  expect(spawn).toHaveBeenCalledWith('test', [], expect.objectContaining({ detached: true, shell: false }));
  const finished = vi.fn();
  void proc.closed.then(finished);
  child.emit('close', 0, null);
  await vi.advanceTimersByTimeAsync(60);
  expect(finished).not.toHaveBeenCalled();
  proc.signal('SIGTERM');
  proc.signal('SIGKILL');
  empty = true;
  await vi.advanceTimersByTimeAsync(60);
  expect(finished).toHaveBeenCalledWith(expect.objectContaining({ exitCode: 0 }));
  expect(kill.mock.calls).toEqual([[-45678, 0], [-45678, 0], [-45678, 'SIGTERM'], [-45678, 'SIGKILL'], [-45678, 0]]);
  proc.signal('SIGTERM');
  expect(kill).toHaveBeenCalledTimes(5);
});
