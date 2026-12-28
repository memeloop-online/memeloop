import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';

export const MAX_WRITE_BYTES = 16 * 1024 * 1024;
const MAX_AGE_MS = 5 * 60 * 1000;
const MAX_ENTRIES = 1_024;

export function contentVersion(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/** Detect replacement or concurrent modification while reading or staging a write. */
export function snapshot(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

/** A receipt belongs to the registry and conversation that actually saw text.
 * Never grant it from a stat, a search result, or a successful write. */
export class FileHashStore {
  private readonly reads = new Map<string, { version: string; snapshot: string; readAt: number }>();

  record(key: string, version: string, identity: string): void {
    this.reads.delete(key);
    if (this.reads.size >= MAX_ENTRIES) {
      const oldest = this.reads.keys().next().value;
      if (oldest !== undefined) this.reads.delete(oldest);
    }
    this.reads.set(key, { version, snapshot: identity, readAt: Date.now() });
  }

  /** Reuse the digest only for paging an unchanged open file. Mutations always
   * hash the current bytes again, independent of timestamps. */
  versionFor(key: string, identity: string): string | undefined {
    const entry = this.reads.get(key);
    return entry?.snapshot === identity && Date.now() - entry.readAt <= MAX_AGE_MS ? entry.version : undefined;
  }

  require(key: string, version: unknown): void {
    const entry = this.reads.get(key);
    if (!entry || Date.now() - entry.readAt > MAX_AGE_MS) {
      this.reads.delete(key);
      throw new Error('Read content with file-read before editing or overwriting this file.');
    }
    if (version !== entry.version) throw new Error('Pass expectedVersion from the latest file-read content result.');
  }

  forget(key: string): void {
    this.reads.delete(key);
  }
}

export interface FileContext {
  root: string;
  reads: FileHashStore;
  conversationId?: string;
  signal?: AbortSignal;
}

export function readKey(full: string, context: FileContext): string {
  return JSON.stringify([context.conversationId, full]);
}
