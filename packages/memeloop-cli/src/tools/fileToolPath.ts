import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

/** Shared lexical boundary of file-* tools and host-authorized artifact imports. */
export function resolveFileToolPath(p: string, root: string): string {
  const rootResolved = path.resolve(root);
  const resolved = path.resolve(rootResolved, p);
  const relative = path.relative(rootResolved, resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('Path escapes base directory');
  }
  return resolved;
}

/** Resolve existing links before using a path, including the last existing
 * parent of a new file. Never treat a dangling link as a missing directory. */
export function workspacePath(input: unknown, root: string, creating = false) {
  if (typeof input !== 'string' || !input.trim() || input.includes('\0')) throw new Error("Missing 'path'");
  const relative = path.relative(root, resolveFileToolPath(input, root));
  if (process.platform === 'win32' && relative.includes(':')) throw new Error('Invalid workspace path');
  const base = realpathSync(root);
  let full = path.join(base, relative);
  if (creating) {
    let parent = full;
    while (!lstatSync(parent, { throwIfNoEntry: false })) {
      if (parent === base || parent === path.dirname(parent)) throw new Error('Missing workspace root');
      parent = path.dirname(parent);
    }
    full = path.join(resolveFileToolPath(realpathSync(parent), base), path.relative(parent, full));
  } else {
    full = resolveFileToolPath(realpathSync(full), base);
  }
  return { full, name: path.relative(base, full).split(path.sep).join('/') || '.' };
}
