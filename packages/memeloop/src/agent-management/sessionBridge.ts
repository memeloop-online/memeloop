import type { MemeLoopRunState } from '../runtime.js';

export interface SessionBridgeRun {
  requestId: string;
  runId: string;
}

export interface SessionBridgeStatus extends SessionBridgeRun {
  state: MemeLoopRunState;
}

/** A completed run does not imply that all its text was available to this viewer. */
export type SessionBridgeNoticeReason = 'blocked' | 'truncated' | 'replay-unavailable';

export type SessionBridgeUpdate =
  | { type: 'status'; state: MemeLoopRunState }
  | { type: 'notice'; reason: SessionBridgeNoticeReason }
  | { type: 'text'; text: string };

export type SessionBridgeOperation = 'send' | 'watch' | 'status' | 'stop';

export const SESSION_BRIDGE_LIMITS = Object.freeze({
  requestBytes: 64 * 1024,
  bodyTimeoutMs: 15_000,
  textCodeUnits: 64 * 1024,
  streams: 32,
  retainedRuns: 32,
  reconnectMs: 30_000,
  streamMs: 5 * 60_000,
});

export function validBridgeId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/u.test(value);
}

export function validBridgeState(value: unknown): value is MemeLoopRunState {
  return value === 'accepted' || value === 'queued' || value === 'running' ||
    value === 'completed' || value === 'failed' || value === 'cancelled';
}

export function terminal(state: MemeLoopRunState): boolean {
  return state === 'completed' || state === 'failed' || state === 'cancelled';
}

/** Bound bytes before decoding/parsing, including chunked transfers without a Content-Length. */
export async function readBridgeJson(body: ReadableStream<Uint8Array> | null, signal?: AbortSignal): Promise<unknown> {
  if (!body) throw new TypeError();
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let interrupted = false;
  const interrupt = () => {
    interrupted = true;
    void reader.cancel().catch(() => undefined);
  };
  const timer = setTimeout(interrupt, SESSION_BRIDGE_LIMITS.bodyTimeoutMs);
  signal?.addEventListener('abort', interrupt, { once: true });
  let size = 0;
  let json = '';
  try {
    if (signal?.aborted) throw new TypeError();
    for (;;) {
      const { done, value } = await reader.read();
      if (interrupted) throw new TypeError();
      if (done) return JSON.parse(json + decoder.decode());
      size += value.byteLength;
      if (size > SESSION_BRIDGE_LIMITS.requestBytes) throw new RangeError();
      json += decoder.decode(value, { stream: true });
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', interrupt);
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
