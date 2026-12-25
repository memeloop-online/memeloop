import { CONVERSATION_EVENT_LIMITS } from '../conversation/events.js';
import type { AttachmentReference } from '../conversation/types.js';
import { decodeBase64, encodeBase64 } from '../encoding/base64.js';
import type { BlobStore, ConversationDirectoryStore } from '../storage/ports.js';
import {
  AGENT_DEVICE_RPC_LIMITS,
  AGENT_DEVICE_RPC_METHODS,
  type AgentDeviceRpcGetAttachmentChunkRequest,
  type AgentDeviceRpcGetAttachmentChunkResponse,
  assertAgentDeviceRpcRequest,
  assertAgentDeviceRpcResponseCorrelation,
  parseAgentDeviceRpcResponse,
} from './agentDeviceRpc.js';
import type { AgentDeviceRpcClient } from './agentDeviceRpcClient.js';
import { type ArtifactStreamProvider, readArtifactStream } from './artifactStream.js';
import type { DeviceNetworkService } from './types.js';

const method = AGENT_DEVICE_RPC_METHODS.getAttachmentChunk;
const chunkBytes = AGENT_DEVICE_RPC_LIMITS.attachmentChunkBytes;
type AttachmentIndex = Pick<BlobStore, 'conversationReferencesAttachment' | 'getAttachment'>;

export interface EnsureLocalAttachmentOptions {
  storage: AttachmentIndex & Pick<BlobStore, 'verifyAttachment' | 'stageAttachmentChunk' | 'commitStagedAttachment'>;
  /** Bound by the host to one trusted peer. No discovery or public content gateway. */
  client: Pick<AgentDeviceRpcClient, 'getAttachmentChunk'>;
  /** Directly paired peers may use a binary stream instead of per-range RPCs. */
  stream?: { network: Pick<DeviceNetworkService, 'openStream'>; peerId: string };
  conversationId: string;
  /** The local message's canonical reference, not a peer-supplied filename or MIME type. */
  reference: AttachmentReference;
  signal?: AbortSignal;
}

/** The paired transport authenticates the peer. The storage layer binds each hash to a live conversation. */
export function createConversationArtifactProvider(
  storage: AttachmentIndex & Pick<BlobStore, 'readAttachmentRange'> & Pick<ConversationDirectoryStore, 'getConversationMeta'>,
  authorize?: (peerId: string, conversationId: string, definitionId?: string) => Promise<boolean>,
): ArtifactStreamProvider {
  return async ({ remotePeerId, sessionId: conversationId, artifactId: contentHash, offset, signal }) => {
    if (!storage.readAttachmentRange) return;
    assertAgentDeviceRpcRequest(method, { conversationId, contentHash, offset });
    const meta = await storage.getConversationMeta(conversationId, { signal });
    if (!meta || meta.conversationId !== conversationId || (meta.lifecycle && meta.lifecycle.state !== 'active')) return;
    if (authorize && !await authorize(remotePeerId, conversationId, meta.definitionId)) return;
    await requireReference(storage, conversationId, contentHash, signal);
    const reference = await storage.getAttachment(contentHash, { signal });
    if (
      !reference || reference.contentHash !== contentHash || !Number.isSafeInteger(reference.size) ||
      reference.size > CONVERSATION_EVENT_LIMITS.attachmentBytes || offset > reference.size
    ) return;
    return {
      byteLength: reference.size,
      source: (async function*() {
        for (let position = offset; position < reference.size;) {
          signal.throwIfAborted();
          const bytes = await storage.readAttachmentRange!(contentHash, position, Math.min(chunkBytes, reference.size - position), { signal });
          if (!bytes?.length || bytes.length > chunkBytes || position + bytes.length > reference.size) throw new Error('attachment_range_reader_invalid');
          position += bytes.length;
          yield bytes;
        }
        await requireReference(storage, conversationId, contentHash, signal);
      })(),
    };
  };
}

async function requireReference(storage: AttachmentIndex, conversationId: string, contentHash: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const referenced = await storage.conversationReferencesAttachment(conversationId, contentHash, { signal });
  signal?.throwIfAborted();
  if (!referenced) throw new Error('rpc_resource_not_found');
}

/** Serve one range after the transport has authorized this peer for agent.read on the conversation. */
export async function readConversationAttachmentChunk(
  storage: AttachmentIndex & Required<Pick<BlobStore, 'readAttachmentRange'>>,
  request: AgentDeviceRpcGetAttachmentChunkRequest,
  { signal }: { signal?: AbortSignal } = {},
): Promise<AgentDeviceRpcGetAttachmentChunkResponse> {
  signal?.throwIfAborted();
  assertAgentDeviceRpcRequest(method, request);
  const { conversationId, contentHash, offset = 0 } = request;
  await requireReference(storage, conversationId, contentHash, signal);
  const reference = await storage.getAttachment(contentHash, { signal });
  signal?.throwIfAborted();
  if (!reference) return { found: false };
  if (
    reference.contentHash !== contentHash || !Number.isSafeInteger(reference.size) ||
    reference.size > CONVERSATION_EVENT_LIMITS.attachmentBytes || offset > reference.size
  ) throw new Error('invalid_rpc_params');
  const chunk = await storage.readAttachmentRange(contentHash, offset, chunkBytes, { signal });
  signal?.throwIfAborted();
  if (!chunk) throw new Error('rpc_resource_not_found');
  const end = offset + chunk.byteLength;
  if (chunk.byteLength > chunkBytes || end > reference.size || (!chunk.byteLength && end !== reference.size)) {
    throw new Error('attachment_range_reader_invalid');
  }
  const response = parseAgentDeviceRpcResponse(method, {
    found: true,
    reference: { contentHash, size: reference.size, filename: reference.filename, mimeType: reference.mimeType },
    encoding: 'base64',
    data: encodeBase64(chunk),
    offset,
    totalBytes: reference.size,
    ...(end < reference.size ? { nextOffset: end } : {}),
  });
  assertAgentDeviceRpcResponseCorrelation(method, request, response);
  return response;
}

/** Coalesce arbitrary transport boundaries before doing durable file writes. */
async function* stagedRanges(source: AsyncIterable<Uint8Array>, byteLength: number) {
  let buffer = new Uint8Array(Math.min(byteLength, chunkBytes));
  let used = 0;
  for await (const part of source) {
    for (let index = 0; index < part.length;) {
      const n = Math.min(part.length - index, buffer.length - used);
      if (!n) throw new Error('attachment_chunk_mismatch');
      buffer.set(part.subarray(index, index + n), used);
      used += n;
      index += n;
      if (used === buffer.length) {
        yield buffer;
        byteLength -= used;
        buffer = new Uint8Array(Math.min(byteLength, chunkBytes));
        used = 0;
      }
    }
  }
  if (used || byteLength) throw new Error('attachment_chunk_mismatch');
}

/**
 * Stream to the host's durable staging area, never to a whole-file byte array.
 * BlobStore.commitStagedAttachment must atomically verify SHA-256 before publishing;
 * verifyAttachment checks both existing cache hits and the completed object.
 */
export async function ensureLocalAttachment({ storage, client, stream, conversationId, reference, signal }: EnsureLocalAttachmentOptions): Promise<void> {
  signal?.throwIfAborted();
  const { contentHash, size } = reference;
  if (!/^sha256:[0-9a-f]{64}$/u.test(contentHash) || !Number.isSafeInteger(size) || size < 0 || size > CONVERSATION_EVENT_LIMITS.attachmentBytes) {
    throw new Error('invalid_attachment_reference');
  }
  await requireReference(storage, conversationId, contentHash, signal);
  if (!storage.verifyAttachment) throw new Error('attachment_verification_unavailable');
  const cached = await storage.getAttachment(contentHash, { signal });
  signal?.throwIfAborted();
  if (cached && cached.contentHash === contentHash && cached.size === size && await storage.verifyAttachment(contentHash, { signal })) {
    signal?.throwIfAborted();
    return;
  }
  if (!storage.stageAttachmentChunk || !storage.commitStagedAttachment) throw new Error('attachment_staging_unavailable');

  // Allow short reads, but not an unbounded sequence of single-byte RPCs.
  let remaining = 8 + 2 * Math.ceil(size / chunkBytes);
  async function* rpcRanges(offset: number) {
    do {
      signal?.throwIfAborted();
      if (remaining-- <= 0) throw new Error('attachment_chunk_limit');
      const chunk = await client.getAttachmentChunk({ conversationId, contentHash, offset }, { signal });
      signal?.throwIfAborted();
      if (!chunk.found) throw new Error('rpc_resource_not_found');
      if (
        chunk.reference.contentHash !== contentHash || chunk.reference.size !== size || chunk.totalBytes !== size ||
        chunk.offset !== offset || chunk.encoding !== 'base64'
      ) throw new Error('attachment_chunk_mismatch');
      const bytes = decodeBase64(chunk.data, { maxBytes: chunkBytes });
      const end = offset + bytes.byteLength;
      if (end > size || (bytes.byteLength === 0 && size !== 0) || chunk.nextOffset !== (end < size ? end : undefined)) {
        throw new Error('attachment_chunk_cursor_mismatch');
      }
      if (bytes.length) yield bytes;
      offset = end;
    } while (offset < size);
  }
  let offset = 0;
  do {
    const start = offset;
    const ranges = stream
      ? stagedRanges(
        readArtifactStream(stream.network, stream.peerId, {
          sessionId: conversationId,
          artifactId: contentHash,
          byteLength: size,
          offset,
          signal,
          fallback: () => rpcRanges(start),
        }),
        size - start,
      )
      : rpcRanges(start);
    for await (const bytes of ranges) {
      signal?.throwIfAborted();
      const end = offset + bytes.length;
      const next = await storage.stageAttachmentChunk(reference, offset, bytes, { signal });
      signal?.throwIfAborted();
      if (!Number.isSafeInteger(next) || next < end || next > size) throw new Error('attachment_staging_cursor_mismatch');
      offset = next;
      // Resume from the durable cursor instead of retransmitting an already staged prefix.
      if (next > end) break;
    }
    if (!size) await storage.stageAttachmentChunk(reference, 0, new Uint8Array(), { signal });
  } while (offset < size);
  await requireReference(storage, conversationId, contentHash, signal);
  await storage.commitStagedAttachment(contentHash, { signal });
  signal?.throwIfAborted();
  const verified = await storage.verifyAttachment(contentHash, { signal });
  signal?.throwIfAborted();
  if (!verified) throw new Error('attachment_hash_mismatch');
}
