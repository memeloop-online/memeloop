import { linkAbortSignals } from '../agent-management/abortSignals.js';
import { isValidAgentRpcIdentifier } from './agentDeviceRpc.js';
import { bindFramedStreamLifecycle } from './framedStreamLifecycle.js';
import { createJsonFrameReader, encodeJsonFrames } from './jsonFrame.js';
import type { DeviceNetworkService, MemeLoopDuplexStream } from './types.js';

export const ARTIFACT_STREAM_PROTOCOL = '/memeloop/artifact/1.0.0' as const;
export const ARTIFACT_STREAM_CHUNK_BYTES = 64 * 1024;
// Allow up to six JSON bytes per UTF-16 unit of an opaque conversation ID.
const REQUEST_BYTES = 4096;
const REQUEST_MS = 10_000;
const IDLE_MS = 60_000;
const OK = 1;

export interface ArtifactStreamRequest {
  sessionId: string;
  artifactId: string;
  /** Full size from the already authorized manifest, including any resumed prefix. */
  byteLength: number;
  offset?: number;
}

export interface ArtifactStreamAccess {
  /** Supplied by the authenticated connection, never by the request. */
  remotePeerId: string;
  sessionId: string;
  artifactId: string;
  offset: number;
  signal: AbortSignal;
}

export interface ArtifactStreamSource {
  byteLength: number;
  /** Lazy, from the requested offset to EOF. Stop reading when access.signal aborts. */
  source: AsyncIterable<Uint8Array>;
}

/** Resolve only a live session owned by this peer and an artifact in its manifest.
 * Return undefined for expired/denied/unknown IDs. Never interpret IDs as paths. */
export type ArtifactStreamProvider = (
  access: ArtifactStreamAccess,
) => ArtifactStreamSource | undefined | Promise<ArtifactStreamSource | undefined>;

export interface ReadArtifactStreamOptions extends ArtifactStreamRequest {
  signal?: AbortSignal;
  /** Legacy RPC reader for the same range, only on unsupported protocol negotiation. */
  fallback?: () => AsyncIterable<Uint8Array>;
}

function parseRequest(value: unknown): Required<ArtifactStreamRequest> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const { sessionId, artifactId, offset, byteLength } = value as Record<string, unknown>;
    if (
      Object.keys(value).length === 4 &&
      isValidAgentRpcIdentifier(sessionId) && typeof artifactId === 'string' && /^[\w-][\w.:-]{0,511}$/u.test(artifactId) &&
      typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 &&
      typeof byteLength === 'number' && Number.isSafeInteger(byteLength) && byteLength >= offset
    ) return { sessionId, artifactId, offset, byteLength };
  }
  throw new Error('invalid_artifact_stream_request');
}

/** One deadline per pending operation. Consumer backpressure is not read idleness. */
async function wait<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  let cancel: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    cancel = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error('artifact_stream_cancelled'));
    };
    timer = setTimeout(() => {
      reject(new Error('artifact_stream_timeout'));
    }, IDLE_MS);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
  });
  try {
    const result = await Promise.race([operation, interrupted]);
    signal.throwIfAborted();
    return result;
  } finally {
    clearTimeout(timer!);
    signal.removeEventListener('abort', cancel!);
  }
}

// The single small length-prefixed request is followed by FIN. The other direction
// is one success byte (required even for empty files), raw bytes and a clean FIN.
// Stream segmentation is arbitrary: validate total length, not transport boundaries.
async function* boundedBytes(source: AsyncIterable<Uint8Array>, remaining: number, signal: AbortSignal, expectStatus = false) {
  const iterator = source[Symbol.asyncIterator]();
  let done = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      const next = await wait(iterator.next(), signal);
      if (next.done) {
        done = true;
        if (expectStatus || remaining !== 0) throw new Error('artifact_stream_truncated');
        return;
      }
      const bytes = next.value;
      if (!(bytes instanceof Uint8Array) || !bytes.length) throw new Error('invalid_artifact_stream_chunk');
      const start = expectStatus ? 1 : 0;
      if (expectStatus && bytes[0] !== OK) throw new Error('artifact_stream_denied');
      expectStatus = false;
      if (bytes.length - start > remaining) throw new Error('artifact_stream_overflow');
      remaining -= bytes.length - start;
      for (let position = start; position < bytes.length; position += ARTIFACT_STREAM_CHUNK_BYTES) {
        signal.throwIfAborted();
        yield bytes.subarray(position, position + ARTIFACT_STREAM_CHUNK_BYTES);
      }
    }
  } finally {
    // A source can still be blocked on I/O; never join that read on cancellation.
    if (!done) void iterator.return?.().catch(() => undefined);
  }
}

/** Pull a manifest entry. Only publish staged bytes after clean EOF and host integrity checks. */
export async function* readArtifactStream(
  network: Pick<DeviceNetworkService, 'openStream'>,
  peerId: string,
  options: ReadArtifactStreamOptions,
): AsyncGenerator<Uint8Array> {
  const { sessionId, artifactId, byteLength, offset = 0, fallback } = options;
  const request = parseRequest({ sessionId, artifactId, byteLength, offset });
  const controller = new AbortController();
  const { signal, cleanup } = linkAbortSignals(controller.signal, options.signal);
  try {
    signal.throwIfAborted();
    let stream: MemeLoopDuplexStream;
    try {
      stream = await wait(
        network.openStream(peerId, ARTIFACT_STREAM_PROTOCOL, { signal }).then(opened => {
          if (signal.aborted) void opened.abort(new Error('artifact_stream_cancelled'));
          return opened;
        }),
        signal,
      );
    } catch (error) {
      signal.throwIfAborted();
      if (!fallback || !(error instanceof Error) || error.name !== 'UnsupportedProtocolError') throw error;
      yield* boundedBytes(fallback(), byteLength - offset, signal);
      return;
    }
    const lifecycle = bindFramedStreamLifecycle(stream, signal, new Error('artifact_stream_cancelled'));
    let completed = false;
    try {
      await wait(stream.sink(encodeJsonFrames([request], REQUEST_BYTES)), signal);
      yield* boundedBytes(stream.source, byteLength - offset, signal, true);
      completed = true;
    } finally {
      lifecycle.dispose();
      if (!completed) await lifecycle.abort(new Error('artifact_stream_cancelled')).catch(() => undefined);
    }
  } catch (error) {
    controller.abort(error);
    throw error;
  } finally {
    cleanup();
  }
}

async function readRequest(stream: MemeLoopDuplexStream, signal: AbortSignal) {
  let request: Required<ArtifactStreamRequest> | undefined;
  for await (
    const frame of createJsonFrameReader(stream.source, {
      signal,
      maxPayloadBytes: REQUEST_BYTES,
      idleTimeoutMs: REQUEST_MS,
      totalTimeoutMs: REQUEST_MS,
    })
  ) {
    if (request) throw new Error('invalid_artifact_stream_request');
    request = parseRequest(frame);
  }
  if (!request) throw new Error('invalid_artifact_stream_request');
  return request;
}

async function* response(source: AsyncIterable<Uint8Array>, remaining: number, signal: AbortSignal) {
  signal.throwIfAborted();
  yield Uint8Array.of(OK);
  yield* boundedBytes(source, remaining, signal);
}

/** Register behind the transport's pairing and protocol checks. Revocation also
 * interrupts a pending provider lookup, before any late result can be used. */
export function createArtifactStreamHandler(provider: ArtifactStreamProvider) {
  const active = new Map<AbortController, { peerId: string; sessionId?: string }>();
  const handle = async ({ remotePeerId, stream }: { remotePeerId: string; stream: MemeLoopDuplexStream }) => {
    const controller = new AbortController();
    const { signal, cleanup } = linkAbortSignals(controller.signal, stream.signal);
    const failed = new Error('artifact_stream_failed');
    const lifecycle = bindFramedStreamLifecycle(stream, controller.signal, failed);
    active.set(controller, { peerId: remotePeerId });
    try {
      const { sessionId, artifactId, byteLength, offset } = await readRequest(stream, signal);
      signal.throwIfAborted();
      active.set(controller, { peerId: remotePeerId, sessionId });
      const access = { remotePeerId, sessionId, artifactId, offset, signal };
      const result = await wait(Promise.resolve(provider(access)), signal);
      if (!result || result.byteLength !== byteLength) throw failed;
      signal.throwIfAborted();
      await stream.sink(response(result.source, byteLength - offset, signal));
    } catch {
      // Reset on denial, source failure or truncation. Never send host diagnostics.
      if (!stream.signal?.aborted) controller.abort(failed);
    } finally {
      lifecycle.dispose();
      cleanup();
      active.delete(controller);
    }
  };
  return Object.assign(handle, {
    revoke(peerId: string, sessionId?: string) {
      for (const [controller, request] of active) {
        if (request.peerId === peerId && (sessionId === undefined || request.sessionId === undefined || request.sessionId === sessionId)) {
          controller.abort(new Error('artifact_stream_revoked'));
        }
      }
    },
  });
}
