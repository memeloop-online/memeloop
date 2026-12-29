import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';

export const MAX_WRITE_BYTES = 16 * 1024 * 1024;

/** Content locator, not a permission or a time-limited read receipt. */
export function fileAnchor(name: string, bytes: Uint8Array): string {
  return formatAnchor(name, createHash('sha256').update(bytes).digest('hex'));
}

export function formatAnchor(name: string, digest: string): string {
  return `${name}#${digest.slice(0, 8).toUpperCase()}`;
}

export function snapshot(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

export interface FileContext {
  root: string;
  signal?: AbortSignal;
  /** Optional sequential-page optimization. An edit never trusts this cache. */
  pages?: Map<string, { identity: string; anchor: string; offset: number; line: number }>;
}
