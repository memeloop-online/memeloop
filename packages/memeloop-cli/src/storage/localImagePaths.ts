import { type AttachmentImageToolHostOptions, type ImageToolHost, readAuthorizedImageAttachment } from 'memeloop';
import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const extensions: Readonly<Record<string, string>> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

export interface LocalImagePathResolverOptions {
  /** Explicit host-owned directory. No filesystem capability is installed by default. */
  directory: string;
  storage: AttachmentImageToolHostOptions['storage'];
}

async function hasMaterializedFile(filename: string, size: number): Promise<boolean> {
  try {
    const file = await stat(filename);
    return file.isFile() && file.size === size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Materialize authorized images for this device's model view; paths never enter canonical storage. */
export function createLocalImagePathResolver(options: LocalImagePathResolverOptions): NonNullable<ImageToolHost['resolveLocalImagePath']> {
  if (!options.directory.trim()) throw new Error('local_image_directory_required');
  const directory = path.resolve(options.directory);
  return async (input, callOptions) => {
    const signal = callOptions?.signal;
    signal?.throwIfAborted();
    const { conversationId, contentHash } = input;
    const storage = options.storage();
    if (!/^sha256:[0-9a-f]{64}$/u.test(contentHash) || !await storage.conversationReferencesAttachment(conversationId, contentHash, { signal })) return null;
    const reference = await storage.getAttachment(contentHash, { signal });
    if (!reference || !Number.isSafeInteger(reference.size) || reference.size <= 0) return null;
    const extension = extensions[reference.mimeType];
    if (!extension) return null;
    const filename = path.join(directory, contentHash.slice(7) + '.' + extension);
    // This directory is host-owned. Repeated history projections only stat its content-addressed files.
    if (await hasMaterializedFile(filename, reference.size)) {
      signal?.throwIfAborted();
      return filename;
    }
    const image = await readAuthorizedImageAttachment(storage, input, callOptions);
    if (image.reference.mimeType !== reference.mimeType) throw new Error('local_image_attachment_type_mismatch');
    signal?.throwIfAborted();
    await mkdir(directory, { recursive: true });
    const temporary = path.join(directory, '.' + contentHash.slice(7) + '.' + randomUUID() + '.tmp');
    try {
      await writeFile(temporary, image.bytes, { flag: 'wx', signal });
      signal?.throwIfAborted();
      await rename(temporary, filename);
    } finally {
      await rm(temporary, { force: true });
    }
    signal?.throwIfAborted();
    return filename;
  };
}
