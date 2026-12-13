import type { AttachmentReference } from '../conversation/index.js';
import { decodeBase64, encodeBase64 } from '../encoding/base64.js';
import { portableSha256Hex } from '../storage/atomicAgentRetry.js';
import type { FullAgentStorage } from '../storage/ports.js';
import type { ImageToolHost } from './builtins/imageTools.js';

const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const CHUNK_BYTES = 256 * 1024;
const IMAGE_HASH = /^sha256:[0-9a-f]{64}$/u;
export interface ImageGenerationProviderInput {
  conversationId: string;
  prompt: string;
  numImages?: number;
  width?: number;
  height?: number;
  referenceImages?: Array<{ data: string; mimeType: string; filename: string }>;
}
export interface AttachmentImageToolHostOptions {
  storage: () => Pick<FullAgentStorage, 'getAttachment' | 'conversationReferencesAttachment' | 'readAttachmentRange' | 'readAttachmentData' | 'saveAttachment'> & {
    getConversationMeta(conversationId: string): Promise<unknown>;
    appendLocalEvent?: FullAgentStorage['appendLocalEvent'];
  };
  createEventId?: () => string;
  localNodeId: string;
  canGenerateImage?: () => boolean | Promise<boolean>;
  generateImage?: (input: ImageGenerationProviderInput, options?: { signal?: AbortSignal }) => Promise<Array<{ data: string }>>;
  updateAvatar?: ImageToolHost['updateAvatar'];
  uploadAvatar?: ImageToolHost['uploadAvatar'];
  prepareAvatar?: (bytes: Uint8Array, options?: { signal?: AbortSignal }) => Promise<Uint8Array>;
  resolveLocalImagePath?: ImageToolHost['resolveLocalImagePath'];
}

/** Shared authorized, bounded and hash-verified image read for generation, avatars and local host materialization. */
export async function readAuthorizedImageAttachment(
  storage: ReturnType<AttachmentImageToolHostOptions['storage']>,
  { conversationId, contentHash }: { conversationId: string; contentHash: string },
  { signal }: { signal?: AbortSignal } = {},
) {
  signal?.throwIfAborted();
  if (!IMAGE_HASH.test(contentHash) || !await storage.conversationReferencesAttachment(conversationId, contentHash, { signal })) {
    throw new Error('Image attachment is not authorized for this conversation');
  }
  const reference = await storage.getAttachment(contentHash, { signal });
  if (!reference || reference.size <= 0 || reference.size > MAX_IMAGE_BYTES) throw new Error('Image attachment is missing or exceeds the 16 MiB image limit');
  let bytes: Uint8Array;
  if (storage.readAttachmentRange) {
    bytes = new Uint8Array(reference.size);
    for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
      signal?.throwIfAborted();
      const length = Math.min(CHUNK_BYTES, bytes.length - offset);
      const chunk = await storage.readAttachmentRange(contentHash, offset, length, { signal });
      if (!chunk || chunk.length !== length) throw new Error('Image attachment is incomplete');
      bytes.set(chunk, offset);
    }
  } else {
    const data = await storage.readAttachmentData?.(contentHash, { signal });
    if (!data || data.length !== reference.size) throw new Error('Image attachment is incomplete');
    bytes = data;
  }
  if ('sha256:' + await portableSha256Hex(bytes) !== contentHash) throw new Error('Image attachment content hash mismatch');
  return { reference: { ...reference, mimeType: imageMimeType(bytes) }, bytes };
}

/** Shared bounded image/attachment pipeline for local hosts; provider credentials remain host-owned. */
export function createAttachmentImageToolHost(
  options: AttachmentImageToolHostOptions,
): ImageToolHost & Required<Pick<ImageToolHost, 'canGenerateImage' | 'resolveLocalImagePath' | 'uploadAvatar'>> {
  async function persistAvatar(conversationId: string, bytes: Uint8Array, signal?: AbortSignal) {
    const storage = options.storage();
    if (!storage.appendLocalEvent) throw new Error('Avatar metadata storage is unavailable');
    if (!await storage.getConversationMeta(conversationId)) throw new Error('Conversation does not exist');
    const data = options.prepareAvatar ? await options.prepareAvatar(bytes, { signal }) : bytes;
    const mimeType = imageMimeType(data);
    signal?.throwIfAborted();
    const avatar = {
      contentHash: 'sha256:' + await portableSha256Hex(data),
      filename: 'avatar.' + (mimeType === 'image/jpeg' ? 'jpg' : mimeType.slice(6)),
      mimeType,
      size: data.length,
    };
    await storage.saveAttachment(avatar, data);
    signal?.throwIfAborted();
    await storage.appendLocalEvent({
      kind: 'metadataPatch',
      eventId: 'metadata:avatar:' + (options.createEventId?.() ?? crypto.randomUUID()),
      conversationId,
      originNodeId: options.localNodeId,
      timestamp: Date.now(),
      patch: { avatar },
    });
    return { avatar, avatarUrl: '' };
  }
  const canGenerateImage = async () => Boolean(options.generateImage && await (options.canGenerateImage?.() ?? true));
  return {
    canGenerateImage,
    async resolveLocalImagePath(input, callOptions) {
      return options.resolveLocalImagePath?.(input, callOptions) ?? null;
    },
    async generateImage(input, callOptions) {
      const signal = callOptions?.signal;
      signal?.throwIfAborted();
      const storage = options.storage();
      if (!await storage.getConversationMeta(input.conversationId)) throw new Error('Conversation does not exist');
      if (!await canGenerateImage()) throw new Error('No default image generation model assigned');
      if (!input.prompt.trim() || input.prompt.length > 16000 || (input.referenceImages?.length ?? 0) > 4) throw new Error('Invalid image generation input');
      const references = [];
      for (const hash of input.referenceImages ?? []) {
        const { reference, bytes } = await readAuthorizedImageAttachment(storage, { conversationId: input.conversationId, contentHash: hash }, { signal });
        references.push({ data: encodeBase64(bytes), mimeType: reference.mimeType, filename: reference.filename });
      }
      const images = await options.generateImage!({ ...input, referenceImages: references }, { signal });
      signal?.throwIfAborted();
      if (images.length < 1 || images.length > 4) throw new Error('Image provider returned an invalid image count');
      const attachments: AttachmentReference[] = [];
      for (const [index, image] of images.entries()) {
        const bytes = await readGeneratedImage(image.data, signal);
        const mimeType = imageMimeType(bytes);
        const extension = mimeType === 'image/jpeg' ? 'jpg' : mimeType.slice('image/'.length);
        const reference = {
          contentHash: 'sha256:' + await portableSha256Hex(bytes),
          filename: 'generated-image-' + String(index + 1) + '.' + extension,
          mimeType,
          size: bytes.length,
        };
        signal?.throwIfAborted();
        await storage.saveAttachment(reference, bytes);
        attachments.push(reference);
      }
      return attachments;
    },
    async uploadAvatar(input, callOptions) {
      callOptions?.signal?.throwIfAborted();
      if (input.data.length > 2 * 1024 * 1024) throw new Error('Avatar upload exceeds 2 MiB');
      imageMimeType(input.data);
      if (options.uploadAvatar) return options.uploadAvatar(input, callOptions);
      return persistAvatar(input.conversationId, input.data, callOptions?.signal);
    },
    async updateAvatar(input, callOptions) {
      const signal = callOptions?.signal;
      const { bytes } = await readAuthorizedImageAttachment(options.storage(), input, { signal });
      signal?.throwIfAborted();
      if (options.updateAvatar) return options.updateAvatar(input, callOptions);
      return persistAvatar(input.conversationId, bytes, signal);
    },
  };
}

export function imageMimeType(bytes: Uint8Array): string {
  if (bytes.length > MAX_IMAGE_BYTES || bytes.length < 12) throw new Error('Invalid generated image size');
  const header = bytes.subarray(0, 12);
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => header[index] === byte)) return 'image/png';
  if (header[0] === 255 && header[1] === 216 && header[2] === 255) return 'image/jpeg';
  const text = String.fromCharCode(...header);
  if (text.slice(0, 4) === 'RIFF' && text.slice(8, 12) === 'WEBP') return 'image/webp';
  if (['GIF87a', 'GIF89a'].includes(text.slice(0, 6))) return 'image/gif';
  throw new Error('Image provider did not return a supported raster image');
}

async function readGeneratedImage(data: string, signal?: AbortSignal): Promise<Uint8Array> {
  signal?.throwIfAborted();
  if (/^https?:\/\//u.test(data)) {
    const response = await fetch(data, { signal });
    if (!response.ok || !response.body) throw new Error('Generated image download failed');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      if (Number(response.headers.get('content-length')) > MAX_IMAGE_BYTES) throw new Error('Generated image exceeds 16 MiB');
      for (;;) {
        signal?.throwIfAborted();
        const chunk = await reader.read();
        if (chunk.done) break;
        length += chunk.value.length;
        if (length > MAX_IMAGE_BYTES) throw new Error('Generated image exceeds 16 MiB');
        chunks.push(chunk.value);
      }
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      return bytes;
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
  return decodeBase64(data.replace(/^data:image\/(?:png|jpeg|webp|gif);base64,/u, ''), { maxBytes: MAX_IMAGE_BYTES });
}
