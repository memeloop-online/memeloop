import {
  readBridgeJson,
  SESSION_BRIDGE_LIMITS,
  type SessionBridgeOperation,
  type SessionBridgeRun,
  type SessionBridgeStatus,
  type SessionBridgeUpdate,
  terminal,
  validBridgeId,
  validBridgeState,
} from './sessionBridge.js';

export interface SessionBridgeClientOptions {
  endpoint: string | URL;
  /** Inject a host-authenticated fetch for desktop/custom transports. */
  fetch?: typeof fetch;
}

type CallOptions = { signal?: AbortSignal };
type Send = { requestId: string; message: string };

export interface SessionBridgeClient {
  /** Retry a lost acknowledgement with the same requestId and unchanged message. */
  send(input: Send, options?: CallOptions): Promise<SessionBridgeStatus>;
  status(run: SessionBridgeRun, options?: CallOptions): Promise<SessionBridgeStatus>;
  stop(run: SessionBridgeRun, options?: CallOptions): Promise<SessionBridgeStatus>;
  /**
   * Append plain text from the start on each watch. A notice marks incomplete output;
   * keep reading for the actual run state. Cold watches have status but no replay.
   */
  watch(run: SessionBridgeRun, options?: CallOptions): AsyncIterable<SessionBridgeUpdate>;
}

/** Never attach server response bodies, untrusted statusText, URLs or transport exceptions. */
export class SessionBridgeError extends Error {
  constructor(readonly status: number) {
    super('Session bridge request failed');
    this.name = 'SessionBridgeError';
  }
}

function failure(signal?: AbortSignal): Error {
  return signal?.aborted ? new DOMException('Aborted', 'AbortError') : new SessionBridgeError(0);
}

function matches(value: unknown, input: Send | SessionBridgeRun): value is Record<string, unknown> & SessionBridgeRun {
  return typeof value === 'object' && value !== null && 'requestId' in value && 'runId' in value &&
    value.requestId === input.requestId && validBridgeId(value.requestId) && validBridgeId(value.runId) &&
    (!('runId' in input) || input.runId === value.runId);
}

async function* readUpdates(body: ReadableStream<Uint8Array>, run: SessionBridgeRun, signal?: AbortSignal): AsyncIterable<SessionBridgeUpdate> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  // JSON can escape one UTF-16 code unit as six ASCII characters.
  const maxLine = 6 * SESSION_BRIDGE_LIMITS.textCodeUnits + 1024;
  let pending = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break; // EOF without a terminal frame is a disconnect, never success.
      const lines = (pending + decoder.decode(value, { stream: true })).split('\n');
      pending = lines.pop()!;
      if (pending.length > maxLine) break;
      for (const line of lines) {
        if (line.length > maxLine || signal?.aborted) throw failure(signal);
        const event: unknown = JSON.parse(line);
        if (!matches(event, run)) throw failure(signal);
        if (event.type === 'status' && validBridgeState(event.state)) {
          yield { type: 'status', state: event.state };
          if (terminal(event.state)) return;
        } else if (event.type === 'notice' && (event.reason === 'blocked' || event.reason === 'truncated' || event.reason === 'replay-unavailable')) {
          yield { type: 'notice', reason: event.reason };
        } else if (event.type === 'text' && typeof event.text === 'string' && event.text.length <= SESSION_BRIDGE_LIMITS.textCodeUnits) {
          yield { type: 'text', text: event.text };
        } else {
          throw failure(signal);
        }
      }
    }
  } catch {
    // Do not forward parser/reader errors or partial frames.
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  throw failure(signal);
}

export function createSessionBridgeClient(options: SessionBridgeClientOptions): SessionBridgeClient {
  async function post(operation: SessionBridgeOperation, input: Send | SessionBridgeRun, signal?: AbortSignal) {
    const body = 'message' in input
      ? { operation, requestId: input.requestId, message: input.message }
      : { operation, requestId: input.requestId, runId: input.runId };
    const format = operation === 'watch' ? 'application/x-ndjson' : 'application/json';
    let response: Response;
    try {
      response = await (options.fetch ?? globalThis.fetch)(options.endpoint, {
        method: 'POST',
        mode: 'same-origin',
        credentials: 'same-origin',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', Accept: format },
        body: JSON.stringify(body),
        signal,
      });
    } catch {
      throw failure(signal);
    }
    if (!response.ok || !response.body || response.headers.get('content-type')?.split(';', 1)[0].trim() !== format) {
      void response.body?.cancel().catch(() => undefined);
      throw new SessionBridgeError(response.status);
    }
    return response.body;
  }

  async function call(operation: 'send' | 'status' | 'stop', input: Send | SessionBridgeRun, { signal }: CallOptions = {}): Promise<SessionBridgeStatus> {
    const body = await post(operation, input, signal);
    try {
      const result = await readBridgeJson(body, signal);
      if (matches(result, input) && validBridgeState(result.state)) {
        return { requestId: result.requestId, runId: result.runId, state: result.state };
      }
    } catch {
      // Invalid/partial responses have no public diagnostics.
    }
    throw failure(signal);
  }

  return {
    send: (input, callOptions) => call('send', input, callOptions),
    status: (run, callOptions) => call('status', run, callOptions),
    stop: (run, callOptions) => call('stop', run, callOptions),
    async *watch(run, { signal } = {}) {
      const body = await post('watch', run, signal);
      yield* readUpdates(body, run, signal);
    },
  };
}
