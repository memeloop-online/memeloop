import type Database from 'better-sqlite3';
import type { AttachmentReference } from 'memeloop';
import { createHash } from 'node:crypto';
import { AttachmentFiles, BLOCK_BYTES, HASH_PATTERN, isMissing } from './attachmentFiles.js';
import { type AttachmentImportOptions, importAttachment } from './importAttachment.js';

const MAX_CHUNK_BYTES = 3 * 1024 * 1024;
const MAX_FULL_READ_BYTES = 16 * 1024 * 1024;
interface Chunk { offset: number; size: number; chunkHash: string }

function* legacyBytes(statement: Database.Statement, rowid: number | bigint, size: number): Generator<Buffer> {
  for (let offset = 0; offset < size; offset += BLOCK_BYTES) {
    const { bytes } = statement.get(offset + 1, BLOCK_BYTES, rowid) as { bytes: Buffer };
    if (!Buffer.isBuffer(bytes) || bytes.length !== Math.min(BLOCK_BYTES, size - offset)) throw new Error('attachment_size_mismatch');
    yield bytes;
  }
}

export class SQLiteAttachmentStore {
  private readonly files: AttachmentFiles;

  constructor(
    private readonly database: Database.Database,
    private readonly assertWriter: () => void,
  ) {
    this.files = new AttachmentFiles(database);
  }

  close(): void {
    this.files.close();
  }

  /** Inside the schema transaction: failures retain every v1 BLOB. Already durable files are reusable. */
  migrateAttachmentBlobs(): void {
    this.assertWriter();
    const bodies = this.database.prepare<[], { rowid: number; contentHash: string; size: number; actual: number }>(
      'SELECT rowid, contentHash, size, length(data) AS actual FROM legacy_attachments',
    );
    const read = this.database.prepare('SELECT substr(data, ?, ?) AS bytes FROM legacy_attachments WHERE rowid = ?');
    for (const row of bodies.iterate()) {
      if (!HASH_PATTERN.test(row.contentHash) || row.size !== row.actual) throw new Error('invalid_legacy_attachment');
      this.files.put(legacyBytes(read, row.rowid, row.size), row.size, row.contentHash);
    }
    // better-sqlite3 forbids writes while an iterator is live on this connection.
    // Page only the metadata; legacy payloads still use the bounded reader.
    const chunks = this.database.prepare<[bigint], { rowid: bigint; contentHash: string; offset: bigint; size: bigint }>(`
      SELECT rowid, contentHash, offset, length(data) AS size FROM legacy_attachment_sync_chunks
      WHERE rowid >= ? ORDER BY rowid LIMIT 128
    `).safeIntegers();
    const readChunk = this.database.prepare('SELECT substr(data, ?, ?) AS bytes FROM legacy_attachment_sync_chunks WHERE rowid = ?');
    const insertChunk = this.database.prepare('INSERT INTO attachment_sync_chunks (contentHash, offset, size, chunkHash) VALUES (?, ?, ?, ?)');
    let next = -(2n ** 63n);
    while (next < 2n ** 63n) {
      const page = chunks.all(next);
      if (!page.length) break;
      for (const chunk of page) {
        if (!HASH_PATTERN.test(chunk.contentHash) || chunk.size > MAX_CHUNK_BYTES) throw new Error('invalid_legacy_chunk');
        const size = Number(chunk.size);
        const hash = this.files.put(legacyBytes(readChunk, chunk.rowid, size), size, undefined, true);
        insertChunk.run(chunk.contentHash, chunk.offset, size, hash);
        next = chunk.rowid + 1n;
      }
    }
  }

  copySnapshotFiles(snapshot: Database.Database): void {
    const target = new AttachmentFiles(snapshot);
    for (const { contentHash, size } of snapshot.prepare<[], AttachmentReference>('SELECT contentHash, size FROM attachments').iterate()) {
      target.put(this.files.blocks(contentHash, size), size, contentHash);
    }
    for (const { chunkHash, size } of snapshot.prepare<[], Chunk>('SELECT DISTINCT chunkHash, size FROM attachment_sync_chunks').iterate()) {
      target.put(this.files.blocks(chunkHash, size, undefined, true), size, chunkHash, true);
    }
  }

  async conversationReferencesAttachment(conversationId: string, contentHash: string): Promise<boolean> {
    return this.database.prepare(`
      SELECT 1 FROM conversation_attachment_references
      WHERE conversationId = ? AND contentHash = ? LIMIT 1
    `).get(conversationId, contentHash) !== undefined;
  }

  async getAttachment(contentHash: string): Promise<AttachmentReference | null> {
    const row = this.database.prepare(`
      SELECT contentHash, filename, mimeType, size
      FROM attachments WHERE contentHash = ?
    `).get(contentHash) as AttachmentReference | undefined;
    return row ?? null;
  }

  private publish(reference: AttachmentReference): void {
    this.assertWriter();
    this.database.prepare(`
      INSERT INTO attachments (contentHash, filename, mimeType, size) VALUES (?, ?, ?, ?)
      ON CONFLICT(contentHash) DO UPDATE SET filename = excluded.filename, mimeType = excluded.mimeType, size = excluded.size
    `).run(reference.contentHash, reference.filename, reference.mimeType, reference.size);
  }

  async saveAttachment(reference: AttachmentReference, data: Buffer | Uint8Array): Promise<void> {
    this.assertWriter();
    if (!HASH_PATTERN.test(reference.contentHash)) throw new Error('invalid_attachment_hash');
    if (data.byteLength !== reference.size) throw new Error('attachment_size_mismatch');
    this.files.put([data], reference.size, reference.contentHash);
    this.publish(reference);
  }

  async importAttachmentFromPath(path: string, options: AttachmentImportOptions): Promise<AttachmentReference> {
    const reference = await importAttachment(this.files, path, options, this.assertWriter);
    options.signal?.throwIfAborted();
    this.publish(reference);
    return reference;
  }

  async readAttachmentData(contentHash: string, options?: { signal?: AbortSignal }): Promise<Uint8Array | null> {
    options?.signal?.throwIfAborted();
    const reference = await this.getAttachment(contentHash);
    if (!reference) return null;
    if (reference.size > MAX_FULL_READ_BYTES) throw new Error('attachment_requires_range_read');
    return this.read(reference, 0, reference.size, options?.signal);
  }

  private read(reference: AttachmentReference, offset: number, length: number, signal?: AbortSignal): Uint8Array | null {
    signal?.throwIfAborted();
    const bytes = new Uint8Array(Math.max(0, Math.min(length, reference.size - offset)));
    let written = 0;
    try {
      for (const block of this.files.blocks(reference.contentHash, reference.size, signal, false, offset, length)) {
        bytes.set(block, written);
        written += block.length;
      }
      return bytes;
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async readAttachmentRange(
    contentHash: string,
    offset: number,
    maxBytes: number,
    options?: { signal?: AbortSignal },
  ): Promise<Uint8Array | null> {
    options?.signal?.throwIfAborted();
    if (
      !Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_CHUNK_BYTES
    ) {
      throw new Error('invalid_attachment_range');
    }
    const reference = await this.getAttachment(contentHash);
    return reference ? this.read(reference, offset, maxBytes, options?.signal) : null;
  }

  async stageAttachmentChunk(
    reference: AttachmentReference,
    offset: number,
    data: Uint8Array,
    options?: { signal?: AbortSignal },
  ): Promise<number> {
    options?.signal?.throwIfAborted();
    this.assertWriter();
    if (
      !HASH_PATTERN.test(reference.contentHash) ||
      !Number.isSafeInteger(reference.size) || reference.size < 0 ||
      !Number.isSafeInteger(offset) || offset < 0 || data.byteLength > MAX_CHUNK_BYTES ||
      offset + data.byteLength > reference.size ||
      (data.byteLength === 0 && reference.size !== 0)
    ) {
      throw new Error('invalid_attachment_chunk');
    }
    const discarded: string[] = [];
    const end = this.database.transaction(() => {
      const published = this.database.prepare(`
        SELECT filename, mimeType, size FROM attachments WHERE contentHash = ?
      `).get(reference.contentHash) as Pick<AttachmentReference, 'filename' | 'mimeType' | 'size'> | undefined;
      if (published) {
        if (published.size !== reference.size) throw new Error('attachment_reference_conflict');
        return reference.size;
      }
      this.database.prepare(`
        INSERT OR IGNORE INTO attachment_sync_staging (
          contentHash, filename, mimeType, size, nextOffset
        ) VALUES (?, ?, ?, ?, 0)
      `).run(reference.contentHash, reference.filename, reference.mimeType, reference.size);
      const staging = this.database.prepare(`
        SELECT filename, mimeType, size, nextOffset
        FROM attachment_sync_staging WHERE contentHash = ?
      `).get(reference.contentHash) as Pick<AttachmentReference, 'filename' | 'mimeType' | 'size'> & {
        nextOffset: number;
      };
      if (staging.size !== reference.size) throw new Error('attachment_reference_conflict');
      if (offset < staging.nextOffset) {
        const prior = this.database.prepare(`
          SELECT chunkHash, size FROM attachment_sync_chunks WHERE contentHash = ? AND offset = ?
        `).get(reference.contentHash, offset) as Chunk | undefined;
        if (!prior || prior.size !== data.byteLength || prior.chunkHash !== `sha256:${createHash('sha256').update(data).digest('hex')}`) {
          if (offset !== 0) throw new Error('attachment_chunk_retry_conflict');
          // A new peer may replace an unverified corrupt prefix, never a published body.
          discarded.push(...this.discardChunks(reference.contentHash));
          this.database.prepare('UPDATE attachment_sync_staging SET nextOffset = 0 WHERE contentHash = ?').run(reference.contentHash);
          staging.nextOffset = 0;
        } else {
          return staging.nextOffset;
        }
      }
      if (offset !== staging.nextOffset) throw new Error('attachment_chunk_offset_mismatch');
      const hash = this.files.put([data], data.byteLength, undefined, true);
      this.database.prepare(`
        INSERT INTO attachment_sync_chunks (contentHash, offset, size, chunkHash) VALUES (?, ?, ?, ?)
      `).run(reference.contentHash, offset, data.byteLength, hash);
      const nextOffset = offset + data.byteLength;
      this.database.prepare(`
        UPDATE attachment_sync_staging SET nextOffset = ? WHERE contentHash = ?
      `).run(nextOffset, reference.contentHash);
      return nextOffset;
    }).immediate();
    this.cleanupChunks(discarded);
    return end;
  }

  private discardChunks(contentHash: string): string[] {
    return this.database.prepare('DELETE FROM attachment_sync_chunks WHERE contentHash = ? RETURNING chunkHash')
      .pluck().all(contentHash) as string[];
  }

  private cleanupChunks(hashes: string[]): void {
    if (!hashes.length) return;
    // Delete only after COMMIT: rollbacks and other in-progress syncs may still need these bytes.
    this.database.transaction(() => {
      this.assertWriter();
      const used = this.database.prepare('SELECT 1 FROM attachment_sync_chunks WHERE chunkHash = ? LIMIT 1');
      for (const hash of new Set(hashes)) {
        if (!used.get(hash)) this.files.removeChunk(hash);
      }
    }).immediate();
  }

  async commitStagedAttachment(contentHash: string, options?: { signal?: AbortSignal }): Promise<void> {
    options?.signal?.throwIfAborted();
    this.assertWriter();
    const signal = options?.signal;
    let mismatch = false;
    const discarded = this.database.transaction(() => {
      const published = this.database.prepare('SELECT size FROM attachments WHERE contentHash = ?').get(contentHash) as { size: number } | undefined;
      if (published) {
        if (!this.files.verify(contentHash, published.size, signal)) throw new Error('attachment_hash_mismatch');
      } else {
        const staging = this.database.prepare(`
          SELECT contentHash, filename, mimeType, size, nextOffset
          FROM attachment_sync_staging WHERE contentHash = ?
        `).get(contentHash) as AttachmentReference & { nextOffset: number } | undefined;
        if (!staging || staging.nextOffset !== staging.size) throw new Error('attachment_incomplete');
        const chunks = this.database.prepare<[string], Chunk>(`
          SELECT offset, size, chunkHash FROM attachment_sync_chunks WHERE contentHash = ? ORDER BY offset
        `).iterate(contentHash);
        const writer = this.files.writer();
        try {
          let offset = 0;
          for (const chunk of chunks) {
            if (chunk.offset !== offset) throw new Error('attachment_chunk_gap');
            for (const bytes of this.files.blocks(chunk.chunkHash, chunk.size, signal, true)) writer.write(bytes);
            offset += chunk.size;
          }
          signal?.throwIfAborted();
          writer.publish(staging.size, contentHash);
        } catch (error) {
          signal?.throwIfAborted();
          if (!(error instanceof Error && error.message === 'attachment_hash_mismatch')) throw error;
          // A corrupt unverified prefix must not poison every later retry.
          mismatch = true;
        } finally {
          writer.dispose();
        }
        if (!mismatch) this.publish(staging);
      }
      const hashes = this.discardChunks(contentHash);
      this.database.prepare('DELETE FROM attachment_sync_staging WHERE contentHash = ?').run(contentHash);
      return hashes;
    }).immediate();
    this.cleanupChunks(discarded);
    if (mismatch) throw new Error('attachment_hash_mismatch');
  }

  async verifyAttachment(contentHash: string, options?: { signal?: AbortSignal }): Promise<boolean> {
    options?.signal?.throwIfAborted();
    if (!HASH_PATTERN.test(contentHash)) return false;
    const reference = await this.getAttachment(contentHash);
    if (!reference) return false;
    return this.files.verify(contentHash, reference.size, options?.signal);
  }
}
