import { createAttachmentImageToolHost } from 'memeloop';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createLocalImagePathResolver } from '../localImagePaths.js';
import { SQLiteAgentStorage } from '../sqliteStorage.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC0lEQVR42mP8/x8AAwMCAO+aXFkAAAAASUVORK5CYII=', 'base64');

it('materializes verified authorized images by hash, repairs its cache, and survives a storage restart without syncing paths', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'image-path-'));
  const filename = path.join(directory, 'chat.sqlite');
  let storage = new SQLiteAgentStorage({ filename });
  const localImageDirectory = path.join(directory, 'image-attachments');
  const resolver = () => createLocalImagePathResolver({ directory: localImageDirectory, storage: () => storage });
  try {
    await storage.appendLocalEvent({
      kind: 'metadataPatch',
      eventId: 'create',
      conversationId: 'images',
      originNodeId: 'node',
      timestamp: 1,
      patch: { title: 'Images', definitionId: 'test' },
    });
    const host = createAttachmentImageToolHost({
      storage: () => storage,
      localNodeId: 'node',
      generateImage: async () => [{ data: png.toString('base64') }],
      resolveLocalImagePath: resolver(),
    });
    const [image] = await host.generateImage({ conversationId: 'images', prompt: 'Draw' });
    const input = { conversationId: 'images', contentHash: image.contentHash };
    expect(await host.resolveLocalImagePath(input)).toBeNull();
    await storage.appendLocalEvent({
      kind: 'message',
      eventId: 'image-result',
      conversationId: 'images',
      originNodeId: 'node',
      timestamp: 2,
      message: {
        messageId: 'image-result',
        turnId: 'turn',
        role: 'tool',
        content: 'Generated image',
        parts: [
          { type: 'tool-result', toolCallId: 'generate', toolName: 'image-generate', result: 'Generated image' },
          { type: 'attachment', attachment: image },
        ],
      },
    });
    const localPath = await host.resolveLocalImagePath(input);
    expect(localPath).toBe(path.join(localImageDirectory, image.contentHash.slice(7) + '.png'));
    expect(await readFile(localPath!)).toEqual(png);
    expect(await host.resolveLocalImagePath({ ...input, conversationId: 'other' })).toBeNull();
    expect(await host.resolveLocalImagePath({ ...input, contentHash: '../../outside' })).toBeNull();
    const range = vi.spyOn(storage, 'readAttachmentRange');
    expect(await host.resolveLocalImagePath(input)).toBe(localPath);
    expect(range).not.toHaveBeenCalled();
    await writeFile(localPath!, new Uint8Array(1));
    expect(await host.resolveLocalImagePath(input)).toBe(localPath);
    expect(await readFile(localPath!)).toEqual(png);
    expect(range).toHaveBeenCalled();
    const events = await storage.getConversationEventPage('images', { limit: 50 });
    expect(JSON.stringify(events)).not.toContain(localImageDirectory);
    expect(JSON.stringify(events)).not.toContain('localPath');
    range.mockRestore();
    storage.close();
    storage = new SQLiteAgentStorage({ filename });
    expect(await resolver()(input)).toBe(localPath);
    expect(await readFile(localPath!)).toEqual(png);
    await rm(localPath!);
    expect(await resolver()(input)).toBe(localPath);
    expect(await readFile(localPath!)).toEqual(png);
    await rm(localPath!);
    await expect(storage.saveAttachment(image, new Uint8Array(png.length))).rejects.toThrow('attachment_hash_mismatch');
    // Corrupt the physical object, not a now-verified save, to exercise the reader's independent check.
    await writeFile(path.join(`${filename}.attachments`, image.contentHash.slice(7)), new Uint8Array(png.length));
    await expect(resolver()(input)).rejects.toThrow('content hash mismatch');
    await expect(readFile(localPath!)).rejects.toMatchObject({ code: 'ENOENT' });
    const cancelled = AbortSignal.abort(new Error('cancelled'));
    await expect(resolver()(input, { signal: cancelled })).rejects.toThrow('cancelled');
  } finally {
    storage.close();
    await rm(directory, { recursive: true, force: true });
  }
});
