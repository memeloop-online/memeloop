import { expect, it, vi } from 'vitest';
import { createInboxFixture } from '../../__tests__/conversationInboxFixture.js';
import type { AttachmentReference } from '../../conversation/types.js';
import { createAttachmentImageToolHost } from '../../tools/attachmentImageToolHost.js';
import { createAgentDeviceRpcClient } from '../agentDeviceRpcClient.js';
import { type AgentRuntimeRpcStorage, createAgentRuntimeDeviceRpcHandler } from '../agentRuntimeRpcHandler.js';
import type { DeviceConnectionGrant } from '../types.js';

const image = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
const data = btoa(String.fromCharCode(...image));
const grant: DeviceConnectionGrant = {
  issuer: 'memeloop-cloud',
  accountId: 'owner',
  subjectPeerId: 'phone',
  allowedPeerIds: ['host'],
  protocols: ['/memeloop/rpc/2.0.0'],
  rpcMethodScope: { mode: 'all' },
  conversationScope: { mode: 'ids', ids: ['source'] },
  definitionScope: { mode: 'all' },
  issuedAt: 1,
  expiresAt: 600001,
  signature: 'already-verified',
};

async function fixture() {
  const f = createInboxFixture();
  let avatar: AttachmentReference | undefined;
  const attachments = new Map<string, { reference: AttachmentReference; bytes: Uint8Array }>();
  const getMeta = f.storage.getConversationMeta.bind(f.storage);
  f.storage.getConversationMeta = async id => {
    const meta = await getMeta(id);
    return meta ? { ...meta, ...(id === 'source' ? { avatar } : {}) } : null;
  };
  f.storage.saveAttachment = vi.fn(async (reference, bytes) => {
    attachments.set(reference.contentHash, { reference, bytes });
  });
  f.storage.getAttachment = async hash => attachments.get(hash)?.reference ?? null;
  f.storage.readAttachmentRange = async (hash, offset, length) => attachments.get(hash)?.bytes.slice(offset, offset + length) ?? null;
  f.storage.conversationReferencesAttachment = async (id, hash) => id === 'source' && avatar?.contentHash === hash;
  const append = f.storage.appendLocalEvent.bind(f.storage);
  f.storage.appendLocalEvent = vi.fn(async event => {
    const result = await append(event);
    if (event.kind === 'metadataPatch' && event.patch.avatar) avatar = event.patch.avatar;
    return result;
  });
  const imageTools = createAttachmentImageToolHost({ storage: () => f.storage, localNodeId: 'host' });
  const handler = createAgentRuntimeDeviceRpcHandler({
    storage: f.storage as AgentRuntimeRpcStorage,
    runtime: { createAgent: vi.fn(), continueConversation: vi.fn(), sendMessage: vi.fn(), getRunStatus: vi.fn(), cancelRun: vi.fn() },
    scheduledTaskHandler: vi.fn(),
    imageTools,
  });
  const sendRpc = vi.fn(async (_peer, method, parameters, options) => handler({ remotePeerId: 'phone', method, parameters, ...options }));
  const client = createAgentDeviceRpcClient({ peerId: 'host', sendRpc, presentedGrant: grant });
  return { ...f, client, sendRpc, attachments };
}

it('uploads over the authenticated host RPC, shares avatar metadata persistence, and reads the image back for display', async () => {
  const f = await fixture();
  const result = await f.client.setConversationAvatar({ conversationId: 'source', data, encoding: 'base64' });
  expect(result.avatar).toMatchObject({ mimeType: 'image/png', size: image.length });
  expect(f.storage.appendLocalEvent).toHaveBeenCalledWith(expect.objectContaining({ kind: 'metadataPatch', conversationId: 'source', patch: { avatar: result.avatar } }));
  expect((await f.client.getConversationMeta({ conversationId: 'source' })).meta?.avatar).toEqual(result.avatar);
  expect(await f.client.readAttachment({ conversationId: 'source', contentHash: result.avatar.contentHash }, { maxBytes: 2 * 1024 * 1024 })).toEqual(image);
  expect(f.sendRpc.mock.calls.every(call => call[0] === 'host' && call[3].presentedGrant === grant)).toBe(true);
  f.database.close();
});

it('rejects another conversation, malformed images, oversize uploads and cancellation before persistence', async () => {
  const f = await fixture();
  await expect(f.client.setConversationAvatar({ conversationId: 'target', data, encoding: 'base64' })).rejects.toThrow('permission_denied');
  await expect(f.client.setConversationAvatar({ conversationId: 'source', data: btoa('not an image at all'), encoding: 'base64' })).rejects.toThrow();
  await expect(f.client.setConversationAvatar({ conversationId: 'source', data: 'A'.repeat(4 * Math.ceil(2 * 1024 * 1024 / 3) + 4), encoding: 'base64' })).rejects.toThrow();
  const cancel = new AbortController();
  cancel.abort();
  await expect(f.client.setConversationAvatar({ conversationId: 'source', data, encoding: 'base64' }, { signal: cancel.signal })).rejects.toThrow();
  expect(f.attachments.size).toBe(0);
  f.database.close();
});
