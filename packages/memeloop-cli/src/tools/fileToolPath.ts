import path from 'node:path';

/** Shared lexical boundary of file.* and host-authorized artifact imports. */
export function resolveFileToolPath(p: string, root: string): string {
  const rootResolved = path.resolve(root);
  const resolved = path.resolve(rootResolved, p);
  const relative = path.relative(rootResolved, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Path escapes base directory');
  }
  return resolved;
}
