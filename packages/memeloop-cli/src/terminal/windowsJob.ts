import { spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';

import type { LaunchRequest, ManagedProcess, ProcessExit } from './managedProcess.js';

// The gate cannot start user code until it belongs to the job. Use Node's own
// argv/env handling, including its Windows quoting, and inherit the three pipes.
// Neither the command nor its environment is interpreted by PowerShell.
const gate = `
const { spawn } = require('node:child_process');
process.once('message', () => {
  process.send('alive');
  process.once('message', launch);
});
function launch({ command, args, cwd, env }) {
  const fail = error => process.send({errorCode: error.code || 'SPAWN_FAILED', exitCode: null});
  try {
    const child = spawn(command, args, {cwd, env, stdio: 'inherit', windowsHide: true});
    child.once('error', fail);
    child.once('exit', (exitCode, signal) => process.send({exitCode, signal: signal || undefined}));
  } catch (error) { fail(error); }
}
`;

// The job handle is private to this supervisor. EOF on its control pipe
// (including host death) terminates the job. No breakaway flag is enabled.
// Query the job, not a snapshot of child PIDs, even after the gate has exited.
const supervisor = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Diagnostics;
public static class TerminalJob {
  [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int type, byte[] info, int size);
  [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32.dll")] static extern bool QueryInformationJobObject(IntPtr job, int type, [Out] byte[] info, int size, IntPtr length);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

  public static void Run(int pid) {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Exception("CreateJobObject");
    try {
      // JOBOBJECT_EXTENDED_LIMIT_INFORMATION.BasicLimitInformation.LimitFlags
      byte[] limits = new byte[IntPtr.Size == 8 ? 144 : 112];
      BitConverter.GetBytes(0x2000).CopyTo(limits, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
      if (!SetInformationJobObject(job, 9, limits, limits.Length)) throw new Exception("SetInformationJobObject");
      using (Process gate = Process.GetProcessById(pid)) {
        IntPtr handle = gate.Handle;
        // Pin the process handle, then prove the original gate is still alive
        // over the private IPC channel. Never assign a reused PID to our job.
        Console.WriteLine("opened");
        if (Console.ReadLine() != "assign") return;
        if (!AssignProcessToJobObject(job, handle)) throw new Exception("AssignProcessToJobObject");
      }
      Console.WriteLine("ready");
      var stop = System.Threading.Tasks.Task.Run(() => Console.ReadLine());
      byte[] accounting = new byte[48]; // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
      bool terminated = false;
      while (true) {
        if (!QueryInformationJobObject(job, 1, accounting, accounting.Length, IntPtr.Zero)) throw new Exception("QueryInformationJobObject");
        if (BitConverter.ToUInt32(accounting, 40) == 0) break; // ActiveProcesses
        if (stop.IsCompleted && !terminated) {
          if (!TerminateJobObject(job, 1)) throw new Exception("TerminateJobObject");
          terminated = true;
        }
        System.Threading.Thread.Sleep(25);
      }
      Console.WriteLine("empty");
    } finally { CloseHandle(job); }
  }
}
'@
[TerminalJob]::Run([int]$env:MEMELOOP_GATE_PID)
`;

export function spawnInWindowsJob(request: LaunchRequest): ManagedProcess {
  const system = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  const child = spawn(process.execPath, ['-e', gate], {
    cwd: system,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '' },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  });
  let result: ProcessExit | undefined;
  let stopped: NodeJS.Signals | undefined;
  const drained = new Promise<void>((resolve) => {
    child.on('error', () => {
      result = { exitCode: null, errorCode: 'GATE_FAILED' };
    });
    child.once('close', () => {
      resolve();
    });
  });
  if (!child.pid) {
    return { child, closed: drained.then(() => ({ exitCode: null, errorCode: 'GATE_FAILED' })), signal: () => {} };
  }
  const controller = spawn(path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-EncodedCommand',
    Buffer.from(supervisor, 'utf16le').toString('base64'),
  ], {
    cwd: system,
    env: { ...process.env, MEMELOOP_GATE_PID: String(child.pid) },
    stdio: 'pipe',
    windowsHide: true,
  });
  controller.stdin.on('error', () => {/* close below checks for proof */});
  controller.stderr.resume();
  let launched = false;
  let empty = false;
  child.on('message', (message: ProcessExit | 'alive') => {
    if (message === 'alive') {
      if (!stopped && !controller.stdin.destroyed) controller.stdin.write('assign\n');
    } else {
      result = message;
    }
  });
  child.once('disconnect', () => {
    if (!launched) controller.stdin.end();
  });
  const verified = new Promise<void>((resolve, reject) => {
    createInterface({ input: controller.stdout }).on('line', (line) => {
      if (line === 'opened' && !stopped && child.connected) {
        child.send('probe', error => {
          if (error) controller.stdin.end();
        });
      }
      if (line === 'ready' && !launched && !stopped && child.connected) {
        launched = true;
        child.send(request, error => {
          if (error) controller.stdin.end();
        });
      }
      if (line === 'empty') empty = true;
    });
    controller.on('error', () => {/* Node emits close after failed spawn */});
    controller.once('close', () => {
      if (!launched) child.kill();
      if (launched && !empty) reject(new Error('Windows job stop not confirmed'));
      else resolve();
    });
  });
  const closed = Promise.all([verified, drained]).then((): ProcessExit =>
    result ?? (stopped ? { exitCode: null, signal: stopped } : { exitCode: null, errorCode: 'WINDOWS_JOB_FAILED' })
  );
  return {
    child,
    closed,
    signal(signal) {
      if (stopped || empty) return;
      stopped = signal;
      controller.stdin.end();
      if (!launched) {
        // Nothing has crossed the gate: these two helpers are the only
        // processes to close. Do not wait for a busy PowerShell to compile
        // the supervisor just to cancel a command we never sent.
        child.kill();
        controller.kill();
      }
    },
  };
}
