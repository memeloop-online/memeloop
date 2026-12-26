import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import type { AttachmentReference } from '../../conversation/types.js';
import { encodeBase64 } from '../../encoding/base64.js';
import { AGENT_DEVICE_RPC_METHODS, type AgentDeviceRpcGetAttachmentChunkResponse, assertAgentDeviceRpcRequest } from '../agentDeviceRpc.js';
import { createAgentDeviceRpcClient, createConversationArtifactProvider, ensureLocalAttachment, readConversationAttachmentChunk } from '../agentDeviceRpcClient.js';
import type { MemeLoopDuplexStream } from '../types.js';

const limit = 512 * 1024;
const hash = (data: Uint8Array) => `sha256:${createHash('sha256').update(data).digest('hex')}`;

function fixture(data = new Uint8Array([1, 2, 3])) {
  const conversationId = 'main';
  const reference = { contentHash: hash(data), filename: 'shared.pdf', mimeType: 'application/pdf', size: data.length };
  const source = {
    conversationReferencesAttachment: vi.fn(async (id: string, digest: string) => id === conversationId && digest === reference.contentHash),
    getAttachment: vi.fn(async (): Promise<AttachmentReference | null> => ({ ...reference, filename: 'original.pdf' })),
    readAttachmentRange: vi.fn(async (_hash: string, offset: number, length: number) => data.slice(offset, offset + length)),
  };
  const sendRpc = vi.fn(async (peer: string, method: string, params: unknown, options?: { signal?: AbortSignal }) => {
    expect(peer).toBe('paired-origin');
    expect(method).toBe(AGENT_DEVICE_RPC_METHODS.getAttachmentChunk);
    assertAgentDeviceRpcRequest(AGENT_DEVICE_RPC_METHODS.getAttachmentChunk, params);
    return readConversationAttachmentChunk(source, params, options);
  });
  const client = createAgentDeviceRpcClient({ peerId: 'paired-origin', sendRpc });
  let staged = new Uint8Array(0);
  let published: Uint8Array | undefined;
  const storage = {
    conversationReferencesAttachment: vi.fn(async (id: string, digest: string) => id === conversationId && digest === reference.contentHash),
    getAttachment: vi.fn(async () => published ? reference : null),
    stageAttachmentChunk: vi.fn(async (ref: AttachmentReference, offset: number, bytes: Uint8Array) => {
      expect(ref).toEqual(reference);
      expect(bytes.length).toBeLessThanOrEqual(limit);
      if (offset === 0 && staged.length >= bytes.length && bytes.every((value, i) => value === staged[i])) return staged.length;
      expect(offset).toBe(staged.length);
      staged = new Uint8Array(Buffer.concat([staged, bytes]));
      return staged.length;
    }),
    commitStagedAttachment: vi.fn(async (digest: string) => {
      if (hash(staged) !== digest) throw new Error('attachment_hash_mismatch');
      published = staged;
    }),
    verifyAttachment: vi.fn(async (digest: string) => !!published && hash(published) === digest),
  };
  return { source, storage, sendRpc, request: { conversationId, reference, storage, client }, cached: () => published };
}

describe('paired attachment cache', () => {
  it.each([0, limit + 15])('downloads %i bytes over one binary stream and publishes only after EOF', async size => {
    const data = new Uint8Array(size).fill(57);
    const { request, cached, sendRpc, source, storage } = fixture(data);
    const { conversationId, reference } = request;
    const meta = {
      conversationId, definitionId: 'general', isUserInitiated: true, originNodeId: 'origin', originClock: 1,
      title: '', lastMessagePreview: '', lastMessageTimestamp: 1, messageCount: 1,
    };
    const allow = vi.fn(async () => true);
    const provider = createConversationArtifactProvider({ ...source, getConversationMeta: async () => meta }, allow);
    const access = { remotePeerId: 'paired-viewer', sessionId: conversationId, artifactId: reference.contentHash, offset: 0, signal: new AbortController().signal };
    const network = {
      openStream: vi.fn(async (): Promise<MemeLoopDuplexStream> => ({
        source: (async function*() {
          const result = await provider(access);
          expect(result?.byteLength).toEqual(size);
          yield Uint8Array.of(1);
          yield* result!.source;
          expect(cached()).toBeUndefined();
        })(),
        sink: async input => {
          for await (const frame of input) {
            expect(JSON.parse(new TextDecoder().decode(frame.subarray(4)))).toMatchObject({ sessionId: conversationId, artifactId: reference.contentHash });
          }
        },
        close: vi.fn(),
        abort: vi.fn(),
      })),
    };
    await ensureLocalAttachment({ ...request, stream: { network, peerId: 'origin' } });
    expect(allow).toHaveBeenCalledWith('paired-viewer', 'main', 'general');
    expect(network.openStream).toHaveBeenCalledOnce();
    expect(sendRpc).not.toHaveBeenCalled();
    expect(storage.stageAttachmentChunk).toHaveBeenCalledTimes(size ? 2 : 1);
    expect(hash(cached()!)).toEqual(reference.contentHash);
    expect(await provider({ ...access, sessionId: 'elsewhere' })).toBeUndefined();
    allow.mockResolvedValueOnce(false);
    expect(await provider(access)).toBeUndefined();
  });

  it('uses RPC only when protocol negotiation fails, never when the paired peer denies access', async () => {
    const { request, sendRpc, cached } = fixture();
    const openStream = vi.fn().mockRejectedValueOnce(new Error('denied')).mockRejectedValueOnce(Object.assign(new Error('old peer'), { name: 'UnsupportedProtocolError' }));
    const stream = { network: { openStream }, peerId: 'paired-origin' };
    await expect(ensureLocalAttachment({ ...request, stream })).rejects.toThrow('denied');
    expect(sendRpc).not.toHaveBeenCalled();
    await ensureLocalAttachment({ ...request, stream });
    expect(sendRpc).toHaveBeenCalledOnce();
    expect(hash(cached()!)).toEqual(request.reference.contentHash);
  });

  it('caches verified bytes in bounded ranges, retaining the event filename and checking ownership even on cache hits', async () => {
    const data = new Uint8Array(limit + 3).fill(77);
    const { request, storage, source, cached } = fixture(data);
    await ensureLocalAttachment(request);
    expect(source.readAttachmentRange.mock.calls.map(([, offset, maximum]) => [offset, maximum])).toEqual([[0, limit], [limit, limit]]);
    expect(hash(cached()!)).toBe(request.reference.contentHash);
    await ensureLocalAttachment(request);
    expect(storage.commitStagedAttachment).toHaveBeenCalledTimes(1);
    expect(storage.verifyAttachment).toHaveBeenCalledTimes(2);
    await expect(ensureLocalAttachment({ ...request, conversationId: 'other' })).rejects.toThrow('rpc_resource_not_found');
    expect(source.readAttachmentRange).toHaveBeenCalledTimes(2);
  });

  it('checks peer-side ownership before looking up bytes and handles missing source objects', async () => {
    const { request, source, storage } = fixture();
    source.conversationReferencesAttachment.mockResolvedValueOnce(false);
    await expect(ensureLocalAttachment(request)).rejects.toThrow('rpc_resource_not_found');
    expect(source.getAttachment).not.toHaveBeenCalled();
    source.getAttachment.mockResolvedValueOnce(null);
    await expect(ensureLocalAttachment(request)).rejects.toThrow('rpc_resource_not_found');
    expect(source.readAttachmentRange).not.toHaveBeenCalled();
    expect(storage.stageAttachmentChunk).not.toHaveBeenCalled();
  });

  it('never publishes corrupted data or reports a failed post-commit verification as a cache hit', async () => {
    const { request, source, cached } = fixture();
    source.readAttachmentRange.mockResolvedValueOnce(new Uint8Array([3, 2, 1]));
    await expect(ensureLocalAttachment(request)).rejects.toThrow('attachment_hash_mismatch');
    expect(cached()).toBeUndefined();
    const second = fixture();
    second.storage.verifyAttachment.mockResolvedValue(false);
    await expect(ensureLocalAttachment(second.request)).rejects.toThrow('attachment_hash_mismatch');
  });

  it('resumes from the durable cursor after cancellation and rechecks ownership before publication', async () => {
    const { request, storage, source, cached } = fixture(new Uint8Array(2 * limit + 1));
    const stop = new AbortController();
    const stage = storage.stageAttachmentChunk.getMockImplementation()!;
    storage.stageAttachmentChunk.mockImplementation(async (...args) => {
      const end = await stage(...args);
      if (end === 2 * limit) stop.abort(new Error('cancelled'));
      return end;
    });
    await expect(ensureLocalAttachment({ ...request, signal: stop.signal })).rejects.toThrow('cancelled');
    expect(storage.commitStagedAttachment).not.toHaveBeenCalled();
    await expect(ensureLocalAttachment({ ...request, signal: stop.signal })).rejects.toThrow('cancelled');
    await ensureLocalAttachment(request);
    expect(source.readAttachmentRange.mock.calls.map(([, offset]) => offset)).toEqual([0, limit, 0, 2 * limit]);
    expect(cached()?.length).toBe(2 * limit + 1);
    const revoked = fixture();
    revoked.storage.conversationReferencesAttachment.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(ensureLocalAttachment(revoked.request)).rejects.toThrow('rpc_resource_not_found');
    expect(revoked.storage.commitStagedAttachment).not.toHaveBeenCalled();
  });

  it('supports the 2 GiB−1 boundary without allocating the file or raising the legacy whole-buffer limit', async () => {
    const { request, source, sendRpc } = fixture();
    const size = 2 ** 31 - 1;
    const reference = { ...request.reference, size };
    const { contentHash } = reference;
    const { conversationId } = request;
    source.getAttachment.mockResolvedValue(reference);
    source.readAttachmentRange.mockResolvedValue(new Uint8Array([42]));
    await expect(request.client.getAttachmentChunk({ conversationId, contentHash, offset: size - 1 }))
      .resolves.toMatchObject({ found: true, totalBytes: size, offset: size - 1, data: 'Kg==' });
    await expect(request.client.readAttachment({ conversationId, contentHash }, { maxBytes: size })).rejects.toThrow('options.maxBytes');
    await expect(ensureLocalAttachment({ ...request, reference: { ...reference, size: size + 1 } })).rejects.toThrow('invalid_attachment_reference');
    expect(sendRpc).toHaveBeenCalledTimes(1);
    // Model a retry whose durable prefix covers all but the last byte.
    const storage = {
      ...request.storage,
      stageAttachmentChunk: vi.fn<typeof request.storage.stageAttachmentChunk>().mockResolvedValueOnce(size - 1).mockResolvedValueOnce(size),
      commitStagedAttachment: vi.fn().mockResolvedValue(undefined),
      verifyAttachment: vi.fn().mockResolvedValue(true),
    };
    await ensureLocalAttachment({ ...request, storage, reference });
    expect(storage.stageAttachmentChunk.mock.calls.map(([, offset]) => offset)).toEqual([0, size - 1]);
    expect(storage.commitStagedAttachment).toHaveBeenCalledWith(contentHash, { signal: undefined });
  });

  it('bounds chunk count, rejects wrong identity, offsets, totals, oversized data and untrusted staging cursors', async () => {
    const { request, storage } = fixture();
    const valid = { found: true, reference: request.reference, encoding: 'base64', data: 'AQID', offset: 0, totalBytes: 3 } as const;
    for (
      const chunk of [
        { ...valid, reference: { ...request.reference, contentHash: hash(new Uint8Array()) } },
        { ...valid, offset: 1 },
        { ...valid, totalBytes: 4 },
        { ...valid, nextOffset: 3 },
        { ...valid, data: '', nextOffset: 0 },
        { ...valid, data: encodeBase64(new Uint8Array(limit + 1)) },
      ]
    ) {
      await expect(ensureLocalAttachment({ ...request, client: { getAttachmentChunk: async () => chunk } })).rejects.toThrow();
    }
    expect(storage.stageAttachmentChunk).not.toHaveBeenCalled();
    storage.stageAttachmentChunk.mockResolvedValueOnce(4);
    await expect(ensureLocalAttachment(request)).rejects.toThrow('attachment_staging_cursor_mismatch');
    expect(storage.commitStagedAttachment).not.toHaveBeenCalled();
    const tiny = fixture(new Uint8Array(100));
    const getAttachmentChunk = async ({ offset = 0 }): Promise<AgentDeviceRpcGetAttachmentChunkResponse> => ({
      ...valid,
      reference: tiny.request.reference,
      totalBytes: 100,
      data: 'AA==',
      offset,
      nextOffset: offset + 1,
    });
    await expect(ensureLocalAttachment({ ...tiny.request, client: { getAttachmentChunk } })).rejects.toThrow('attachment_chunk_limit');
  });
});
