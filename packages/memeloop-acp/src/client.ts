import {
  ClientApp,
  type InitializeResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptResponse,
  PROTOCOL_VERSION,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from '@agentclientprotocol/sdk';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { stdio } from './stream.js';

export type { RequestPermissionRequest, SessionNotification };

export interface AgentCommand {
  command: string;
  args?: readonly string[];
}

/** Use the installed adapter, never the non-ACP codex app-server protocol. */
export function codexAgent(): AgentCommand {
  const name = '@agentclientprotocol/codex-acp';
  // Never search the agent's --cwd. Resolve from the installed client, CLI or invoking project.
  for (const from of [import.meta.url, resolve(process.argv[1] || 'cli.js'), resolve('package.json')]) {
    try {
      return { command: process.execPath, args: [createRequire(from).resolve(name)] };
    } catch { /* Not installed here. */ }
  }
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    const exe = join(directory, process.platform === 'win32' ? 'codex-acp.exe' : 'codex-acp');
    if (existsSync(exe)) return { command: exe };
    if (process.platform === 'win32' && existsSync(join(directory, 'codex-acp.cmd'))) {
      // Resolve npm global and node_modules/.bin layouts without running cmd.exe.
      try {
        return { command: process.execPath, args: [createRequire(join(directory, 'package.json')).resolve(name)] };
      } catch { /* Ignore unrelated shims. */ }
    }
  }
  throw new Error('Install @agentclientprotocol/codex-acp or put a native codex-acp on PATH');
}

export interface DelegateOptions extends AgentCommand {
  cwd?: string;
  /** Complete child environment; defaults to OS paths and locale only. */
  env?: NodeJS.ProcessEnv;
  onUpdate?: (event: SessionNotification) => void;
  onStderr?: (text: string) => void;
  /** Return an offered option ID. Missing, invalid or failed decisions never grant access. */
  permission?: (request: RequestPermissionRequest, signal: AbortSignal) => string | undefined | Promise<string | undefined>;
  startupTimeoutMs?: number;
  cancelTimeoutMs?: number;
}

export interface ExternalAgent {
  readonly info: InitializeResponse;
  readonly closed: Promise<void>;
  start(): Promise<string>;
  resume(sessionId: string): Promise<string>;
  prompt(sessionId: string, text: string, signal?: AbortSignal): Promise<PromptResponse>;
  cancel(sessionId: string): Promise<void>;
  close(): Promise<void>;
}

function childEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (
    const key of [
      'PATH',
      'SystemRoot',
      'WINDIR',
      'PATHEXT',
      'HOME',
      'USERPROFILE',
      'APPDATA',
      'LOCALAPPDATA',
      'TEMP',
      'TMP',
      'TMPDIR',
      'LANG',
      'LC_ALL',
      'TZ',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'CODEX_HOME',
      'CODEX_PATH',
    ]
  ) {
    if (process.env[key] !== undefined) environment[key] = process.env[key];
  }
  return environment;
}

/** One child per connection. Multiple independent sessions may share it. */
export async function connectAgent(options: DelegateOptions): Promise<ExternalAgent> {
  const cwd = resolve(options.cwd ?? '.');
  const child = spawn(options.command, options.args ?? [], {
    cwd,
    env: options.env ?? childEnvironment(),
    windowsHide: true,
    stdio: 'pipe',
    shell: false,
  });
  const exited = new Promise<void>(done =>
    child.once('close', () => {
      done();
    })
  );
  const turns = new Map<string, { abort: AbortController; timer?: NodeJS.Timeout }>();
  const app = new ClientApp()
    .onNotification('session/update', ({ params }) => options.onUpdate?.(params))
    .onRequest('session/request_permission', async ({ params, signal }): Promise<RequestPermissionResponse> => {
      const turn = turns.get(params.sessionId);
      const active = turn ? AbortSignal.any([signal, turn.abort.signal]) : signal;
      let id: string | undefined;
      try {
        if (turn && !active.aborted) id = await options.permission?.(params, active);
      } catch { /* fail closed */ }
      if (active.aborted) return { outcome: { outcome: 'cancelled' } };
      const choice = (id && params.options.find(o => o.optionId === id)) ||
        params.options.find(o => o.kind === 'reject_once');
      if (choice && params.options.filter(o => o.optionId === choice.optionId).length !== 1) {
        return { outcome: { outcome: 'cancelled' } };
      }
      return { outcome: choice ? { outcome: 'selected', optionId: choice.optionId } : { outcome: 'cancelled' } };
    });
  const connection = app.connect(stdio(child.stdout, child.stdin));
  const { agent, closed } = connection;
  const fail = (error: Error) => {
    connection.close(error);
  };
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  child.stderr.on('error', fail);
  child.stderr.setEncoding('utf8').on('data', (text: string) => options.onStderr?.(text));
  child.once('exit', (code, signal) => {
    if (code !== 0) fail(new Error('ACP child exited: ' + String(signal ?? code)));
  });

  const cleanup = closed.then(async () => {
    for (const turn of turns.values()) turn.abort.abort();
    if (!child.stdin.writableEnded) child.stdin.end();
    const terminate = setTimeout(() => child.kill(), 2500);
    const force = setTimeout(() => child.kill('SIGKILL'), 4000);
    await exited;
    clearTimeout(terminate);
    clearTimeout(force);
  });
  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= shutdown();
  }
  async function shutdown() {
    // Let the adapter drain its notifications and stop its own app-server on EOF.
    if (!child.stdin.writableEnded && !turns.size && !child.stdin.destroyed) {
      child.stdin.end();
      const deadline = setTimeout(() => {
        connection.close();
      }, 1500);
      try {
        await closed;
      } finally {
        clearTimeout(deadline);
      }
    } else connection.close();
    await cleanup;
  }
  async function startup<T>(operation: Promise<T>) {
    const timer = setTimeout(() => {
      fail(new Error('ACP startup timed out'));
    }, options.startupTimeoutMs ?? 30000);
    try {
      return await operation;
    } finally {
      clearTimeout(timer);
    }
  }
  async function cancel(sessionId: string) {
    const turn = turns.get(sessionId);
    if (!turn || turn.abort.signal.aborted) return;
    turn.abort.abort();
    turn.timer = setTimeout(() => {
      fail(new Error('ACP cancellation timed out'));
    }, options.cancelTimeoutMs ?? 5000);
    await agent.notify('session/cancel', { sessionId });
  }
  try {
    const info = await startup(agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }));
    if (info.protocolVersion !== PROTOCOL_VERSION) throw new Error('Incompatible ACP protocol version');
    const session = { cwd, mcpServers: [] };
    return {
      info,
      closed: cleanup,
      close,
      cancel,
      async start() {
        const response = agent.request<NewSessionResponse, NewSessionRequest>('session/new', session);
        return (await startup(response)).sessionId;
      },
      async resume(sessionId) {
        const caps = info.agentCapabilities;
        if (caps?.sessionCapabilities?.resume) {
          await startup(agent.request('session/resume', { ...session, sessionId }));
        } else if (caps?.loadSession) {
          await startup(agent.request('session/load', { ...session, sessionId }));
        } else throw new Error('Agent cannot resume sessions');
        return sessionId;
      },
      async prompt(sessionId, text, signal) {
        signal?.throwIfAborted();
        if (turns.has(sessionId)) throw new Error('Session already prompting');
        const turn = { abort: new AbortController(), timer: undefined as NodeJS.Timeout | undefined };
        turns.set(sessionId, turn);
        const stop = () => {
          void cancel(sessionId).catch(fail);
        };
        signal?.addEventListener('abort', stop, { once: true });
        try {
          return await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
        } finally {
          signal?.removeEventListener('abort', stop);
          turns.delete(sessionId);
          clearTimeout(turn.timer);
          turn.abort.abort();
        }
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Bind the executable in trusted host code. Delegated input is text, never argv. */
export function createAcpDelegate(options: DelegateOptions) {
  const trusted = { ...options, args: options.args?.slice() };
  return async (text: string, signal?: AbortSignal, resumeId?: string) => {
    signal?.throwIfAborted();
    const agent = await connectAgent(trusted);
    try {
      signal?.throwIfAborted();
      const sessionId = resumeId ? await agent.resume(resumeId) : await agent.start();
      const response = await agent.prompt(sessionId, text, signal);
      return { sessionId, ...response };
    } finally {
      await agent.close();
    }
  };
}
