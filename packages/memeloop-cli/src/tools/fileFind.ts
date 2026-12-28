import { opendir } from 'node:fs/promises';
import path from 'node:path';

import { workspacePath } from './fileToolPath.js';

const maxResults = 200;
const maxDepth = 20;

export async function findFiles(parameters: Record<string, unknown>, root: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { pattern } = parameters;
  if (typeof pattern !== 'string' || !pattern.trim()) return { error: "Missing 'pattern'" };
  const glob = pattern.replaceAll('\\', '/').replace(/^\.\//u, '');
  if (!glob || path.win32.isAbsolute(glob) || glob.split('/').includes('..') || glob.includes('\0')) {
    return { error: 'Expected a relative file glob within the selected directory.' };
  }
  const results: string[] = [];
  const depthLimit = glob.includes('**') ? maxDepth : Math.min(maxDepth, glob.split('/').length - 1);
  // Traverse only real directories. A user glob is a matcher, never an I/O path.
  async function walk(directory: string, prefix: string, depth: number): Promise<void> {
    for await (const entry of await opendir(directory)) {
      signal?.throwIfAborted();
      const name = prefix + entry.name;
      if (entry.isFile() && path.posix.matchesGlob(name, glob)) {
        results.push(name);
      } else if (entry.isDirectory() && depth < depthLimit && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
        await walk(path.join(directory, entry.name), `${name}/`, depth + 1);
      }
      if (results.length >= maxResults) break;
    }
  }
  try {
    const { full } = workspacePath(parameters.path ?? '.', root);
    await walk(full, '', 0);
    if (!results.length) return { result: `No files matching "${pattern}" found` };
    const limit = results.length >= maxResults ? ` (limited to ${maxResults})` : '';
    return { result: `Found ${results.length} files matching "${pattern}"${limit}\n${results.join('\n')}` };
  } catch (error) {
    signal?.throwIfAborted();
    return { error: String(error) };
  }
}
