import type { DeviceNetworkService, MemeLoopDuplexStream } from 'memeloop/device-network/portable';
import { linkedTimeoutController, raceWithAbortSignal } from './streamIO.js';

export const WIKI_GIT_PROTOCOL = '/memeloop/wiki-git/1.0.0' as const;
const MAX_NEGOTIATION = 1024 * 1024;
const MAX_RESPONSE = 256 * 1024 * 1024;
const TRANSFER_MS = 120_000;

export type WikiGitRequest =
  | { workspaceId: string; operation: 'advertise-upload-pack'; body?: never }
  | { workspaceId: string; operation: 'upload-pack'; body: Uint8Array }
  | { workspaceId: string; operation: 'fetch-bundle'; have: string };

export interface WikiGitAccess {
  remotePeerId: string;
  workspaceId: string;
  operation: WikiGitRequest['operation'];
  signal: AbortSignal;
}

export interface WikiGitHost {
  /** Check the authenticated peer's current grant for this specific repository. */
  authorize(access: WikiGitAccess): boolean | Promise<boolean>;
  /** Resolve the ID locally. Yield the Smart HTTP entity (including the advertisement
   * preamble), stop on abort and throw on Git failure. Never accept a remote path. */
  read(request: WikiGitAccess & { body: Uint8Array }): AsyncIterable<Uint8Array>;
  /** Only the checked-out Wiki branch, relative to the paired reader's existing commit. */
  bundle?(request: WikiGitAccess & { have: string }): Promise<'unchanged' | 'diverged' | AsyncIterable<Uint8Array>>;
}

function invalid(): Error {
  return new Error('invalid_wiki_git_request');
}

function validate(request: WikiGitRequest): void {
  if (typeof request.workspaceId !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,127}$/u.test(request.workspaceId)) throw invalid();
  if (request.operation === 'advertise-upload-pack' && request.body === undefined) return;
  if (request.operation === 'upload-pack' && request.body instanceof Uint8Array && request.body.length > 0 && request.body.length <= MAX_NEGOTIATION) return;
  if (request.operation === 'fetch-bundle' && typeof request.have === 'string' && /^[0-9a-f]{40}$/u.test(request.have)) return;
  throw invalid();
}

// One request per stream: operation byte, ASCII ID length byte, ID, optional raw
// negotiation bytes, FIN. Bundle requests carry a SHA-1 and return a status byte
// (0 current, 1 bundle, 2 diverged) followed by the raw Git bundle on success.
async function* encodeRequest(request: WikiGitRequest) {
  const id = new TextEncoder().encode(request.workspaceId);
  const codes = { 'advertise-upload-pack': 1, 'upload-pack': 2, 'fetch-bundle': 3 };
  yield Uint8Array.of(codes[request.operation], id.length, ...id);
  if (request.operation === 'fetch-bundle') yield new TextEncoder().encode(request.have);
  else if (request.body) yield request.body;
}

async function readRequest(source: AsyncIterable<Uint8Array>): Promise<WikiGitRequest> {
  // Bound the small client negotiation independently of the streamed PACK response.
  const limit = MAX_NEGOTIATION + 130;
  let bytes = new Uint8Array(4096);
  let size = 0;
  for await (const chunk of source) {
    if (size + chunk.length > limit) throw invalid();
    if (size + chunk.length > bytes.length) {
      const expanded = new Uint8Array(Math.min(limit, Math.max(bytes.length * 2, size + chunk.length)));
      expanded.set(bytes);
      bytes = expanded;
    }
    bytes.set(chunk, size);
    size += chunk.length;
  }
  const end = 2 + bytes[1];
  if (size < end || bytes[1] > 128) throw invalid();
  const workspaceId = String.fromCharCode(...bytes.subarray(2, end));
  let request: WikiGitRequest;
  if (bytes[0] === 1 && size === end) request = { workspaceId, operation: 'advertise-upload-pack' };
  else if (bytes[0] === 2) request = { workspaceId, operation: 'upload-pack', body: bytes.subarray(end, size) };
  else if (bytes[0] === 3 && size === end + 40) request = { workspaceId, operation: 'fetch-bundle', have: String.fromCharCode(...bytes.subarray(end, size)) };
  else throw invalid();
  validate(request);
  return request;
}

async function* boundedResponse(source: AsyncIterable<Uint8Array>, signal: AbortSignal) {
  let size = 0;
  for await (const chunk of source) {
    signal.throwIfAborted();
    size += chunk.byteLength;
    if (size > MAX_RESPONSE) throw new Error('wiki_git_response_too_large');
    if (chunk.byteLength) yield chunk;
  }
  signal.throwIfAborted();
  if (!size) throw new Error('empty_wiki_git_response');
}

/** Pull one read-only Git response without materializing its PACK in memory. */
export async function* readWikiGit(
  network: Pick<DeviceNetworkService, 'openStream'>,
  peerId: string,
  request: WikiGitRequest,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  validate(request);
  const call = linkedTimeoutController(signal ?? new AbortController().signal, TRANSFER_MS, 'wiki_git_timeout');
  try {
    const stream = await network.openStream(peerId, WIKI_GIT_PROTOCOL, { signal: call.signal });
    let completed = false;
    try {
      await stream.sink(encodeRequest(request));
      yield* boundedResponse(stream.source, call.signal);
      completed = true;
    } finally {
      if (!completed) await stream.abort(new Error('wiki_git_cancelled'));
    }
  } finally {
    call.dispose();
  }
}

/** A consumer can append directly to a temporary file. A reset never returns 'downloaded'. */
export async function fetchWikiGitBundle(
  network: Pick<DeviceNetworkService, 'openStream'>,
  peerId: string,
  request: { workspaceId: string; have: string },
  append: (chunk: Uint8Array) => Promise<void>,
  signal?: AbortSignal,
): Promise<'unchanged' | 'diverged' | 'downloaded'> {
  let status: number | undefined;
  let written = false;
  for await (const bytes of readWikiGit(network, peerId, { ...request, operation: 'fetch-bundle' }, signal)) {
    const data = status === undefined ? bytes.subarray(1) : bytes;
    status ??= bytes[0];
    if (data.length) {
      if (status !== 1) throw invalid();
      await append(data);
      written = true;
    }
  }
  if (status === 0) return 'unchanged';
  if (status === 2) return 'diverged';
  if (status === 1 && written) return 'downloaded';
  throw invalid();
}

async function* bundleResponse(host: WikiGitHost, access: WikiGitAccess, have: string) {
  if (!host.bundle) throw invalid();
  const response = await host.bundle({ ...access, have });
  access.signal.throwIfAborted();
  if (typeof response === 'string') {
    yield Uint8Array.of(response === 'unchanged' ? 0 : 2);
    return;
  }
  yield Uint8Array.of(1);
  yield* response;
}

/** Internal handler; only the paired-stream dispatcher supplies remotePeerId. */
export function createWikiGitHandler(host: WikiGitHost) {
  const active = new Map<MemeLoopDuplexStream, { peerId: string; workspaceId?: string }>();
  const handle = async ({ remotePeerId, stream }: { remotePeerId: string; stream: MemeLoopDuplexStream }) => {
    const call = linkedTimeoutController(stream.signal ?? new AbortController().signal, TRANSFER_MS, 'wiki_git_timeout');
    active.set(stream, { peerId: remotePeerId });
    try {
      const header = linkedTimeoutController(call.signal, 10_000, 'wiki_git_request_timeout');
      const request = await raceWithAbortSignal(readRequest(stream.source), header.signal).finally(() => {
        header.dispose();
      });
      call.signal.throwIfAborted();
      const { workspaceId, operation } = request;
      active.set(stream, { peerId: remotePeerId, workspaceId });
      const access = { remotePeerId, workspaceId, operation, signal: call.signal };
      const allowed: unknown = await raceWithAbortSignal(Promise.resolve(host.authorize(access)), call.signal);
      if (allowed !== true) throw new Error('wiki_git_denied');
      call.signal.throwIfAborted();
      const source = request.operation === 'fetch-bundle'
        ? bundleResponse(host, access, request.have)
        : host.read({ ...access, body: request.body ?? new Uint8Array() });
      await raceWithAbortSignal(stream.sink(boundedResponse(source, call.signal)), call.signal);
    } catch {
      // Reset instead of turning an error or partial PACK into a successful EOF.
      if (!stream.signal?.aborted) await stream.abort(new Error('wiki_git_failed'));
    } finally {
      active.delete(stream);
      call.dispose();
    }
  };
  return Object.assign(handle, {
    revoke(peerId: string, workspaceId?: string) {
      for (const [stream, request] of active) {
        if (request.peerId === peerId && (!workspaceId || !request.workspaceId || workspaceId === request.workspaceId)) {
          void stream.abort(new Error('wiki_git_revoked'));
        }
      }
    },
  });
}
