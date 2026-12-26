import { type ChildProcess, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

import { spawnInWindowsJob } from './windowsJob.js';

export interface ProcessExit {
  exitCode: number | null;
  signal?: NodeJS.Signals;
  errorCode?: string;
}

export interface ManagedProcess {
  child: ChildProcess;
  /** Both stdio and the owned process tree must be closed. */
  closed: Promise<ProcessExit>;
  signal: (signal: NodeJS.Signals) => void;
}

export interface LaunchRequest {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export function launchManagedProcess(request: LaunchRequest): ManagedProcess {
  return process.platform === 'win32' ? spawnInWindowsJob(request) : spawnInProcessGroup(request);
}

export function spawnInProcessGroup(request: LaunchRequest): ManagedProcess {
  // setsid(2) gives each command its own process group, never the host's.
  const child = spawn(request.command, request.args, {
    cwd: request.cwd,
    env: request.env,
    detached: true,
    shell: false,
    stdio: 'pipe',
  });
  let group = child.pid;
  const send = (signal: NodeJS.Signals | 0) => {
    if (!group) return;
    try {
      process.kill(-group, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      group = undefined;
    }
  };
  let failure: string | undefined;
  const closed = new Promise<ProcessExit>((resolve, reject) => {
    child.on('error', (error: NodeJS.ErrnoException) => {
      failure = error.code ?? 'SPAWN_FAILED';
    });
    child.once('close', (code, signal) => {
      // Descendants with redirected stdio can outlive both the leader and its pipes.
      const verify = async () => {
        while (group) {
          send(0);
          if (group) await delay(50);
        }
        resolve({ exitCode: failure ? null : code, signal: signal ?? undefined, errorCode: failure });
      };
      void verify().catch(reject);
    });
  });
  return { child, closed, signal: send };
}
