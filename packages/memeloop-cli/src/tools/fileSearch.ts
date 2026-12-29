import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createZstdDecompress } from 'node:zlib';
import { fileAnchor, MAX_WRITE_BYTES } from './fileSnapshot.js';
import { workspacePath } from './fileToolPath.js';

export const searchLimits = { bytes: 2 * 1024 * 1024, matches: 10_000 } as const;

/** A search may cross a huge tree. Stamp only complete, still-matching lines,
 * with at most one editable file's worth of additional I/O for the whole query. */
export async function searchAnchors(root: string, full: string, rows: string[], signal?: AbortSignal): Promise<string[]> {
  if (!rows.length) return [];
  const directory = (await fs.promises.stat(full)).isDirectory();
  const groups = new Map<string, Map<number, string>>();
  for (const row of rows) {
    const match = /^(?:(.+?):)?([1-9]\d*):(.*)$/u.exec(directory ? row : `.:${row}`);
    if (!match) continue;
    const file = directory ? path.resolve(full, match[1] ?? '.') : full;
    const lines = groups.get(file) ?? new Map<number, string>();
    lines.set(Number(match[2]), match[3]);
    groups.set(file, lines);
  }
  const anchors: string[] = [];
  let remaining = MAX_WRITE_BYTES;
  for (const [target, lines] of groups) {
    signal?.throwIfAborted();
    if (!remaining || anchors.length >= 50) break;
    if (target.toLowerCase().endsWith('.zst')) continue;
    try {
      const { full: file, name } = workspacePath(target, root);
      const stat = await fs.promises.lstat(file);
      if (!stat.isFile() || stat.size > remaining) continue;
      remaining -= stat.size;
      const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const bytes = Buffer.alloc(stat.size);
      try {
        if ((await handle.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length) continue;
      } finally {
        await handle.close();
      }
      let start = 0;
      for (let line = 1; start < bytes.length && lines.size; line++) {
        const lf = bytes.indexOf(10, start);
        const end = lf < 0 ? bytes.length : lf;
        if (lines.has(line)) {
          if (bytes.toString('utf8', start, end).replace(/\r$/u, '') !== lines.get(line)) break;
          lines.delete(line);
        }
        start = end + 1;
      }
      if (!lines.size) anchors.push(fileAnchor(name, bytes));
    } catch {
      // Deleted, unreadable or renamed files still have a useful search hit, not a usable anchor.
      signal?.throwIfAborted();
    }
  }
  return anchors;
}

function limit(value: unknown, name: string, maximum: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${name} must be an integer between 1 and ${maximum}.`);
  }
  return value;
}

export async function searchFiles(
  root: string,
  full: string,
  pattern: string,
  options: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string[]> {
  signal?.throwIfAborted();
  const maxMatches = limit(options.maxMatches, 'maxMatches', searchLimits.matches);
  const maxColumns = limit(options.maxColumns, 'maxColumns', searchLimits.bytes);
  const { include } = options;
  if (include !== undefined && (typeof include !== 'string' || !include.trim() || include.includes('\0'))) {
    throw new Error('include must be a non-empty file glob.');
  }
  if (options.onlyMatching !== undefined && typeof options.onlyMatching !== 'boolean') throw new Error('onlyMatching must be a boolean.');
  const [base, target] = await Promise.all([fs.promises.realpath(root), fs.promises.realpath(full)]);
  const relative = path.relative(base, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('Path escapes base directory');
  const stat = await fs.promises.stat(target);
  if (!stat.isFile() && !stat.isDirectory()) throw new Error('Not a regular file or directory');
  const compressed = stat.isFile() && target.toLowerCase().endsWith('.zst');
  const flags = ['--no-config', '--no-follow', '--line-number', '--no-heading', '--color=never'];
  const fallback = ['-n', '-E', '-I', '--color=never'];
  if (stat.isDirectory()) fallback.push('-r', '--devices=skip');
  if (include) {
    const glob = include.replaceAll('\\', '/').replace(/^\.\//u, '');
    if (stat.isDirectory()) {
      flags.push(`--glob=${glob}`);
      fallback.push(glob.startsWith('!') ? `--exclude=${glob.slice(1)}` : `--include=${glob}`);
    } else {
      // rg does not filter explicit paths or stdin (including decompressed .zst).
      const exclude = glob.startsWith('!');
      const matcher = exclude ? glob.slice(1) : glob;
      const name = matcher.includes('/') ? relative.split(path.sep).join('/') : path.basename(target);
      if (path.posix.matchesGlob(name, matcher.replace(/^\//u, '')) === exclude) return [];
    }
  }
  if (options.onlyMatching) {
    flags.push('--only-matching');
    fallback.push('-o');
  }
  if (maxColumns) flags.push('--max-columns', String(maxColumns), '--max-columns-preview');
  if (maxMatches) flags.push('--line-buffered');
  const operands = ['-e', pattern, '--', compressed ? '-' : stat.isDirectory() ? '.' : target];
  const cwd = stat.isDirectory() ? target : base;
  const source = compressed ? target : undefined;
  try {
    return await collectSearch('rg', [...flags, ...operands], cwd, source, maxMatches, signal);
  } catch (error) {
    signal?.throwIfAborted();
    const failure = error as NodeJS.ErrnoException;
    if (failure.code !== 'ENOENT' || failure.syscall !== 'spawn rg') throw error;
    // Preserve the former grep fallback without rerunning invalid queries or
    // silently discarding options that system grep cannot implement.
    if (maxColumns || (stat.isDirectory() && include && /[/\\]/u.test(include))) {
      throw new Error('Install ripgrep (rg) for maxColumns or a directory-qualified include glob.');
    }
    return collectSearch('grep', [...fallback, ...operands], cwd, source, maxMatches, signal);
  }
}

async function collectSearch(
  command: 'rg' | 'grep',
  flags: string[],
  cwd: string,
  compressedFile: string | undefined,
  maxMatches: number | undefined,
  signal?: AbortSignal,
): Promise<string[]> {
  signal?.throwIfAborted();
  const child = spawn(command, flags, { cwd, windowsHide: true });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  const controller = new AbortController();
  let failure: Error | undefined;
  let complete = false;
  const stop = () => {
    controller.abort();
    child.kill();
  };
  const output: Buffer[] = [];
  const diagnostics: Buffer[] = [];
  let bytes = 0;
  let rows = 0;
  // Count LF bytes before decoding: a multi-byte character may span two stdout chunks.
  const collect = (chunk: Buffer, destination: Buffer[]) => {
    if (complete || failure) return;
    if (destination === output) {
      for (let index = chunk.indexOf(10); index !== -1; index = chunk.indexOf(10, index + 1)) {
        rows++;
        if (rows === maxMatches) {
          chunk = chunk.subarray(0, index + 1);
          complete = true;
          break;
        }
        if (rows > searchLimits.matches) {
          failure = new Error(`Search match count exceeds ${searchLimits.matches} limit.`);
          break;
        }
      }
    }
    bytes += chunk.length;
    if (bytes > searchLimits.bytes) failure = new Error(`Search output exceeds ${searchLimits.bytes} byte limit.`);
    if (!failure) destination.push(chunk);
    if (complete || failure) stop();
  };
  child.stdout.on('data', (chunk: Buffer) => {
    collect(chunk, output);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    collect(chunk, diagnostics);
  });
  const input = compressedFile
    ? pipeline(fs.createReadStream(compressedFile), createZstdDecompress(), child.stdin, { signal: controller.signal }).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        failure = error instanceof Error ? error : new Error(String(error));
        stop();
      }
    })
    : child.stdin.end();
  signal?.addEventListener('abort', stop, { once: true });
  let code: number | null;
  try {
    [code] = await Promise.all([closed, input]);
  } finally {
    controller.abort();
    signal?.removeEventListener('abort', stop);
  }
  signal?.throwIfAborted();
  if (failure) throw failure;
  if (!complete && code !== 0 && code !== 1) throw new Error(`${command} exited ${code}: ${Buffer.concat(diagnostics).toString()}`);
  const text = Buffer.concat(output).toString().replace(/\r?\n$/u, '');
  return text ? text.split(/\r?\n/u) : [];
}
