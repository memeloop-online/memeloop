import { createAttachmentImageToolHost, type FullAgentStorage } from 'memeloop';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createNodeRuntime } from '../nodeRuntime.js';

it('binds image tools to runtime storage and projects durable avatar metadata', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'node-image-host-'));
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXFkAAAAASUVORK5CYII=';
  let boundStorage: FullAgentStorage | undefined;
  const result = await createNodeRuntime({
    dataDir,
    localNodeId: 'desktop',
    includeVscodeCli: false,
    llmProvider: { name: 'unused', chat: vi.fn() },
    modelGateway: { routeLoops: false },
    config: { agents: [] },
    imageTools: storage => {
      boundStorage = storage;
      return createAttachmentImageToolHost({ storage: () => storage, localNodeId: 'desktop', generateImage: async () => [{ data: image }] });
    },
  });
  try {
    expect(boundStorage).toBe(result.storage);
    const host = result.context.imageTools!;
    await result.storage.appendLocalEvent({
      kind: 'metadataPatch',
      eventId: 'create',
      conversationId: 'images',
      originNodeId: 'desktop',
      timestamp: 1,
      patch: { definitionId: 'test', title: 'Images' },
    });
    const generated = await host.generateImage({ conversationId: 'images', prompt: 'avatar' });
    expect(await result.storage.readAttachmentData!(generated[0].contentHash)).toEqual(new Uint8Array(Buffer.from(image, 'base64')));
    await result.storage.appendLocalEvent({
      kind: 'message',
      eventId: 'image-message',
      conversationId: 'images',
      originNodeId: 'desktop',
      timestamp: 2,
      message: { messageId: 'image-message', turnId: 'image-message', role: 'user', content: '', parts: [{ type: 'attachment', attachment: generated[0] }] },
    });
    await host.updateAvatar({ conversationId: 'images', contentHash: generated[0].contentHash });
    expect((await result.storage.getConversationMeta('images'))?.avatar).toEqual({ ...generated[0], filename: 'avatar.png' });
    expect(await result.storage.conversationReferencesAttachment('images', generated[0].contentHash)).toBe(true);
    await result.storage.appendLocalEvent({ kind: 'metadataPatch', eventId: 'clear', conversationId: 'images', originNodeId: 'desktop', timestamp: 3, patch: { avatar: null } });
    expect((await result.storage.getConversationMeta('images'))?.avatar).toBeNull();
  } finally {
    await result.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
