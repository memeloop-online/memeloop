/**
 * Workspace-bound Node tools. Registry and RPC adapters share implementations.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { ToolInvocationContext } from 'memeloop';
import { findFiles } from './fileFind.js';
import { FileHashStore } from './fileHashStore.js';
import { fileReadImpl } from './fileRead.js';
import { searchFiles, searchLimits } from './fileSearch.js';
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

const expectedVersion = {
  type: 'string',
  minLength: 1,
  description: 'Copy version from file-read in content mode. Read again after a change.',
} as const;

export const fileToolSchemas = {
  [FILE_READ_ID]: {
    type: 'object',
    properties: {
      path: pathProperty,
      encoding: { type: 'string', enum: ['utf-8'] },
      mode: { type: 'string', enum: ['content', 'reference'], description: 'Default: bounded UTF-8 content plus URI. Reference alone does not authorize edits.' },
      format: {
        type: 'string',
        enum: ['display', 'json'],
        description: 'Default: readable summary and file link. In scripts choose json for an object with fileUri, content, version and nextByteOffset.',
      },
      offset: { type: 'integer', minimum: 0, description: 'Zero-based starting line. Do not combine with byteOffset.' },
      limit: { type: 'integer', minimum: 1, description: 'Maximum lines, subject to the page budget.' },
      byteOffset: { type: 'integer', minimum: 0, description: 'Continue at nextByteOffset with the same expectedVersion.' },
      expectedVersion,
    },
    required: ['path'],
    additionalProperties: false,
  },
  [FILE_WRITE_ID]: {
    type: 'object',
    properties: {
      path: pathProperty,
      content: { type: 'string' },
      overwrite: { type: 'boolean', description: 'Create only by default. To replace an existing file set true and supply expectedVersion.' },
      expectedVersion,
    },
    required: ['path', 'content'],
    additionalProperties: false,
  },
  [FILE_EDIT_ID]: {
    type: 'object',
    properties: {
      path: pathProperty,
      expectedVersion,
      oldString: { type: 'string', minLength: 1, description: 'Exact text from file-read, including whitespace.' },
      newString: { type: 'string' },
      replaceAll: { type: 'boolean', description: 'Replace every occurrence. Otherwise oldString must be unique.' },
    },
    required: ['path', 'expectedVersion', 'oldString', 'newString'],
    additionalProperties: false,
  },
  [FILE_LIST_ID]: {
    type: 'object',
    properties: {
      path: pathProperty,
      recursive: { type: 'boolean' },
    },
    additionalProperties: false,
  },
  [FILE_SEARCH_ID]: {
    type: 'object',
    description: 'Search file contents by regular expression. Matches include line numbers. Prefer small previews in scripts.',
    properties: {
      pattern: { type: 'string', minLength: 1, description: 'Ripgrep regular expression, e.g. ^export\\s+' },
      include: { type: 'string', minLength: 1, description: 'Restrict the search to a file glob, e.g. *.ts or src/**/*.ts' },
      format: {
        type: 'string',
        enum: ['display', 'json'],
        description: 'Default: readable matching lines. In scripts choose json for an object with pattern, path, matches and count.',
      },
      path: { ...pathProperty, description: 'Directory, regular file, or a single .zst file below the configured file root' },
      onlyMatching: { type: 'boolean', description: 'Return only the matching text with line numbers' },
      maxColumns: { type: 'integer', minimum: 1, maximum: searchLimits.bytes, description: 'Preview long lines instead of returning their entire contents' },
      maxMatches: { type: 'integer', minimum: 1, maximum: searchLimits.matches, description: 'Stop after this many output rows across all files (default 50)' },
      maxResults: { type: 'integer', minimum: 1, maximum: 200, description: 'Alternative row limit for filtered searches. Do not combine with maxMatches.' },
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
  const reads = new FileHashStore();
  const context = (invocation?: ToolInvocationContext) => ({
    root,
    reads,
    conversationId: invocation?.conversationId,
    signal: invocation?.signal,
  });

  const cleanups: Array<() => boolean> = [];
  try {
    cleanups.push(registry.registerOwnedTool(
      FILE_READ_ID,
      (parameters, invocation) => fileReadImpl(parameters, context(invocation), nodeId),
      fileToolSchemas[FILE_READ_ID],
      'read',
    ));
    cleanups.push(registry.registerOwnedTool(
      FILE_WRITE_ID,
      (parameters, invocation) => fileWriteImpl(parameters, context(invocation)),
      fileToolSchemas[FILE_WRITE_ID],
      'update',
    ));
    cleanups.push(registry.registerOwnedTool(
      FILE_EDIT_ID,
      (parameters, invocation) => fileWriteImpl(parameters, context(invocation), true),
      fileToolSchemas[FILE_EDIT_ID],
      'update',
    ));
    cleanups.push(registry.registerOwnedTool(
      FILE_LIST_ID,
      (arguments_: Record<string, unknown>) => listImpl(arguments_, root),
      fileToolSchemas[FILE_LIST_ID],
      'read',
    ));
    cleanups.push(registry.registerOwnedTool(
      FILE_SEARCH_ID,
      (parameters, invocation) => searchTool(parameters, root, invocation?.signal),
      fileToolSchemas[FILE_SEARCH_ID],
      'read',
    ));
    cleanups.push(registry.registerOwnedTool(
      FILE_TAIL_ID,
      (arguments_: Record<string, unknown>) => tailImpl(arguments_, root),
      fileToolSchemas[FILE_TAIL_ID],
      'read',
    ));
    cleanups.push(registry.registerOwnedTool(
      FILE_FIND_ID,
      (parameters, invocation) => findFiles(parameters, root, invocation?.signal),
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
  const { format = 'display', maxResults, maxMatches } = parameters;
  if (format !== 'display' && format !== 'json') return { error: 'format must be display or json.' };
  if (maxResults !== undefined) {
    if (maxMatches !== undefined) return { error: 'Choose maxMatches or maxResults, not both.' };
    if (typeof maxResults !== 'number' || !Number.isInteger(maxResults) || maxResults < 1 || maxResults > 200) {
      return { error: 'maxResults must be an integer between 1 and 200.' };
    }
  }
  const limit = maxResults !== undefined ? maxResults : maxMatches === undefined ? 50 : maxMatches;
  const page = await searchImpl({ ...parameters, maxMatches: limit }, root, signal);
  if ('error' in page) return page;
  // Core projects object-valued `result` to the script payload, as for file-read.
  const result = format === 'json'
    ? page
    : page.count
    ? `Found ${page.count} matches for "${page.pattern}"\n${page.matches.join('\n')}`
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
    return { pattern, path: name, matches: lines, count: lines.length };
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

// Standalone callers do not share read receipts with a registered CLI runtime.
const rpcReads = new FileHashStore();

export function runFileReadRpc(
  arguments_: Record<string, unknown>,
  root: string,
  nodeId: string,
): Promise<unknown> {
  if (!nodeId.trim()) throw new Error('runFileReadRpc requires a stable nodeId');
  return fileReadImpl(arguments_, { root, reads: rpcReads }, nodeId.trim());
}
export function runFileWriteRpc(arguments_: Record<string, unknown>, root: string): Promise<unknown> {
  return fileWriteImpl(arguments_, { root, reads: rpcReads });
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
