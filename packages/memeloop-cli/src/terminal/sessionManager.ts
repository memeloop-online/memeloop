/**
 * ITerminalSessionManager: start/manage long-running commands, stream stdout/stderr,
 * stdin write, interaction detection (timeout + regex prompt), process lifecycle, session list.
 */

import * as crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

import type { MemeLoopLogger } from 'memeloop';

import { launchManagedProcess, type ManagedProcess, type ProcessExit } from './managedProcess.js';
import type {
  TerminalFollowResult,
  TerminalInteractionPrompt,
  TerminalOutputChunk,
  TerminalSessionInfo,
  TerminalSessionReceipt,
  TerminalSessionSink,
  TerminalSessionStatus,
} from './types.js';

export type TerminalSessionMode = 'await' | 'background' | 'interactive' | 'service';

export interface StartSessionOptions {
  command: string;
  /** Lifetime owner: the caller for foreground work or the service for accepted work. */
  signal?: AbortSignal;
  /** Session-only background RPCs can be aborted before admission. */
  startupSignal?: AbortSignal;
  /** Reserve the resource and its output/receipt destination before any user code. */
  prepare?: (sessionId: string) => Promise<TerminalSessionSink | undefined>;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** Regex patterns to detect "prompt" (e.g. ">$ ", "Password:") for interaction detection */
  promptPatterns?: { name: string; regex: RegExp }[];
  /** If no output for this many ms, emit interaction prompt (optional) */
  idleTimeoutMs?: number;
  /** Execution deadline, independent of the observer's follow timeout. */
  timeoutMs?: number;
  mode?: TerminalSessionMode;
  parentConversationId?: string;
  backgroundTaskId?: string;
  label?: string;
  /**
   * When `mode === 'interactive'`, matched prompts call this (plan: bypass Agent, same as askQuestion).
   */
  askQuestion?: (question: string, signal?: AbortSignal) => Promise<string>;
  /** Rolling buffer cap for `getOutputText` / await completion (default 100KB). */
  maxRollingChars?: number;
}

export interface ITerminalSessionManager {
  start(options: StartSessionOptions): Promise<{ sessionId: string }>;
  waitForCompletion(sessionId: string): Promise<TerminalSessionReceipt>;
  list(): Promise<TerminalSessionInfo[]>;
  get(sessionId: string): TerminalSessionInfo | undefined;
  respond(sessionId: string, input: string): Promise<void>;
  cancel(sessionId: string): Promise<void>;
  signal(sessionId: string, signal: NodeJS.Signals): Promise<void>;
  /** Tail of rolling output buffer (plan §16.4 `terminal-get-output`). */
  getOutputText(sessionId: string, options?: { tailLines?: number; tailChars?: number }): string;
  follow(
    sessionId: string,
    options?: { fromSeq?: number; untilExit?: boolean; maxWaitMs?: number; signal?: AbortSignal },
  ): Promise<TerminalFollowResult>;
  /** Buffered output chunks for `memeloop.chat.pullTerminalSession` (in-memory sessions). */
  getChunksSince(sessionId: string, fromSeq?: number): TerminalOutputChunk[];
  onOutput(listener: (chunk: TerminalOutputChunk) => void): () => void;
  onStatusUpdate(listener: (update: { sessionId: string; status: TerminalSessionStatus; exitCode: number | null; ts: number }) => void): () => void;
  onInteractionPrompt(listener: (prompt: TerminalInteractionPrompt) => void): () => void;
  onSessionComplete(
    listener: (sessionId: string, info: TerminalSessionInfo, truncatedOutput: string) => void,
  ): () => void;
}

interface SessionState {
  sessionId: string;
  command: string;
  cwd: string;
  status: TerminalSessionStatus;
  exitCode: number | null;
  startedAt: number;
  exitedAt?: number;
  process?: ManagedProcess;
  completion?: Promise<TerminalSessionReceipt>;
  /** Stop failures must reach a task already waiting for completion, even if close never arrives. */
  waiting?: Promise<TerminalSessionReceipt>;
  rejectStop?: (error: TerminalStopUnconfirmedError) => void;
  stopping?: Promise<void>;
  sink?: TerminalSessionSink;
  writes: Promise<void>;
  outputError?: unknown;
  persistenceError?: string;
  signal?: NodeJS.Signals;
  errorCode?: string;
  closed: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
  deadline?: ReturnType<typeof setTimeout>;
  timedOut?: boolean;
  promptPatterns?: { name: string; regex: RegExp }[];
  idleTimeoutMs?: number;
  buffer: string;
  /** Full-output tail for getOutputText / await completion (plan §16.4). */
  rollingOutput: string;
  maxRollingChars: number;
  parentConversationId?: string;
  backgroundTaskId?: string;
  chunks: TerminalOutputChunk[];
  nextSeq: number;
  followers: Set<() => void>;
  cleanupInteractive?: () => void;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = error.code;
  return typeof code === 'string' ? code : undefined;
}

export class TerminalStopUnconfirmedError extends Error {
  readonly code = 'background_stop_unconfirmed';
  constructor(readonly sessionId: string, cause?: unknown) {
    super(`Terminal process tree stop not confirmed for ${sessionId}`, { cause });
    this.name = 'TerminalStopUnconfirmedError';
  }
}

async function closedWithin(process_: ManagedProcess, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      process_.closed.then(() => true),
      new Promise<false>(resolve => {
        timer = setTimeout(() => {
          resolve(false);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function isInteractiveCancellation(error: unknown): boolean {
  if (error instanceof DOMException && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return true;
  }
  return error instanceof Error && /cancel|abort|timeout/iu.test(error.message);
}

function appendRollingTail(current: string, add: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  const next = current + add;
  if (next.length <= maxChars) return next;
  return next.slice(next.length - maxChars);
}

export class TerminalSessionManager extends EventEmitter implements ITerminalSessionManager {
  private sessions = new Map<string, SessionState>();
  private outputListeners = new Set<(chunk: TerminalOutputChunk) => void>();
  private statusListeners = new Set<
    (update: { sessionId: string; status: TerminalSessionStatus; exitCode: number | null; ts: number }) => void
  >();
  private promptListeners = new Set<(prompt: TerminalInteractionPrompt) => void>();
  private sessionCompleteListeners = new Set<
    (sessionId: string, info: TerminalSessionInfo, truncatedOutput: string) => void
  >();
  private readonly maxChunksPerSession: number;

  private readonly logger?: Pick<MemeLoopLogger, 'warn'>;

  constructor(options?: { maxChunksPerSession?: number; logger?: Pick<MemeLoopLogger, 'warn'> }) {
    super();
    this.maxChunksPerSession = Math.max(1, Math.floor(options?.maxChunksPerSession ?? 4000));
    this.logger = options?.logger;
  }

  async start(options: StartSessionOptions): Promise<{ sessionId: string }> {
    options.signal?.throwIfAborted();
    options.startupSignal?.throwIfAborted();
    const sessionId = crypto.randomUUID();
    const cwd = options.cwd ?? process.cwd();
    const arguments_ = options.args ?? [];
    const environment = { ...process.env, ...options.env };
    const maxRolling = Math.max(1, Math.floor(options.maxRollingChars ?? 100_000));

    const sink = await options.prepare?.(sessionId);
    options.signal?.throwIfAborted();
    options.startupSignal?.throwIfAborted();

    const state: SessionState = {
      sessionId,
      command: options.label ?? options.command,
      cwd,
      status: 'running',
      exitCode: null,
      startedAt: Date.now(),
      closed: false,
      sink,
      writes: Promise.resolve(),
      promptPatterns: options.promptPatterns,
      idleTimeoutMs: options.mode === 'service' ? undefined : options.idleTimeoutMs,
      buffer: '',
      rollingOutput: '',
      maxRollingChars: maxRolling,
      parentConversationId: options.parentConversationId,
      backgroundTaskId: options.backgroundTaskId,
      chunks: [],
      nextSeq: 1,
      followers: new Set(),
    };
    this.sessions.set(sessionId, state);
    let closed: Promise<ProcessExit>;
    try {
      const managed = launchManagedProcess({ command: options.command, args: arguments_, cwd, env: environment });
      state.process = managed;
      closed = managed.closed;
      for (const stream of ['stdout', 'stderr'] as const) {
        const pipe = managed.child[stream];
        if (!pipe) continue;
        pipe.on('error', error => {
          state.outputError ??= error;
        });
        // StringDecoder retains partial multi-byte characters across chunks.
        pipe.setEncoding('utf8').on('data', (text: string) => {
          this.pushOutput(sessionId, stream, text, state);
          if (state.sink) {
            pipe.pause();
            void state.writes.then(() => pipe.resume());
          }
        });
      }
      managed.child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EPIPE') this.logger?.warn?.('Terminal input error', error.code);
      });
      // Await callers cannot respond while waiting for the child to exit.
      if (options.mode === 'await') managed.child.stdin?.end();
    } catch (error) {
      closed = Promise.resolve({ exitCode: null, errorCode: errorCode(error) ?? 'SPAWN_FAILED' });
    }
    const owner = options.signal;
    const cancel = () => {
      void this.cancel(sessionId).catch((error: unknown) => {
        this.logger?.warn?.('Failed to stop terminal session', errorCode(error));
      });
    };
    owner?.addEventListener('abort', cancel, { once: true });

    if (options.mode === 'interactive' && typeof options.askQuestion === 'function') {
      const aq = options.askQuestion;
      const interaction = new AbortController();
      let asking = false;
      const off = this.onInteractionPrompt((pr) => {
        if (pr.sessionId !== sessionId || asking) return;
        asking = true;
        void (async () => {
          try {
            const line = await aq(`终端 [${sessionId}] 等待输入:\n${pr.promptText}`, interaction.signal);
            interaction.signal.throwIfAborted();
            await this.respond(sessionId, line);
          } catch (error) {
            if (!isInteractiveCancellation(error)) {
              this.logger?.warn?.(`interactive terminal input failed for session '${sessionId}'`, error);
            }
          } finally {
            asking = false;
          }
        })();
      });
      state.cleanupInteractive = () => {
        off();
        interaction.abort();
      };
    }

    state.completion = closed.then(
      result => this.finish(state, result),
      (error: unknown) => {
        state.status = 'stopping';
        this.stopInteraction(state);
        this.emitStatusUpdate(sessionId, state.status, null);
        throw new TerminalStopUnconfirmedError(sessionId, error);
      },
    ).finally(() => owner?.removeEventListener('abort', cancel));
    // An RPC caller need not be waiting when the job settles. Preserve the
    // original promise (including rejection) for late waiters.
    state.waiting = Promise.race([
      state.completion,
      new Promise<never>((_resolve, reject) => {
        state.rejectStop = reject;
      }),
    ]);
    void state.waiting.catch((error: unknown) => {
      this.logger?.warn?.(`Terminal ${sessionId} incomplete`, errorCode(error));
    });

    if (options.idleTimeoutMs) {
      this.scheduleIdlePrompt(sessionId, state);
    }
    if (options.timeoutMs && options.timeoutMs > 0) {
      state.deadline = setTimeout(() => {
        state.timedOut = true;
        cancel();
      }, options.timeoutMs);
    }

    return { sessionId };
  }

  async waitForCompletion(sessionId: string): Promise<TerminalSessionReceipt> {
    const state = this.sessions.get(sessionId);
    if (!state?.completion || !state.waiting) throw new Error(`Session not found: ${sessionId}`);
    return state.closed ? state.completion : state.waiting;
  }

  private stopInteraction(state: SessionState): void {
    if (state.idleTimer) clearTimeout(state.idleTimer);
    if (state.deadline) clearTimeout(state.deadline);
    state.cleanupInteractive?.();
    state.cleanupInteractive = undefined;
  }

  private async finish(state: SessionState, result: ProcessExit): Promise<TerminalSessionReceipt> {
    state.closed = true;
    const exitedAt = Date.now();
    this.stopInteraction(state);
    await state.writes;
    const receipt: TerminalSessionReceipt = Object.freeze({
      ...result,
      sessionId: state.sessionId,
      status: result.errorCode ? 'failed' : result.signal || state.status === 'stopping' ? 'killed' : 'exited',
      startedAt: state.startedAt,
      exitedAt,
      lastSeq: state.nextSeq - 1,
      timedOut: state.timedOut,
      outputComplete: !state.outputError,
      truncatedOutput: this.truncateOutput(state.rollingOutput, 8000),
    });
    let failure = state.outputError;
    try {
      await state.sink?.finish(receipt);
    } catch (error) {
      failure = error;
    }
    state.sink = undefined;
    state.process = undefined;
    state.persistenceError = failure ? errorCode(failure) ?? 'TERMINAL_OUTPUT_PERSISTENCE_FAILED' : undefined;
    state.status = receipt.status;
    state.exitedAt = exitedAt;
    state.exitCode = result.exitCode;
    state.signal = result.signal;
    state.errorCode = result.errorCode;
    for (const wake of state.followers) wake();
    for (const listener of this.sessionCompleteListeners) {
      this.notify(listener, state.sessionId, this.toInfo(state), receipt.truncatedOutput);
    }
    this.emitStatusUpdate(state.sessionId, state.status, state.exitCode);
    if (failure) throw failure instanceof Error ? failure : new Error('Terminal persistence failed');
    return receipt;
  }

  private notify<T extends unknown[]>(callback: (...values: T) => unknown, ...values: T): void {
    const report = (error: unknown) => {
      this.logger?.warn?.('Terminal observer failed', errorCode(error));
    };
    try {
      const result = callback(...values);
      if (result instanceof Promise) void result.catch(report);
    } catch (error) {
      report(error);
    }
  }

  private pushOutput(
    sessionId: string,
    stream: 'stdout' | 'stderr',
    text: string,
    state: SessionState,
  ): void {
    const seq = state.nextSeq++;
    const ts = Date.now();
    const chunk: TerminalOutputChunk = Object.freeze({ sessionId, seq, stream, data: text, ts });
    state.chunks.push(chunk);
    if (state.chunks.length > this.maxChunksPerSession) {
      state.chunks.splice(0, state.chunks.length - this.maxChunksPerSession);
    }
    const sink = state.sink;
    if (sink) {
      state.writes = state.writes.then(() => sink.append(chunk)).catch((error: unknown) => {
        state.outputError ??= error instanceof Error ? error : new Error('Terminal output persistence failed');
      });
    }
    for (const listener of this.outputListeners) this.notify(listener, chunk);
    for (const wake of state.followers) wake();

    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = undefined;
    }

    state.rollingOutput = appendRollingTail(state.rollingOutput, text, state.maxRollingChars);
    if (!state.idleTimeoutMs && !state.promptPatterns?.length) return;
    state.buffer = appendRollingTail(state.buffer, text, state.maxRollingChars);
    if (state.status === 'running' && state.promptPatterns?.length) {
      for (const { name, regex } of state.promptPatterns) {
        if (regex.test(state.buffer)) {
          const prompt: TerminalInteractionPrompt = {
            sessionId,
            promptText: state.buffer.slice(-200),
            patternName: name,
            timestamp: ts,
          };
          for (const listener of this.promptListeners) this.notify(listener, prompt);
          state.buffer = '';
          break;
        }
      }
    }

    if (state.idleTimeoutMs) {
      this.scheduleIdlePrompt(sessionId, state);
    }
  }

  private scheduleIdlePrompt(sessionId: string, state: SessionState): void {
    if (state.status !== 'running' || !state.idleTimeoutMs) return;
    state.idleTimer = setTimeout(() => {
      state.idleTimer = undefined;
      const prompt: TerminalInteractionPrompt = {
        sessionId,
        promptText: state.buffer || '(no output yet)',
        timestamp: Date.now(),
      };
      for (const listener of this.promptListeners) this.notify(listener, prompt);
    }, state.idleTimeoutMs);
  }

  async list(): Promise<TerminalSessionInfo[]> {
    return Array.from(this.sessions.values()).map((s) => this.toInfo(s));
  }

  get(sessionId: string): TerminalSessionInfo | undefined {
    const s = this.sessions.get(sessionId);
    return s ? this.toInfo(s) : undefined;
  }

  getChunksSince(sessionId: string, fromSeq = 1): TerminalOutputChunk[] {
    const s = this.sessions.get(sessionId);
    if (!s) return [];
    // Retention only removes a prefix, so the remaining sequence numbers are contiguous.
    const firstSeq = s.nextSeq - s.chunks.length;
    return s.chunks.slice(Math.max(0, Math.ceil(fromSeq) - firstSeq));
  }

  private truncateOutput(s: string, max: number): string {
    if (s.length <= max) return s;
    const head = 1500;
    const tail = max - head - 40;
    return `${s.slice(0, head)}\n[... truncated ${s.length - head - tail} chars ...]\n${s.slice(s.length - tail)}`;
  }

  private toInfo(s: SessionState): TerminalSessionInfo {
    return {
      sessionId: s.sessionId,
      command: s.command,
      cwd: s.cwd,
      status: s.status,
      exitCode: s.exitCode,
      startedAt: s.startedAt,
      exitedAt: s.exitedAt,
      signal: s.signal,
      errorCode: s.errorCode,
      parentConversationId: s.parentConversationId,
      backgroundTaskId: s.backgroundTaskId,
      persistenceError: s.persistenceError,
    };
  }

  getOutputText(sessionId: string, options?: { tailLines?: number; tailChars?: number }): string {
    const s = this.sessions.get(sessionId);
    if (!s) return '';
    let t = s.rollingOutput;
    const tailChars = options?.tailChars;
    if (typeof tailChars === 'number' && tailChars > 0 && t.length > tailChars) {
      t = t.slice(-tailChars);
    }
    const tailLines = options?.tailLines;
    if (typeof tailLines === 'number' && tailLines > 0) {
      const lines = t.split('\n');
      t = lines.slice(-tailLines).join('\n');
    }
    return t;
  }

  async signal(sessionId: string, sig: NodeJS.Signals): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`Session not found: ${sessionId}`);
    if (s.status === 'running' && !s.closed) s.process?.signal(sig);
  }

  async respond(sessionId: string, input: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`Session not found: ${sessionId}`);
    if (s.status !== 'running' || !s.process?.child.stdin?.writable) {
      throw new Error(`Session not writable: ${sessionId}`);
    }
    s.process.child.stdin.write(input + '\n');
  }

  async cancel(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`Session not found: ${sessionId}`);
    if (s.closed || !s.process) {
      await s.completion;
      return;
    }
    if (s.stopping) return s.stopping;
    s.status = 'stopping';
    this.stopInteraction(s);
    s.stopping = this.stopTree(s, s.process).finally(() => {
      s.stopping = undefined;
    });
    this.emitStatusUpdate(sessionId, s.status, null);
    return s.stopping;
  }

  private async stopTree(state: SessionState, managed: ManagedProcess): Promise<void> {
    try {
      managed.signal('SIGTERM');
      if (!await closedWithin(managed, 750)) {
        managed.signal('SIGKILL');
        if (!await closedWithin(managed, 5000)) throw new Error('Terminal stop timed out');
      }
    } catch (error) {
      const unconfirmed = new TerminalStopUnconfirmedError(state.sessionId, error);
      state.rejectStop?.(unconfirmed);
      throw unconfirmed;
    }
    await state.completion;
  }

  async follow(
    sessionId: string,
    options?: { fromSeq?: number; untilExit?: boolean; maxWaitMs?: number; signal?: AbortSignal },
  ): Promise<TerminalFollowResult> {
    const fromSeq = Math.max(1, options?.fromSeq ?? 1);
    const untilExit = options?.untilExit === true;
    const maxWaitMs = options?.maxWaitMs ?? 30_000;
    const maxUntil = maxWaitMs > 0 ? Date.now() + maxWaitMs : Number.POSITIVE_INFINITY;

    const signal = options?.signal;
    signal?.throwIfAborted();
    const state = this.sessions.get(sessionId);
    if (!state) throw new Error(`Session not found: ${sessionId}`);
    const done = () => state.status !== 'running' && state.status !== 'stopping';
    const ready = () => done() || (!untilExit && state.nextSeq - 1 >= fromSeq);
    while (!ready() && Date.now() < maxUntil) {
      await new Promise<void>(resolve => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', finish);
          state.followers.delete(wake);
          resolve();
        };
        const wake = () => {
          if (ready()) finish();
        };
        state.followers.add(wake);
        signal?.addEventListener('abort', finish, { once: true });
        if (Number.isFinite(maxUntil)) timer = setTimeout(finish, Math.min(2_147_483_647, maxUntil - Date.now()));
      });
      signal?.throwIfAborted();
    }
    return {
      sessionId,
      status: state.status,
      exitCode: state.exitCode,
      nextSeq: state.nextSeq,
      done: done(),
      chunks: this.getChunksSince(sessionId, fromSeq),
    };
  }

  onOutput(listener: (chunk: TerminalOutputChunk) => void): () => void {
    this.outputListeners.add(listener);
    return () => this.outputListeners.delete(listener);
  }

  onStatusUpdate(
    listener: (update: { sessionId: string; status: TerminalSessionStatus; exitCode: number | null; ts: number }) => void,
  ): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  onInteractionPrompt(listener: (prompt: TerminalInteractionPrompt) => void): () => void {
    this.promptListeners.add(listener);
    return () => this.promptListeners.delete(listener);
  }

  onSessionComplete(
    listener: (sessionId: string, info: TerminalSessionInfo, truncatedOutput: string) => void,
  ): () => void {
    this.sessionCompleteListeners.add(listener);
    return () => this.sessionCompleteListeners.delete(listener);
  }

  private emitStatusUpdate(sessionId: string, status: TerminalSessionStatus, exitCode: number | null): void {
    const payload = { sessionId, status, exitCode, ts: Date.now() };
    for (const listener of this.statusListeners) this.notify(listener, payload);
  }
}
