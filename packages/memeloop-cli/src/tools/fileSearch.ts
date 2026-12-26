import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createZstdDecompress } from 'node:zlib';

export const searchLimits = { bytes: 2 * 1024 * 1024, matches: 10_000 } as const;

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
  include?: string,
): Promise<string[]> {
  signal?.throwIfAborted();
  const maxMatches = limit(options.maxMatches, 'maxMatches', searchLimits.matches);
  const maxColumns = limit(options.maxColumns, 'maxColumns', searchLimits.bytes);
  if (options.onlyMatching !== undefined && typeof options.onlyMatching !== 'boolean') throw new Error('onlyMatching must be a boolean.');
  const [base, target] = await Promise.all([fs.promises.realpath(root), fs.promises.realpath(full)]);
  const relative = path.relative(base, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('Path escapes base directory');
  const stat = await fs.promises.stat(target);
  if (!stat.isFile() && !stat.isDirectory()) throw new Error('Not a regular file or directory');
  const compressed = stat.isFile() && target.toLowerCase().endsWith('.zst');
  const flags = ['--no-config', '--no-follow', '--line-number', '--no-heading', '--color=never'];
  if (include) flags.push(`--glob=${include}`);
  if (options.onlyMatching) flags.push('--only-matching');
  if (maxColumns) flags.push('--max-columns', String(maxColumns), '--max-columns-preview');
  if (maxMatches) flags.push('--line-buffered');
  flags.push('-e', pattern, '--', compressed ? '-' : stat.isDirectory() ? '.' : target);
  signal?.throwIfAborted();
  const child = spawn('rg', flags, { cwd: stat.isDirectory() ? target : base, windowsHide: true });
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
  const input = compressed
    ? pipeline(fs.createReadStream(target), createZstdDecompress(), child.stdin, { signal: controller.signal }).catch((error: unknown) => {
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
    signal?.removeEventListener('abort', stop);
  }
  signal?.throwIfAborted();
  if (failure) throw failure;
  if (!complete && code !== 0 && code !== 1) throw new Error(`rg exited ${code}: ${Buffer.concat(diagnostics).toString()}`);
  const text = Buffer.concat(output).toString().replace(/\r?\n$/u, '');
  return text ? text.split(/\r?\n/u) : [];
}
