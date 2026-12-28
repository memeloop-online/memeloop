import type { AttachmentReference } from '../../conversation/index.js';
import { MEMELOOP_STRUCTURED_TOOL_KEY } from '../structuredToolResult.js';
import type { BuiltinToolImpl } from './types.js';

/** Host owns provider credentials, attachment authorization and durable image storage. */
export interface ImageToolHost {
  /** Recheck model assignment at each request boundary; avatar updates remain independent. */
  canGenerateImage?(): boolean | Promise<boolean>;
  /** Resolve only on the executing device while building its model request; never persist the returned path. */
  resolveLocalImagePath?(input: { conversationId: string; contentHash: string }, options?: { signal?: AbortSignal }): Promise<string | null>;
  generateImage(
    input: { conversationId: string; prompt: string; referenceImages?: string[]; numImages?: number; width?: number; height?: number },
    options?: { signal?: AbortSignal },
  ): Promise<AttachmentReference[]>;
  /** User-selected image upload; uses the same attachment and avatar persistence as updateAvatar. */
  uploadAvatar?(input: { conversationId: string; data: Uint8Array }, options?: { signal?: AbortSignal }): Promise<{ avatar: AttachmentReference; avatarUrl: string }>;
  updateAvatar(input: { conversationId: string; contentHash: string }, options?: { signal?: AbortSignal }): Promise<{ avatarUrl: string }>;
}

export const GENERATE_IMAGE_TOOL_ID = 'image-generate';
export const UPDATE_AVATAR_TOOL_ID = 'conversation-set-avatar';
export const generateImageConfigSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    prompt: { type: 'string', minLength: 1, maxLength: 16000, description: 'Describe the image to create or the edits to apply to reference images.' },
    referenceImages: {
      type: 'array',
      maxItems: 4,
      items: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' },
      description: 'Content hashes of image attachments already in this conversation.',
    },
    numImages: { type: 'integer', minimum: 1, maximum: 4 },
    width: { type: 'integer', minimum: 256, maximum: 4096 },
    height: { type: 'integer', minimum: 256, maximum: 4096 },
  },
  required: ['prompt'],
} as const;
export const updateAvatarConfigSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    contentHash: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$', description: 'Image attachment in this conversation to use as this conversation agent’s avatar.' },
  },
  required: ['contentHash'],
} as const;

export const generateImageImpl: BuiltinToolImpl = async (arguments_, context) => {
  const conversationId = context.activeToolConversationId;
  if (!context.imageTools || !conversationId) throw new Error('image_tool_host_unavailable');
  context.operationSignal?.throwIfAborted();
  if (typeof arguments_.prompt !== 'string' || !arguments_.prompt.trim() || arguments_.prompt.length > 16000) throw new Error('image_prompt_required');
  const referenceImages = arguments_.referenceImages;
  if (
    referenceImages !== undefined &&
    (!Array.isArray(referenceImages) || referenceImages.length > 4 || referenceImages.some(hash => typeof hash !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(hash)))
  ) throw new Error('invalid_reference_images');
  const dimensions: { numImages?: number; width?: number; height?: number } = {};
  for (const key of ['numImages', 'width', 'height'] as const) {
    const value = arguments_[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < (key === 'numImages' ? 1 : 256) || value > (key === 'numImages' ? 4 : 4096)) {
      throw new Error('invalid_image_dimensions');
    }
    dimensions[key] = value;
  }
  if ((dimensions.width === undefined) !== (dimensions.height === undefined)) throw new Error('image_width_and_height_required_together');
  const attachments = await context.imageTools.generateImage({
    conversationId,
    prompt: arguments_.prompt,
    ...dimensions,
    ...(referenceImages === undefined ? {} : { referenceImages: referenceImages as string[] }),
  }, { signal: context.operationSignal });
  context.operationSignal?.throwIfAborted();
  if (attachments.length === 0) throw new Error('image_generation_returned_no_images');
  return { [MEMELOOP_STRUCTURED_TOOL_KEY]: { summary: 'Generated image attachments: ' + attachments.map(image => image.contentHash).join(', '), attachments } };
};

export const updateAvatarImpl: BuiltinToolImpl = async (arguments_, context) => {
  const conversationId = context.activeToolConversationId;
  if (!context.imageTools || !conversationId) throw new Error('image_tool_host_unavailable');
  context.operationSignal?.throwIfAborted();
  if (typeof arguments_.contentHash !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(arguments_.contentHash)) throw new Error('avatar_attachment_required');
  await context.imageTools.updateAvatar({ conversationId, contentHash: arguments_.contentHash }, { signal: context.operationSignal });
  return { [MEMELOOP_STRUCTURED_TOOL_KEY]: { summary: 'Updated this conversation agent’s avatar from attachment ' + arguments_.contentHash } };
};
