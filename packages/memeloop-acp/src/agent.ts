import { AgentApp, PROTOCOL_VERSION, RequestError, type RequestPermissionRequest, type SessionUpdate, type StopReason } from '@agentclientprotocol/sdk';
import type { Readable, Writable } from 'node:stream';
import { stdio } from './stream.js';

export type { SessionUpdate };
export interface ConversationTurn {
  sessionId: string;
  text: string;
  signal: AbortSignal;
  update(event: SessionUpdate): Promise<void>;
  permission(request: Omit<RequestPermissionRequest, 'sessionId'>): Promise<string | undefined>;
}

export interface ConversationHost {
  start(cwd: string): Promise<string>;
  resume?(id: string, cwd: string): Promise<boolean>;
  // Hosts can omit a return value for end_turn, including on just one branch.
  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type
  prompt(turn: ConversationTurn): Promise<StopReason | void>;
}

/** Sessions must be explicitly opened on this connection before prompting. */
export function serveAgent(host: ConversationHost, input: Readable = process.stdin, output: Writable = process.stdout) {
  const sessions = new Set<string>();
  const running = new Map<string, AbortController>();
  const app = new AgentApp()
    .onRequest('initialize', () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: host.resume ? { sessionCapabilities: { resume: {} } } : {},
    }))
    .onRequest('session/new', async ({ params }) => {
      const sessionId = await host.start(params.cwd);
      sessions.add(sessionId);
      return { sessionId };
    })
    .onRequest('session/resume', async ({ params: { sessionId, cwd } }) => {
      if (running.has(sessionId)) throw RequestError.invalidRequest(undefined, 'Session busy');
      if (!host.resume) throw RequestError.methodNotFound('session/resume');
      if (!await host.resume(sessionId, cwd)) throw RequestError.sessionNotFound(sessionId);
      sessions.add(sessionId);
      return {};
    })
    .onNotification('session/cancel', ({ params }) => running.get(params.sessionId)?.abort())
    .onRequest('session/prompt', async ({ params: { sessionId, prompt }, client, signal: request }) => {
      if (!sessions.has(sessionId)) throw RequestError.sessionNotFound(sessionId);
      if (running.has(sessionId)) throw RequestError.invalidRequest(undefined, 'Session busy');
      const text = prompt.map(block => {
        if (block.type !== 'text') throw RequestError.invalidParams(undefined, 'Text prompts only');
        return block.text;
      }).join('\n');
      if (!text.trim()) throw RequestError.invalidParams(undefined, 'Empty prompt');
      const controller = new AbortController();
      running.set(sessionId, controller);
      const signal = AbortSignal.any([controller.signal, request]);
      try {
        const reason = await host.prompt({
          sessionId,
          text,
          signal,
          async update(update) {
            signal.throwIfAborted();
            await client.notify('session/update', { sessionId, update });
          },
          async permission(parameters) {
            signal.throwIfAborted();
            const { outcome } = await client.request('session/request_permission', { ...parameters, sessionId }, { cancellationSignal: signal, stopWaitingOnCancel: true });
            if (signal.aborted || outcome.outcome !== 'selected') return undefined;
            return parameters.options.filter(o => o.optionId === outcome.optionId).length === 1
              ? outcome.optionId
              : undefined;
          },
        });
        return { stopReason: signal.aborted ? 'cancelled' : reason ?? 'end_turn' };
      } catch (error) {
        if (signal.aborted) return { stopReason: 'cancelled' };
        throw error;
      } finally {
        running.delete(sessionId);
      }
    });
  const connection = app.connect(stdio(input, output));
  connection.signal.addEventListener('abort', () => {
    for (const turn of running.values()) turn.abort();
  }, { once: true });
  return connection;
}
