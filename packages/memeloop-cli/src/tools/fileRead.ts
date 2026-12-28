import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';

import { buildMemeloopFileUri, MAX_TOOL_RESULT_SUMMARY_CODE_UNITS, MEMELOOP_STRUCTURED_TOOL_KEY } from 'memeloop';
import { type FileContext, MAX_WRITE_BYTES, readKey, snapshot } from './fileHashStore.js';
import { workspacePath } from './fileToolPath.js';

const changed = 'File changed during file-read. Read again.';

function integer(value: unknown, minimum: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) {
    throw new TypeError(`Read offsets and limits must be integers >= ${minimum}.`);
  }
  return value;
}

/** Locate a line without ever buffering a whole line. Hash the complete
 * editable file, not just the visible text. For larger, read-only files a
 * byte cursor seeks directly, and a line cursor only scans its prefix. */
async function locate(
  file: FileHandle,
  stat: fs.BigIntStats,
  lines: number,
  byteOffset: number,
  cachedVersion?: string,
  signal?: AbortSignal,
) {
  const size = Number(stat.size);
  const hash = !cachedVersion && size <= MAX_WRITE_BYTES ? createHash('sha256') : undefined;
  const block = Buffer.allocUnsafe(64 * 1024);
  let start = byteOffset;
  for (let position = 0; position < size && (hash || lines);) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(block, 0, Math.min(block.length, size - position), position);
    if (!bytesRead) throw new Error(changed);
    const part = block.subarray(0, bytesRead);
    hash?.update(part);
    for (let index = 0; lines && (index = part.indexOf(10, index)) !== -1;) {
      start = position + ++index;
      lines--;
    }
    position += bytesRead;
  }
  if (lines || start > size || (size && start === size)) throw new Error('Read offset is past the available content.');
  const version = cachedVersion ?? (hash ? `sha256:${hash.digest('hex')}` : `snapshot:${createHash('sha256').update(snapshot(stat)).digest('hex')}`);
  return { start, version };
}

async function readPage(file: FileHandle, size: number, start: number, budget: number, limit: number) {
  // One extra byte distinguishes a complete UTF-8 character from a split one.
  const page = Buffer.alloc(Math.min(size - start, budget + 1));
  for (let position = 0; position < page.length;) {
    const { bytesRead } = await file.read(page, position, page.length - position, start + position);
    if (!bytesRead) throw new Error(changed);
    position += bytesRead;
  }
  let end = Math.min(page.length, budget);
  while (end < page.length && (page[end] & 0xc0) === 0x80 && end > 0) end--;
  for (let index = 0; index < end; index++) {
    if (page[index] === 10 && --limit === 0) {
      end = index + 1;
      break;
    }
  }
  if (!end && page.length) throw new Error('Invalid UTF-8 byte offset or page size.');
  const content = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(page.subarray(0, end));
  return { content, next: start + end };
}

export async function fileReadImpl(parameters: Record<string, unknown>, context: FileContext, nodeId: string) {
  const { signal, reads, root } = context;
  signal?.throwIfAborted();
  try {
    const { mode = 'content', encoding = 'utf-8', expectedVersion, offset = 0, byteOffset = 0, limit = Number.MAX_SAFE_INTEGER } = parameters;
    const { format = 'display' } = parameters;
    if (format !== 'display' && format !== 'json') throw new Error('format must be display or json.');
    if (mode !== 'content' && mode !== 'reference') throw new Error('mode must be content or reference.');
    if (encoding !== 'utf-8') throw new Error('Only utf-8 is supported.');
    if (parameters.byteOffset !== undefined && parameters.offset !== undefined) throw new Error('Choose offset or byteOffset, not both.');
    const { full, name } = workspacePath(parameters.path, root);
    const stat = await fs.promises.lstat(full, { bigint: true });
    if (!stat.isFile() || !Number.isSafeInteger(Number(stat.size))) throw new Error('Not a supported regular file.');
    const byteLength = Number(stat.size);
    const fileUri = buildMemeloopFileUri(nodeId, name);
    if (Buffer.byteLength(fileUri) > 2_048) throw new Error('File URI exceeds the detail reference limit.');
    const detailReference = { type: 'file' as const, fileUri, nodeId };
    const header = `file-read ${name} (${byteLength} bytes)`;
    const metadata = { path: name, mode, encoding, byteLength, fileUri };
    // The SDK projects a structured link as text, or an object-valued result
    // as a script payload. Choose the projection only after building the page.
    const present = (page: typeof metadata, summary: string, version?: string) =>
      format === 'json' ? { ...page, result: page } : {
        ...page,
        [MEMELOOP_STRUCTURED_TOOL_KEY]: { summary, detailRef: { ...detailReference, ...(version && { resourceVersion: version }) } },
      };
    if (mode === 'reference') {
      if ([parameters.offset, parameters.byteOffset, parameters.limit, expectedVersion].some(value => value !== undefined)) {
        throw new Error('Use content mode for a version or fragment.');
      }
      return present(metadata, `${header}. Full content: ${fileUri}`);
    }
    const file = await fs.promises.open(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      if (snapshot(await file.stat({ bigint: true })) !== snapshot(stat)) throw new Error(changed);
      const key = readKey(full, context);
      const cached = reads.versionFor(key, snapshot(stat));
      const { start, version } = await locate(file, stat, integer(offset, 0), integer(byteOffset, 0), cached, signal);
      if (expectedVersion !== undefined && expectedVersion !== version) throw new Error(changed);
      const editable = byteLength <= MAX_WRITE_BYTES;
      const prefix = `${header} version=${version}${editable ? '' : ' (read-only)'} byteOffset=${start}`;
      // The tool loop persists summary, not the raw object. Leave room for
      // the longest continuation cursor and never silently drop visible text.
      const budget = MAX_TOOL_RESULT_SUMMARY_CODE_UNITS - prefix.length - ` nextByteOffset=${byteLength}\n`.length;
      if (budget < 4) throw new Error('Path too long for a content page.');
      const { content, next } = await readPage(file, byteLength, start, budget, integer(limit, 1));
      signal?.throwIfAborted();
      if (snapshot(await file.stat({ bigint: true })) !== snapshot(stat)) throw new Error(changed);
      const truncated = next < byteLength;
      const summary = `${prefix}${truncated ? ` nextByteOffset=${next}` : ''}\n${content}`;
      if (editable) reads.record(key, version, snapshot(stat));
      const page = {
        ...metadata,
        content,
        byteOffset: start,
        version,
        editable,
        truncated,
        ...(truncated && { nextByteOffset: next }),
      };
      return present(page, summary, version);
    } finally {
      await file.close();
    }
  } catch (error) {
    signal?.throwIfAborted();
    return { error: String(error) };
  }
}
