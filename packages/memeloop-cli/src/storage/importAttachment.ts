import type { AttachmentReference } from 'memeloop';
import { closeSync, fstatSync, lstatSync, openSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { resolveFileToolPath } from '../tools/fileToolPath.js';
import { type AttachmentFiles, READ_FLAGS, readBlocks } from './attachmentFiles.js';

export interface AttachmentImportOptions {
  /** Required host capability: pass the authorized file.read root, never a tool argument. */
  fileBaseDir: string;
  filename?: string;
  mimeType?: string;
  signal?: AbortSignal;
}

const MAX_IMPORT_BYTES = 2 ** 31 - 1;
const MIME_TYPE = /^[!#$%&'*+.^_`|~\dA-Za-z-]+\/[!#$%&'*+.^_`|~\dA-Za-z-]+$/u;

// Use the authorized source name, not the optional display name supplied by a script.
const mimeByExtension: Record<string, string> = {
  '.txt': 'text/plain', '.log': 'text/plain', '.md': 'text/markdown', '.markdown': 'text/markdown',
  '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.csv': 'text/csv', '.tsv': 'text/tab-separated-values', '.json': 'application/json', '.xml': 'application/xml',
  '.yaml': 'application/yaml', '.yml': 'application/yaml', '.pdf': 'application/pdf',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.avif': 'image/avif', '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.flac': 'audio/flac', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska',
  '.zip': 'application/zip', '.gz': 'application/gzip', '.tar': 'application/x-tar', '.7z': 'application/x-7z-compressed',
  '.doc': 'application/msword', '.xls': 'application/vnd.ms-excel', '.ppt': 'application/vnd.ms-powerpoint',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export async function importAttachment(
  files: AttachmentFiles,
  input: string,
  options: AttachmentImportOptions,
  assertWriter: () => void,
): Promise<AttachmentReference> {
  const { fileBaseDir, signal } = options;
  signal?.throwIfAborted();
  assertWriter();
  if (!fileBaseDir?.trim() || !input?.trim() || input.includes('\0')) throw new Error('invalid_attachment_path');
  const resolved = resolveFileToolPath(input, fileBaseDir);
  const relative = path.relative(fileBaseDir, resolved);
  if (process.platform === 'win32' && relative.includes(':')) throw new Error('invalid_attachment_path');
  const filename = options.filename ?? path.basename(resolved);
  const mimeType = options.mimeType ?? mimeByExtension[path.extname(resolved).toLowerCase()] ?? 'application/octet-stream';
  if (
    !filename.trim() || filename === '.' || filename === '..' || /[\\/]/u.test(filename) ||
    Buffer.byteLength(filename) > 1024 || Buffer.byteLength(mimeType) > 256 || !MIME_TYPE.test(mimeType)
  ) throw new Error('invalid_attachment_metadata');
  for (const character of filename) {
    const code = character.charCodeAt(0);
    if (code < 32 || code === 127) throw new Error('invalid_attachment_metadata');
  }

  const root = realpathSync(fileBaseDir);
  const source = path.join(root, relative);
  const checkPath = () => {
    let current = root;
    for (const segment of relative.split(path.sep)) {
      current = path.join(current, segment);
      if (lstatSync(current).isSymbolicLink()) throw new Error('attachment_symlink_forbidden');
    }
    resolveFileToolPath(realpathSync(source), root);
    const stat = lstatSync(source, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) throw new Error('attachment_regular_file_required');
    if (stat.size > BigInt(MAX_IMPORT_BYTES)) throw new Error('attachment_too_large');
    return stat;
  };
  const initial = checkPath();
  const size = Number(initial.size);
  const fd = openSync(source, READ_FLAGS);
  try {
    // Bind the checked path to the open descriptor, including on hosts without O_NOFOLLOW.
    const unchanged = () => {
      for (const stat of [fstatSync(fd, { bigint: true }), checkPath()]) {
        if (
          !stat.isFile() || stat.dev !== initial.dev || stat.ino !== initial.ino || stat.size !== initial.size ||
          stat.mtimeNs !== initial.mtimeNs || stat.ctimeNs !== initial.ctimeNs
        ) throw new Error('attachment_source_changed');
      }
    };
    unchanged();
    const writer = files.writer();
    try {
      for (const bytes of readBlocks(fd, size, signal)) {
        writer.write(bytes);
        await setImmediate(undefined, { signal });
      }
      signal?.throwIfAborted();
      unchanged();
      assertWriter();
      const contentHash = writer.publish(size);
      return { contentHash, filename, mimeType, size };
    } finally {
      writer.dispose();
    }
  } finally {
    closeSync(fd);
  }
}
