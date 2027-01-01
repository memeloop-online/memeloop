/**
 * Workspace-bound Node tools. Registry and RPC adapters share implementations.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { ToolInvocationContext } from 'memeloop';
import { findFiles } from './fileFind.js';
import { fileReadImpl } from './fileRead.js';
import { searchAnchors, searchFiles, searchLimits } from './fileSearch.js';
import type { FileContext } from './fileSnapshot.js';
import { workspacePath } from './fileToolPath.js';
import { fileWriteImpl } from './fileWrite.js';
import { disposeOwnedToolRegistrations, type OwnedToolRegistry } from './ownedToolRegistry.js';

const FILE_READ_ID = 'file-read';
const FILE_WRITE_ID = 'file-write';
const FILE_EDIT_ID = 'file-edit';
const FILE_LIST_ID = 'file-list';
const FILE_SEARCH_ID = 'file-search';
const FILE_FIND_ID = 'file-find';
const FILE_TAIL_ID = 'file-tail';

/**
 * File tools are model-facing APIs. Keep every result and intermediate buffer
 * bounded even when a caller points them at a generated/vendor tree.
 */
const FILE_TOOL_LIMITS = Object.freeze(
  {
    listEntries: 10_000,
    listDepth: 64,
    tailLineCharacters: 1 * 1024 * 1024,
    tailOutputBytes: 4 * 1024 * 1024,
    tailLines: 10_000,
  } as const,
);

const pathProperty = {
  type: 'string',
  minLength: 1,
  description: 'Path relative to the configured file-tool root',
} as const;

export const fileToolSchemas = {
  [FILE_READ_ID]: {
    type: 'object',
    description:
      'Read UTF-8 text as [path#hash] and numbered lines for file-edit. For scripts use format:"json": concatenate raw content pages using byteOffset=nextByteOffset while truncated before parsing.',
    properties: {
      path: pathProperty,
      mode: { type: 'string', enum: ['content', 'reference'], description: 'Default: content. Use reference to obtain just the file link.' },
      format: {
        type: 'string',
        enum: ['display', 'json'],
        description: 'Default: display. json returns {content, truncated, nextByteOffset?, anchor, startLine} with up to 16 KiB per page.',
      },
      offset: { type: 'integer', minimum: 0, description: 'Zero-based starting line. Do not combine with byteOffset.' },
      limit: { type: 'integer', minimum: 1, description: 'Maximum lines, subject to the page budget.' },
      byteOffset: { type: 'integer', minimum: 0, description: 'Continue at nextByteOffset.' },
    },
    required: ['path'],
    additionalProperties: false,
  },
  [FILE_WRITE_ID]: {
    type: 'object',
    description: 'Write a whole UTF-8 file, creating parent folders or replacing existing contents. Use file-edit for partial changes.',
    properties: {
      path: pathProperty,
      content: { type: 'string' },
    },
    required: ['path', 'content'],
    additionalProperties: false,
  },
  [FILE_EDIT_ID]: {
    type: 'object',
    description: 'Edit original 1-based lines with {anchor, edits}, or replace exact text with {path, oldString, newString}. All edits commit together.',
    properties: {
      path: pathProperty,
      anchor: { type: 'string', pattern: '^.+#[A-F0-9]{8}$', description: 'Copy path#hash from file-read or file-search without brackets.' },
      edits: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          properties: {
            at: {
              oneOf: [
                { type: 'integer', minimum: 1 },
                { type: 'string', pattern: '^(?:[<>]?[1-9][0-9]*|[1-9][0-9]*-[1-9][0-9]*|>\\$)$' },
              ],
              description: 'Original line "7", inclusive range "7-9", insert before "<7", after ">7", append ">$".',
            },
            text: { type: ['string', 'null'], description: 'Replacement lines without numbers. null deletes a range; "" writes a blank line.' },
          },
          required: ['at', 'text'],
          additionalProperties: false,
        },
      },
      oldString: { type: 'string', minLength: 1, description: 'Exact text from file-read, including whitespace.' },
      newString: { type: 'string' },
      replaceAll: { type: 'boolean', description: 'Replace every occurrence. Otherwise oldString must be unique.' },
    },
    oneOf: [
      { required: ['anchor', 'edits'], maxProperties: 2 },
      { required: ['path', 'oldString', 'newString'], not: { anyOf: [{ required: ['anchor'] }, { required: ['edits'] }] } },
    ],
    additionalProperties: false,
  },
  [FILE_LIST_ID]: {
    description: 'List files and folders in a directory.',
    type: 'object',
    properties: {
      path: pathProperty,
      recursive: { type: 'boolean' },
    },
    additionalProperties: false,
  },
  [FILE_SEARCH_ID]: {
    type: 'object',
    description: 'Search by regular expression. Complete matching lines can include file-edit anchors. For partial hits or missing anchors use file-read.',
    properties: {
      pattern: { type: 'string', minLength: 1, description: 'Ripgrep regular expression, e.g. ^export\\s+' },
      include: { type: 'string', minLength: 1, description: 'Restrict the search to a file glob, e.g. *.ts or src/**/*.ts' },
      format: {
        type: 'string',
        enum: ['display', 'json'],
        description: 'Default: readable matching lines. JSON returns pattern, path, matches, anchors and count.',
      },
      path: { ...pathProperty, description: 'Directory, regular file, or a single .zst file below the configured file root' },
      onlyMatching: { type: 'boolean', description: 'Return only the matching text with line numbers' },
      maxColumns: { type: 'integer', minimum: 1, maximum: searchLimits.bytes, description: 'Preview long lines instead of returning their entire contents' },
      maxMatches: { type: 'integer', minimum: 1, maximum: searchLimits.matches, description: 'Stop after this many output rows across all files (default 50)' },
    },
    required: ['pattern'],
    additionalProperties: false,
  },
  [FILE_FIND_ID]: {
    type: 'object',
    description: 'Find up to 200 files by path glob, relative to the selected directory. Does not search contents.',
    properties: {
      path: { ...pathProperty, description: 'Workspace-relative directory (default: workspace root)' },
      pattern: { type: 'string', minLength: 1, description: 'Relative glob, e.g. src/**/*.ts, docs/*.md or package.json' },
    },
    required: ['pattern'],
    additionalProperties: false,
  },
  [FILE_TAIL_ID]: {
    description: 'Read the last lines of a text file.',
    type: 'object',
    properties: {
      path: pathProperty,
      lines: { type: 'integer', minimum: 1, maximum: FILE_TOOL_LIMITS.tailLines },
    },
    required: ['path'],
    additionalProperties: false,
  },
} as const;

export interface RegisterFileToolsOptions {
  resolveFolder?: (conversationId?: string) => Promise<string | undefined>;
  /** Stable, globally unique identity used in cross-device detail references. */
  nodeId: string;
}

export function registerFileTools(
  registry: OwnedToolRegistry,
  baseDirectory: string | undefined,
  options: RegisterFileToolsOptions,
): () => void {
  const root = path.resolve(baseDirectory ?? process.cwd());
  const nodeId = options.nodeId.trim();
  if (!nodeId) throw new Error('registerFileTools requires a stable nodeId');
  const pages: FileContext['pages'] = new Map();
  const directory = async (invocation?: ToolInvocationContext) => (await options.resolveFolder?.(invocation?.conversationId)) ?? root;
  const context = async (invocation?: ToolInvocationContext) => ({
    root: await directory(invocation),
    pages,
    signal: invocation?.signal,
  });

  const cleanups: Array<() => boolean> = [];
  try {
    if (options.resolveFolder) {
      cleanups.push(registry.registerOwnedTool('folder-list', async (input, invocation) => {
        const current = path.resolve(await directory(invocation), typeof input.path === 'string' ? input.path : '.');
        const parent = path.dirname(current);
        const offset = typeof input.offset === 'number' ? input.offset : 0;
        const limit = typeof input.limit === 'number' ? input.limit : 100;
        const folders = (await fs.promises.readdir(current, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
        return {
          result: {
            path: current,
            parent: current === parent ? null : parent,
            folders: folders.slice(offset, offset + limit),
            total: folders.length,
            offset,
            ...(offset + limit < folders.length && { nextOffset: offset + limit }),
          },
        };
      }, {
        type: 'object',
        description: 'Browse folders on this device. Omit path to start at the conversation folder. Pass parent or an absolute path to navigate elsewhere.',
        properties: {
          path: { type: 'string' },
          offset: { type: 'integer', minimum: 0 },
          limit: { type: 'integer', minimum: 1 },
        },
        additionalProperties: false,
      }, 'read'));
    }
    cleanups.push(registry.registerOwnedTool(
      FILE_READ_ID,
      async (parameters, invocation) => fileReadImpl(parameters, await context(invocation), nodeId),
      fileToolSchemas[FILE_READ_ID],
      'read',
    ));
    cleanups.push(registry.registerOwnedTool(
      FILE_WRITE_ID,
      async (parameters, invocation) => fileWriteImpl(parameters, await context(invocation)),
      fileToolSchemas[FILE_WRITE_ID],
      'update',
    ));
    cleanups.push(registry.registerOwnedTool(
      FILE_EDIT_ID,
      async (parameters, invocation) => fileWriteImpl(parameters, await context(invocation), true),
      fileToolSchemas[FILE_EDIT_ID],
      'update',
    ));
    cleanups.push(registry.registerOwnedTool(
      FILE_LIST_ID,
      async (parameters, invocation) => listImpl(parameters, await directory(invocation)),
      fileToolSchemas[FILE_LIST_ID],
      'read',
    ));
    cleanups.push(registry.registerOwnedTool(
      FILE_SEARCH_ID,
      async (parameters, invocation) => searchTool(parameters, await directory(invocation), invocation?.signal),
      fileToolSchemas[FILE_SEARCH_ID],
      'read',
    ));
    cleanups.push(registry.registerOwnedTool(
      FILE_TAIL_ID,
      async (parameters, invocation) => tailImpl(parameters, await directory(invocation)),
      fileToolSchemas[FILE_TAIL_ID],
      'read',
    ));
    cleanups.push(registry.registerOwnedTool(
      FILE_FIND_ID,
      async (parameters, invocation) => findFiles(parameters, await directory(invocation), invocation?.signal),
      fileToolSchemas[FILE_FIND_ID],
      'read',
    ));
    for (const id of Object.keys(fileToolSchemas)) {
      registry.setToolScriptAccess?.(id, true);
    }
  } catch (error) {
    disposeOwnedToolRegistrations(cleanups);
    throw error;
  }
  return () => {
    disposeOwnedToolRegistrations(cleanups);
  };
}

async function listImpl(
  arguments_: Record<string, unknown>,
  root: string,
): Promise<unknown> {
  const p = (arguments_.path as string) ?? '.';
  const recursive = Boolean(arguments_.recursive);
  try {
    const { full, name } = workspacePath(p, root);
    const stat = await fs.promises.stat(full);
    if (!stat.isDirectory()) {
      return { error: 'Not a directory', path: name };
    }
    const entries: { name: string; type: 'file' | 'dir'; size?: number }[] = [];
    await collectDirectoryEntries(full, name, recursive, entries, 0);
    return { path: name, entries };
  } catch (error) {
    return { error: String(error) };
  }
}

async function collectDirectoryEntries(
  directoryPath: string,
  relativePath: string,
  recursive: boolean,
  entries: { name: string; type: 'file' | 'dir'; size?: number }[],
  depth: number,
): Promise<void> {
  if (depth > FILE_TOOL_LIMITS.listDepth) {
    throw new Error(`Directory depth exceeds ${FILE_TOOL_LIMITS.listDepth}.`);
  }
  const directory = await fs.promises.opendir(directoryPath);
  for await (const entry of directory) {
    if (entries.length >= FILE_TOOL_LIMITS.listEntries) {
      throw new Error(`Directory entry count exceeds ${FILE_TOOL_LIMITS.listEntries}.`);
    }
    // Tool results travel between operating systems; keep native paths for disk I/O only.
    const name = path.join(relativePath, entry.name).split(path.sep).join('/');
    if (entry.isDirectory()) {
      entries.push({ name, type: 'dir' });
      if (recursive) {
        await collectDirectoryEntries(path.join(directoryPath, entry.name), name, true, entries, depth + 1);
      }
    } else if (entry.isFile()) {
      const stat = await fs.promises.stat(path.join(directoryPath, entry.name));
      entries.push({ name, type: 'file', size: stat.size });
    }
  }
}

async function searchTool(parameters: Record<string, unknown>, root: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { format = 'display', maxMatches = 50 } = parameters;
  if (format !== 'display' && format !== 'json') return { error: 'format must be display or json.' };
  const page = await searchImpl({ ...parameters, maxMatches }, root, signal);
  if ('error' in page) return page;
  // Core projects object-valued `result` to the script payload, as for file-read.
  const result = format === 'json'
    ? page
    : page.count
    ? [`Found ${page.count} matches for "${page.pattern}"`, ...page.anchors.map(anchor => `[${anchor}]`), ...page.matches].join('\n')
    : `No matches found for "${page.pattern}"`;
  return { ...page, result };
}

async function searchImpl(
  arguments_: Record<string, unknown>,
  root: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const pattern = arguments_.pattern as string | undefined;
  if (!pattern || typeof pattern !== 'string') {
    return { error: "Missing 'pattern'. Example: { pattern: 'function', path?: '.' }" };
  }
  try {
    const { full, name } = workspacePath(arguments_.path ?? '.', root);
    const lines = await searchFiles(root, full, pattern, arguments_, signal);
    const anchors = arguments_.onlyMatching || arguments_.maxColumns ? [] : await searchAnchors(root, full, lines, signal);
    return { pattern, path: name, matches: lines, anchors, count: lines.length };
  } catch (error) {
    signal?.throwIfAborted();
    return { error: String(error), hint: 'Ensure ripgrep (rg) is installed and in PATH.' };
  }
}

async function tailImpl(
  arguments_: Record<string, unknown>,
  root: string,
): Promise<unknown> {
  const p = arguments_.path as string | undefined;
  const lines = (arguments_.lines as number) ?? 50;
  if (!p || typeof p !== 'string') {
    return { error: "Missing 'path'. Example: { path: 'app.log', lines?: 50 }" };
  }
  try {
    const { full, name } = workspacePath(p, root);
    if (!Number.isSafeInteger(lines) || lines < 1 || lines > FILE_TOOL_LIMITS.tailLines) {
      return { error: `lines must be an integer between 1 and ${FILE_TOOL_LIMITS.tailLines}.` };
    }
    const stat = await fs.promises.stat(full);
    if (!stat.isFile()) return { error: 'Not a file', path: name };
    const tail = await readTailLines(full, lines);
    return { path: name, lines: tail.lines, totalLines: tail.totalLines };
  } catch (error) {
    return { error: String(error) };
  }
}

async function readTailLines(filePath: string, requestedLines: number): Promise<{ lines: string[]; totalLines: number }> {
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const lines: string[] = [];
  let pending = '';
  let totalLines = 0;
  let retainedBytes = 0;
  const pushLine = (line: string): void => {
    lines.push(line);
    retainedBytes += Buffer.byteLength(line, 'utf8');
    if (lines.length > requestedLines) {
      const removed = lines.shift();
      if (removed !== undefined) retainedBytes -= Buffer.byteLength(removed, 'utf8');
    }
    if (retainedBytes > FILE_TOOL_LIMITS.tailOutputBytes) {
      throw new Error(`Tail output exceeds ${FILE_TOOL_LIMITS.tailOutputBytes} byte limit.`);
    }
  };
  for await (const chunk of stream) {
    pending += String(chunk);
    if (pending.length > FILE_TOOL_LIMITS.tailLineCharacters) {
      throw new Error(`Line exceeds ${FILE_TOOL_LIMITS.tailLineCharacters} character limit.`);
    }
    const complete = pending.split('\n');
    pending = complete.pop() ?? '';
    for (const line of complete) {
      pushLine(line);
      totalLines += 1;
    }
  }
  // `String.split('\n')` (the historical implementation) exposes a trailing
  // empty item when the file ends in a newline; preserve that contract while
  // retaining only the requested tail window.
  pushLine(pending);
  totalLines += 1;
  return { lines, totalLines };
}

export function runFileReadRpc(
  arguments_: Record<string, unknown>,
  root: string,
  nodeId: string,
): Promise<unknown> {
  if (!nodeId.trim()) throw new Error('runFileReadRpc requires a stable nodeId');
  return fileReadImpl(arguments_, { root }, nodeId.trim());
}
export function runFileWriteRpc(arguments_: Record<string, unknown>, root: string): Promise<unknown> {
  return fileWriteImpl(arguments_, { root });
}
export function runFileListRpc(arguments_: Record<string, unknown>, root: string): Promise<unknown> {
  return Promise.resolve(listImpl(arguments_, root));
}
export function runFileSearchRpc(arguments_: Record<string, unknown>, root: string): Promise<unknown> {
  return Promise.resolve(searchImpl(arguments_, root));
}
export function runFileTailRpc(arguments_: Record<string, unknown>, root: string): Promise<unknown> {
  return Promise.resolve(tailImpl(arguments_, root));
}
