import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';

import { buildMemeloopFileUri, MAX_TOOL_RESULT_SUMMARY_CODE_UNITS, MEMELOOP_STRUCTURED_TOOL_KEY } from 'memeloop';
import { type FileContext, formatAnchor, MAX_WRITE_BYTES, snapshot } from './fileSnapshot.js';
import { workspacePath } from './fileToolPath.js';

const changed = 'File changed during file-read. Read again.';
// Scripts can parse ordinary manifests locally without streaming every display
// page back through the model. Leave room in the 64 KiB canonical envelope for
// metadata, escaping and the two copies in the native result and script payload.
const SCRIPT_PAGE_BYTES = 16 * 1024;
const SCRIPT_ESCAPED_BYTES = 24 * 1024;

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
  name: string,
  signal?: AbortSignal,
) {
  const size = Number(stat.size);
  const hash = size <= MAX_WRITE_BYTES ? createHash('sha256') : undefined;
  const block = Buffer.allocUnsafe(64 * 1024);
  let start = byteOffset;
  let line = lines + 1;
  for (let position = 0; position < size && (hash || lines);) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(block, 0, Math.min(block.length, size - position), position);
    if (!bytesRead) throw new Error(changed);
    const part = block.subarray(0, bytesRead);
    hash?.update(part);
    if (byteOffset > position) {
      const prefix = part.subarray(0, byteOffset - position);
      for (let index = prefix.indexOf(10); index !== -1; index = prefix.indexOf(10, index + 1)) line++;
    }
    for (let index = 0; lines && (index = part.indexOf(10, index)) !== -1;) {
      start = position + ++index;
      lines--;
    }
    position += bytesRead;
  }
  if (lines || start > size || (size && start === size)) throw new Error('Read offset is past the available content.');
  return { start, line: hash || !byteOffset ? line : undefined, anchor: hash && formatAnchor(name, hash.digest('hex')) };
}

/** Count prefixes in the page budget; never skip text just because line numbers consumed space. */
function numberLines(raw: string, line: number, budget: number) {
  let display = '';
  let used = 0;
  while (used < raw.length) {
    const newline = raw.indexOf('\n', used);
    const end = newline === -1 ? raw.length : newline + 1;
    const row = `${line}:${raw.slice(used, end)}`;
    if (display.length + row.length > budget) break;
    display += row;
    used = end;
    if (newline !== -1) line++;
  }
  return { display, line, content: raw.slice(0, used) };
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
  return content;
}

export async function fileReadImpl(parameters: Record<string, unknown>, context: FileContext, nodeId: string) {
  const { signal, pages, root } = context;
  signal?.throwIfAborted();
  try {
    const { mode = 'content', offset = 0, byteOffset = 0, limit = Number.MAX_SAFE_INTEGER } = parameters;
    const { format = 'display' } = parameters;
    if (format !== 'display' && format !== 'json') throw new Error('format must be display or json.');
    if (mode !== 'content' && mode !== 'reference') throw new Error('mode must be content or reference.');
    if (parameters.byteOffset !== undefined && parameters.offset !== undefined) throw new Error('Choose offset or byteOffset, not both.');
    const { full, name } = workspacePath(parameters.path, root);
    const stat = await fs.promises.lstat(full, { bigint: true });
    if (!stat.isFile() || !Number.isSafeInteger(Number(stat.size))) throw new Error('Not a supported regular file.');
    const byteLength = Number(stat.size);
    const fileUri = buildMemeloopFileUri(nodeId, name);
    if (Buffer.byteLength(fileUri) > 2_048) throw new Error('File URI exceeds the detail reference limit.');
    const detailReference = { type: 'file' as const, fileUri, nodeId };
    const header = `file-read ${name} (${byteLength} bytes)`;
    const metadata = { path: name, mode, byteLength, fileUri };
    // The SDK projects a structured link as text, or an object-valued result
    // as a script payload. Choose the projection only after building the page.
    const present = (page: typeof metadata, summary: string) =>
      format === 'json' ? { ...page, result: page } : {
        ...page,
        [MEMELOOP_STRUCTURED_TOOL_KEY]: { summary, detailRef: detailReference },
      };
    if (mode === 'reference') {
      if ([parameters.offset, parameters.byteOffset, parameters.limit].some(value => value !== undefined)) {
        throw new Error('Use content mode for a fragment.');
      }
      return present(metadata, `${header}. Full content: ${fileUri}`);
    }
    const file = await fs.promises.open(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      if (snapshot(await file.stat({ bigint: true })) !== snapshot(stat)) throw new Error(changed);
      const cursor = pages?.get(full);
      const { start, line, anchor } = cursor && cursor.identity === snapshot(stat) && cursor.offset === byteOffset
        ? { start: cursor.offset, line: cursor.line, anchor: cursor.anchor }
        : await locate(file, stat, integer(offset, 0), integer(byteOffset, 0), name, signal);
      const prefix = anchor ? `[${anchor}]` : `${header} (read-only)`;
      // The tool loop persists summary, not the raw object. Leave room for
      // the longest continuation cursor and never silently drop visible text.
      const budget = MAX_TOOL_RESULT_SUMMARY_CODE_UNITS - prefix.length - ` nextByteOffset=${byteLength}\n`.length;
      const textBudget = budget - (line === undefined ? 0 : String(line).length + 1) - 2;
      if (textBudget < 4) throw new Error('Path too long for a content page.');
      const partialStart = start > 0 && byteOffset !== 0 && (await file.read(Buffer.alloc(1), 0, 1, start - 1)).buffer[0] !== 10;
      const lines = integer(limit, 1);
      const scriptPage = format === 'json';
      let raw = await readPage(file, byteLength, start, scriptPage ? SCRIPT_PAGE_BYTES : textBudget, lines);
      if (scriptPage && Buffer.byteLength(JSON.stringify(raw)) > SCRIPT_ESCAPED_BYTES) {
        raw = await readPage(file, byteLength, start, SCRIPT_ESCAPED_BYTES / 6, lines);
      }
      const numbered = line === undefined || scriptPage ? undefined : numberLines(raw, line, budget - 2);
      const content = numbered?.content ?? raw;
      const next = start + Buffer.byteLength(content);
      signal?.throwIfAborted();
      if (snapshot(await file.stat({ bigint: true })) !== snapshot(stat)) throw new Error(changed);
      const truncated = next < byteLength;
      const partialEnd = truncated && !content.endsWith('\n');
      const display = `${partialStart ? '…' : ''}${numbered?.display ?? content}${partialEnd ? '…' : ''}`;
      const summary = `${prefix}${truncated ? ` nextByteOffset=${next}` : ''}\n${display}`;
      if (pages && truncated && anchor && line !== undefined) {
        if (pages.size >= 128) pages.delete(pages.keys().next().value!);
        const nextLine = numbered?.line ?? line + (content.match(/\n/g)?.length ?? 0);
        pages.set(full, { identity: snapshot(stat), anchor, offset: next, line: nextLine });
      }
      const page = {
        ...metadata,
        content,
        byteOffset: start,
        ...(anchor && { anchor }),
        ...(line !== undefined && { startLine: line }),
        ...(partialStart && { partialStart }),
        ...(partialEnd && { partialEnd }),
        editable: Boolean(anchor),
        truncated,
        ...(truncated && { nextByteOffset: next }),
      };
      return present(page, summary);
    } finally {
      await file.close();
    }
  } catch (error) {
    signal?.throwIfAborted();
    return { error: String(error) };
  }
}
