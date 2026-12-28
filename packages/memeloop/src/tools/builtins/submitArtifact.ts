import { isAttachmentReference } from '../../conversation/events.js';
import type { AttachmentReference } from '../../conversation/types.js';
import { MEMELOOP_STRUCTURED_TOOL_KEY } from '../structuredToolResult.js';
import type { BuiltinToolImpl } from './types.js';

export const SUBMIT_ARTIFACT = 'artifact-submit';
export const submitArtifactSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    contentHash: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$', description: 'An existing attachment of this chat, e.g. from generateImage.' },
    path: { type: 'string', minLength: 1, description: 'A file within the authorized workspace of the executing device, if supported.' },
    filename: { type: 'string', minLength: 1, description: 'Display filename, not a path.' },
    caption: { type: 'string', maxLength: 2000, description: 'Optional plain-language description shown to the user.' },
  },
  oneOf: [{ required: ['contentHash'] }, { required: ['path'] }],
} as const;

/** Resolve bytes on the executor. Only the reference crosses the tool boundary. */
export const submitArtifactImpl: BuiltinToolImpl = async (arguments_, context) => {
  const conversationId = context.activeToolConversationId;
  const { operationSignal: signal, storage } = context;
  signal?.throwIfAborted();
  if (!conversationId || (arguments_.path === undefined) === (arguments_.contentHash === undefined)) throw new Error('Provide either path or contentHash.');
  if (arguments_.caption !== undefined && (typeof arguments_.caption !== 'string' || arguments_.caption.length > 2000)) throw new Error('Invalid artifact caption.');
  let reference: AttachmentReference | null | undefined;
  if (arguments_.path !== undefined) {
    if (!context.importArtifact || typeof arguments_.path !== 'string' || !arguments_.path.trim()) throw new Error('This executor requires an existing conversation attachment.');
    reference = await context.importArtifact({ conversationId, path: arguments_.path, signal });
  } else {
    const hash = arguments_.contentHash;
    if (typeof hash !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(hash) || !await storage.conversationReferencesAttachment(conversationId, hash, { signal })) {
      throw new Error('Unknown attachment in this conversation.');
    }
    reference = await storage.getAttachment(hash, { signal });
    if (!reference || reference.contentHash !== hash) throw new Error('Attachment missing on this executor.');
  }
  signal?.throwIfAborted();
  const file = { ...reference, ...(arguments_.filename === undefined ? {} : { filename: arguments_.filename }) };
  if (!isAttachmentReference(file) || !file.size) throw new Error('Invalid artifact reference or filename.');
  return { [MEMELOOP_STRUCTURED_TOOL_KEY]: { summary: `Shared ${file.filename} (${file.size} bytes).`, attachments: [file] } };
};
