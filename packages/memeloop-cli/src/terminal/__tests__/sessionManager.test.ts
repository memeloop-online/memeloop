import { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';

import * as managed from '../managedProcess.js';
import { TerminalSessionManager } from '../sessionManager.js';

describe('TerminalSessionManager stdin', () => {
  it.each(['await', 'interactive'] as const)('handles stdin in %s mode', async mode => {
    const manager = new TerminalSessionManager();
    const script = [
      'setTimeout(() => process.exit(2), 3000);',
      'const finish = text => process.stdout.write(text, () => process.exit(0));',
      'process.stdin.once("end", () => finish("EOF"));',
      'process.stdin.once("data", data => finish(data.toString().trim()));',
    ].join(' ');
    const { sessionId } = await manager.start({ command: process.execPath, args: ['-e', script], mode });
    if (mode === 'interactive') await manager.respond(sessionId, 'reply');
    const result = await manager.follow(sessionId, { untilExit: true, maxWaitMs: 5000 });
    expect(result.exitCode).toBe(0);
    expect(result.chunks.map(chunk => chunk.data).join('').trim()).toBe(mode === 'await' ? 'EOF' : 'reply');
  }, 8000);
});

describe('TerminalSessionManager follow', () => {
  it('wakes on the requested sequence or exit without polling, and honors small retention caps', async () => {
    const manager = new TerminalSessionManager({ maxChunksPerSession: 2 });
    const stdout = new PassThrough();
    let exit!: (result: managed.ProcessExit) => void;
    const launch = vi.spyOn(managed, 'launchManagedProcess').mockReturnValueOnce({
      child: Object.assign(new ChildProcess(), { stdout }),
      closed: new Promise(resolve => {
        exit = resolve;
      }),
      signal: vi.fn(),
    });
    try {
      const { sessionId } = await manager.start({ command: 'test', maxRollingChars: 4 });
      const next = manager.follow(sessionId, { fromSeq: 2, maxWaitMs: 0 });
      const done = manager.follow(sessionId, { untilExit: true, maxWaitMs: 0 });
      stdout.write('one');
      await Promise.resolve();
      stdout.write('two');
      const observed = await Promise.race([next, new Promise<undefined>(resolve => {
        setImmediate(() => { resolve(undefined); });
      })]);
      expect(observed?.chunks.map(chunk => chunk.seq)).toEqual([2]);
      stdout.write('three');
      exit({ exitCode: 0 });
      expect(await done).toMatchObject({ done: true, nextSeq: 4, chunks: [{ seq: 2 }, { seq: 3 }] });
      expect(manager.getChunksSince(sessionId, 3).map(chunk => chunk.seq)).toEqual([3]);
      expect(manager.getOutputText(sessionId)).toBe('hree');
    } finally {
      launch.mockRestore();
    }
  });

  it('propagates failed stop verification to an existing waiter without publishing a terminal state', async () => {
    const manager = new TerminalSessionManager();
    const owner = new AbortController();
    const complete = vi.fn();
    manager.onSessionComplete(complete);
    const launch = vi.spyOn(managed, 'launchManagedProcess').mockReturnValueOnce({
      child: new ChildProcess(),
      closed: new Promise(() => {}),
      signal: () => {
        throw new Error('Process group inaccessible');
      },
    });
    try {
      const { sessionId } = await manager.start({ command: 'test', signal: owner.signal });
      const waiting = manager.waitForCompletion(sessionId);
      owner.abort();
      await expect(waiting).rejects.toMatchObject({ code: 'background_stop_unconfirmed' });
      expect(manager.get(sessionId)?.status).toBe('stopping');
      expect(complete).not.toHaveBeenCalled();
      expect(await manager.follow(sessionId, { maxWaitMs: 10, untilExit: true })).toMatchObject({ done: false });
    } finally {
      launch.mockRestore();
    }
  });

  it('cancels an owned session but not a background process being observed', async () => {
    const manager = new TerminalSessionManager();
    const owner = new AbortController();
    const observer = new AbortController();
    const { sessionId } = await manager.start({ command: process.execPath, args: ['-e', 'setTimeout(() => {}, 5000)'], mode: 'await', signal: owner.signal });
    try {
      const watching = manager.follow(sessionId, { untilExit: true, maxWaitMs: 0, signal: observer.signal });
      observer.abort();
      await expect(watching).rejects.toMatchObject({ name: 'AbortError' });
      expect(manager.get(sessionId)?.status).toBe('running');
      owner.abort();
      expect(manager.get(sessionId)?.status).toBe('stopping');
      await expect(manager.waitForCompletion(sessionId)).resolves.toMatchObject({ status: 'killed' });
    } finally {
      await manager.cancel(sessionId);
    }
  });

  it('tracks a surviving descendant with no shared pipes and only confirms cancellation once the tree is gone', async () => {
    const manager = new TerminalSessionManager();
    const statuses: string[] = [];
    manager.onStatusUpdate(update => statuses.push(update.status));
    const done = vi.fn();
    manager.onSessionComplete(done);
    const { sessionId } = await manager.start({
      command: process.execPath,
      args: [
        '-e',
        `
        const child = require('node:child_process').spawn(process.execPath, [
          '-e', 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 15000)',
        ], {stdio: 'ignore', windowsHide: true, detached: process.platform === 'win32'});
        child.unref();
        console.log(child.pid);
      `,
      ],
    });
    try {
      const output = await manager.follow(sessionId, { maxWaitMs: 5000 });
      const pid = Number(output.chunks[0]?.data);
      expect(pid).toBeGreaterThan(0);
      const stillRunning = await manager.follow(sessionId, { untilExit: true, maxWaitMs: 250 });
      expect(stillRunning.done).toBe(false);
      expect(process.kill(pid, 0)).toBe(true);
      await Promise.all([manager.cancel(sessionId), manager.cancel(sessionId)]);
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
      expect(statuses).toEqual(['stopping', 'killed']);
      expect(done).toHaveBeenCalledOnce();
      await expect(manager.waitForCompletion(sessionId)).resolves.toMatchObject({ status: 'killed', exitCode: 0 });
    } finally {
      await manager.cancel(sessionId);
    }
  });

  it('preserves a final stderr burst, split UTF-8 and a non-zero exit for late waiters', async () => {
    const manager = new TerminalSessionManager();
    const complete = vi.fn();
    manager.onSessionComplete(complete);
    manager.onOutput(() => {
      throw new Error('observer failed');
    });
    const { sessionId } = await manager.start({
      command: process.execPath,
      args: [
        '-e',
        `
        const bytes = Buffer.from('完整');
        process.stdout.write(bytes.subarray(0, 1));
        setTimeout(() => {
          process.stdout.write(bytes.subarray(1));
          process.stderr.write('x'.repeat(200000) + 'tail-marker');
          process.exitCode = 42;
        }, 50);
      `,
      ],
    });
    await expect(manager.waitForCompletion(sessionId)).resolves.toMatchObject({
      status: 'exited',
      exitCode: 42,
      truncatedOutput: expect.stringContaining('tail-marker'),
    });
    const chunks = manager.getChunksSince(sessionId);
    expect(chunks.filter(c => c.stream === 'stdout').map(c => c.data).join('')).toBe('完整');
    expect(chunks.filter(c => c.stream === 'stderr').map(c => c.data).join('')).toBe('x'.repeat(200000) + 'tail-marker');
    await expect(manager.waitForCompletion(sessionId)).resolves.toMatchObject({ lastSeq: chunks.length });
    expect(complete).toHaveBeenCalledOnce();
  });

  it('records spawn failure as one receipt, not a successful exit or two callbacks', async () => {
    const manager = new TerminalSessionManager();
    const complete = vi.fn();
    manager.onSessionComplete(complete);
    const { sessionId } = await manager.start({ command: 'memeloop-does-not-exist-0b80e' });
    await expect(manager.waitForCompletion(sessionId)).resolves.toMatchObject({ status: 'failed', exitCode: null, errorCode: 'ENOENT' });
    expect(complete).toHaveBeenCalledOnce();
  });

  it('keeps one pending prompt and aborts it on terminal cancellation', async () => {
    const manager = new TerminalSessionManager();
    const respond = vi.spyOn(manager, 'respond');
    const askQuestion = vi.fn((_question: string, signal?: AbortSignal) =>
      new Promise<string>(resolve =>
        signal?.addEventListener('abort', () => {
          resolve('late');
        }, { once: true })
      )
    );
    const { sessionId } = await manager.start({
      command: process.execPath,
      args: ['-e', 'console.log("Prompt:"); setTimeout(() => {}, 5000)'],
      mode: 'interactive',
      promptPatterns: [{ name: 'input', regex: /Prompt:/ }],
      idleTimeoutMs: 80,
      askQuestion,
    });
    try {
      await manager.follow(sessionId, { untilExit: true, maxWaitMs: 500 });
      expect(askQuestion).toHaveBeenCalledOnce();
    } finally {
      await manager.cancel(sessionId);
    }
    expect(askQuestion.mock.calls[0]?.[1]?.aborted).toBe(true);
    expect(respond).not.toHaveBeenCalled();
  });

  it('streams chunks with seq and supports follow from seq', async () => {
    const manager = new TerminalSessionManager({ maxChunksPerSession: 2000 });
    const { sessionId } = await manager.start({
      command: 'node',
      args: ['-e', "console.log('a'); console.log('b');"],
    });

    const first = await manager.follow(sessionId, { fromSeq: 1, untilExit: true, maxWaitMs: 10_000 });
    expect(first.done).toBe(true);
    expect(first.chunks.length).toBeGreaterThan(0);
    expect(first.chunks[0]?.seq).toBeGreaterThanOrEqual(1);

    const next = await manager.follow(sessionId, { fromSeq: first.nextSeq, untilExit: false, maxWaitMs: 10 });
    expect(next.chunks).toEqual([]);
  });

  it('waits for initial chunks when untilExit=false', async () => {
    const manager = new TerminalSessionManager({ maxChunksPerSession: 2000 });
    const { sessionId } = await manager.start({
      command: 'node',
      args: ['-e', "console.log('hello-fast')"],
    });

    const r = await manager.follow(sessionId, { fromSeq: 1, untilExit: false, maxWaitMs: 5000 });
    expect(r.chunks.map((c) => c.data).join('')).toContain('hello-fast');
  });

  it('supports timeout follow and later resume', async () => {
    const manager = new TerminalSessionManager({ maxChunksPerSession: 2000 });
    const { sessionId } = await manager.start({
      command: 'node',
      args: ['-e', "setTimeout(()=>console.log('late'), 1200);"],
    });
    const early = await manager.follow(sessionId, { fromSeq: 1, untilExit: false, maxWaitMs: 200 });
    expect(early.chunks).toEqual([]);
    const late = await manager.follow(sessionId, { fromSeq: early.nextSeq, untilExit: true, maxWaitMs: 5000 });
    expect(late.done).toBe(true);
    expect(late.chunks.map((c) => c.data).join('')).toContain('late');
  });

  it('supports cancel and status transition', async () => {
    const manager = new TerminalSessionManager({ maxChunksPerSession: 2000 });
    const { sessionId } = await manager.start({
      command: 'node',
      args: ['-e', "setInterval(()=>console.log('tick'), 100);"],
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await manager.cancel(sessionId);
    const info = manager.get(sessionId);
    expect(info?.status).toBe('killed');
  });

  it('isolates concurrent sessions', async () => {
    const manager = new TerminalSessionManager({ maxChunksPerSession: 2000 });
    const s1 = await manager.start({ command: 'node', args: ['-e', "console.log('S1');"] });
    const s2 = await manager.start({ command: 'node', args: ['-e', "console.log('S2');"] });
    const r1 = await manager.follow(s1.sessionId, { untilExit: true, maxWaitMs: 5000 });
    const r2 = await manager.follow(s2.sessionId, { untilExit: true, maxWaitMs: 5000 });
    expect(r1.chunks.map((c) => c.data).join('')).toContain('S1');
    expect(r1.chunks.map((c) => c.data).join('')).not.toContain('S2');
    expect(r2.chunks.map((c) => c.data).join('')).toContain('S2');
    expect(r2.chunks.map((c) => c.data).join('')).not.toContain('S1');
  });

  it('throws on missing session for follow/respond and returns empty chunks for unknown session', async () => {
    const manager = new TerminalSessionManager();
    await expect(manager.follow('missing', { untilExit: false, maxWaitMs: 10 })).rejects.toThrow('Session not found');
    await expect(manager.respond('missing', 'x')).rejects.toThrow('Session not found');
    expect(manager.getChunksSince('missing', 1)).toEqual([]);
  });

  it('emits prompt via regex and idle timeout', async () => {
    const manager = new TerminalSessionManager();
    const prompts: string[] = [];
    const off = manager.onInteractionPrompt((p) => prompts.push(p.promptText));

    const { sessionId } = await manager.start({
      command: 'node',
      args: ['-e', "console.log('Password:'); setTimeout(()=>process.exit(0), 120);"],
      promptPatterns: [{ name: 'pw', regex: /Password:/ }],
      idleTimeoutMs: 80,
    });

    await manager.follow(sessionId, { untilExit: true, maxWaitMs: 2000 });
    expect(prompts.length).toBeGreaterThan(0);
    off();
    await manager.cancel(sessionId);
  });

  it('respond throws when session is not writable (status != running)', async () => {
    const manager = new TerminalSessionManager();
    const { sessionId } = await manager.start({
      command: 'node',
      args: ['-e', "console.log('done-now');"],
    });
    await manager.follow(sessionId, { untilExit: true, maxWaitMs: 5000 });
    await expect(manager.respond(sessionId, 'x')).rejects.toThrow('Session not writable');
  });

  it('cancel clears idleTimer when scheduled', async () => {
    const manager = new TerminalSessionManager();
    const { sessionId } = await manager.start({
      command: 'node',
      args: ['-e', 'setTimeout(()=>{}, 5000);'],
      idleTimeoutMs: 2000,
    });
    // Cancel before idle timeout fires: should clear idleTimer branch.
    await new Promise((r) => setTimeout(r, 100));
    await manager.cancel(sessionId);
    const info = manager.get(sessionId);
    expect(info?.status).toBe('killed');
  });

  it('covers listener registration/unregistration helpers', async () => {
    const manager = new TerminalSessionManager();
    const offOut = manager.onOutput((_c) => {});
    offOut();
    const offStatus = manager.onStatusUpdate((_u) => {});
    offStatus();
    const offPrompt = manager.onInteractionPrompt((_p) => {});
    offPrompt();
  });
});
