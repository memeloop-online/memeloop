import type Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync,
  realpathSync, rmSync, unlinkSync, writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const BLOCK_BYTES = 256 * 1024;
export const HASH_PATTERN = /^sha256:[a-f0-9]{64}$/iu;
export const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

export function* readBlocks(fd: number, size: number, signal?: AbortSignal, start = 0): Generator<Buffer> {
  const buffer = Buffer.allocUnsafe(Math.min(size, BLOCK_BYTES));
  for (let offset = 0; offset < size;) {
    signal?.throwIfAborted();
    const count = readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), start + offset);
    if (!count) throw new Error('attachment_unexpected_eof');
    offset += count;
    yield buffer.subarray(0, count);
  }
}

/** Private sibling of the canonical DB. No path ever comes from a display filename. */
export class AttachmentFiles {
  private root?: string;
  private readonly persistent: boolean;

  constructor(database: Database.Database) {
    this.persistent = !database.memory && !!database.name;
    if (this.persistent) this.root = `${realpathSync(database.name)}.attachments`;
  }

  private directory(create: boolean): string {
    if (!this.root) {
      if (!create) throw Object.assign(new Error('missing_attachment_directory'), { code: 'ENOENT' });
      this.root = mkdtempSync(join(tmpdir(), 'memeloop-attachments-'));
    }
    if (create) mkdirSync(this.root, { recursive: true, mode: 0o700 });
    if (!lstatSync(this.root).isDirectory()) throw new Error('invalid_attachment_directory');
    return this.root;
  }

  private path(hash: string, chunk: boolean): string {
    if (!HASH_PATTERN.test(hash)) throw new Error('invalid_attachment_hash');
    return join(this.directory(false), (chunk ? 'chunk-' : '') + hash.slice(7).toLowerCase());
  }

  *blocks(hash: string, size: number, signal?: AbortSignal, chunk = false, offset = 0, length = size): Generator<Buffer> {
    const path = this.path(hash, chunk);
    if (!lstatSync(path).isFile()) throw new Error('invalid_attachment_file');
    const fd = openSync(path, READ_FLAGS);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size !== size) throw new Error('attachment_size_mismatch');
      yield* readBlocks(fd, Math.max(0, Math.min(length, size - offset)), signal, offset);
    } finally {
      closeSync(fd);
    }
  }

  verify(hash: string, size: number, signal?: AbortSignal, chunk = false): boolean {
    const digest = createHash('sha256');
    try {
      for (const bytes of this.blocks(hash, size, signal, chunk)) digest.update(bytes);
      return `sha256:${digest.digest('hex')}` === hash.toLowerCase();
    } catch (error) {
      signal?.throwIfAborted();
      if (isMissing(error) || (error instanceof Error && error.message === 'attachment_size_mismatch')) return false;
      throw error;
    }
  }

  /** The temporary inode is private until complete. A race or retry can never overwrite a published object. */
  writer() {
    const directory = this.directory(true);
    const temporary = join(directory, `.${randomUUID()}.tmp`);
    const fd = openSync(temporary, 'wx', 0o600);
    const digest = createHash('sha256');
    let written = 0;
    let closed = false;
    return {
      write(bytes: Uint8Array) {
        for (let offset = 0; offset < bytes.length;) {
          const n = writeSync(fd, bytes, offset, Math.min(BLOCK_BYTES, bytes.length - offset));
          if (!n) throw new Error('attachment_short_write');
          digest.update(bytes.subarray(offset, offset + n));
          offset += n;
          written += n;
        }
      },
      publish: (size: number, expected?: string, chunk = false): string => {
        const hash = `sha256:${digest.digest('hex')}`;
        if (size !== written) throw new Error('attachment_size_mismatch');
        if (expected !== undefined && hash !== expected.toLowerCase()) throw new Error('attachment_hash_mismatch');
        fsyncSync(fd);
        closeSync(fd);
        closed = true;
        const path = this.path(hash, chunk);
        try {
          linkSync(temporary, path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          if (!this.verify(hash, size, undefined, chunk)) throw new Error('attachment_hash_mismatch');
        }
        if (process.platform !== 'win32') {
          const directoryDescriptor = openSync(directory, 'r');
          try {
            fsyncSync(directoryDescriptor);
          } finally {
            closeSync(directoryDescriptor);
          }
        }
        return hash;
      },
      dispose() {
        if (!closed) closeSync(fd);
        unlinkSync(temporary);
      },
    };
  }

  put(blocks: Iterable<Uint8Array>, size: number, expected?: string, chunk = false): string {
    const writer = this.writer();
    try {
      for (const block of blocks) writer.write(block);
      return writer.publish(size, expected, chunk);
    } finally {
      writer.dispose();
    }
  }

  removeChunk(hash: string): void {
    try { unlinkSync(this.path(hash, true)); } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  close(): void {
    if (!this.persistent && this.root) rmSync(this.root, { recursive: true, force: true });
  }
}
