import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import {
  closeSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, statSync,
  symlinkSync, truncateSync, writeFileSync, writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializeCanonicalSchema, SQLITE_SCHEMA_VERSION } from '../sqliteSchema.js';
import { SQLiteAgentStorage } from '../sqliteStorage.js';

let directory: string;
let filename: string;
let storage: SQLiteAgentStorage | undefined;
const hash = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const reference = (bytes: Uint8Array) => ({
  contentHash: hash(bytes), size: bytes.length, filename: 'note.bin', mimeType: 'application/octet-stream',
});

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'cli-attachment-files-'));
  filename = join(directory, 'agent.sqlite');
});

afterEach(() => {
  storage?.close();
  storage = undefined;
  rmSync(directory, { recursive: true, force: true });
});

function legacyDatabase() {
  const db = new Database(filename);
  db.transaction(() => {
    initializeCanonicalSchema(db, { rebuildAllTimelineOrdinalsV2() {}, rebuildTimelineProjectionV2() {} });
    db.exec(`
      DROP TABLE attachment_sync_chunks;
      CREATE TABLE attachment_sync_chunks (
        contentHash TEXT NOT NULL, offset INTEGER NOT NULL, data BLOB NOT NULL,
        PRIMARY KEY (contentHash, offset),
        FOREIGN KEY (contentHash) REFERENCES attachment_sync_staging(contentHash) ON DELETE CASCADE
      );
      ALTER TABLE attachments ADD COLUMN data BLOB NOT NULL;
      PRAGMA user_version = 1;
    `);
  })();
  return db;
}

it('rolls back v1 on a bad body, reuses verified objects on retry and resumes staged bytes across snapshot and reopen', async () => {
  const bytes = Buffer.alloc(900_001, 37);
  const staged = Buffer.from('partial transfer');
  const ref = reference(staged);
  const db = legacyDatabase();
  const insert = db.prepare("INSERT INTO attachments VALUES (?, 'old.bin', 'application/octet-stream', ?, ?)");
  insert.run(hash(bytes), bytes.length, bytes);
  insert.run(hash(Buffer.from('ok')), 2, Buffer.from('no'));
  db.prepare("INSERT INTO conversation_attachment_references VALUES ('c', ?, 'm')").run(hash(bytes));
  db.prepare('INSERT INTO attachment_sync_staging VALUES (?, ?, ?, ?, 4)').run(ref.contentHash, ref.filename, ref.mimeType, ref.size);
  db.prepare('INSERT INTO attachment_sync_chunks VALUES (?, 0, ?)').run(ref.contentHash, staged.subarray(0, 4));
  db.close();

  expect(() => new SQLiteAgentStorage({ filename })).toThrow('attachment_hash_mismatch');
  const retry = new Database(filename);
  expect(retry.pragma('user_version', { simple: true })).toBe(1);
  expect(retry.prepare('SELECT length(data) FROM attachments WHERE contentHash = ?').pluck().get(hash(bytes))).toBe(bytes.length);
  retry.prepare('UPDATE attachments SET data = ? WHERE contentHash = ?').run(Buffer.from('ok'), hash(Buffer.from('ok')));
  retry.close();

  storage = new SQLiteAgentStorage({ filename });
  expect(await storage.verifyAttachment(hash(bytes))).toBe(true);
  expect(await storage.conversationReferencesAttachment('c', hash(bytes))).toBe(true);
  expect(await storage.conversationReferencesAttachment('other', hash(bytes))).toBe(false);
  const migrated = new Database(filename, { readonly: true });
  expect(migrated.pragma('user_version', { simple: true })).toBe(SQLITE_SCHEMA_VERSION);
  for (const table of ['attachments', 'attachment_sync_chunks']) {
    expect(migrated.prepare(`SELECT name FROM pragma_table_info('${table}') WHERE type='BLOB' OR name='data'`).all()).toEqual([]);
  }
  migrated.close();
  const snapshot = join(directory, 'snapshot.db');
  await storage.createSnapshot(snapshot);
  expect(await storage.stageAttachmentChunk(ref, 4, staged.subarray(4))).toBe(ref.size);
  await storage.commitStagedAttachment(ref.contentHash);
  expect(readdirSync(`${filename}.attachments`).some(name => name.startsWith('chunk-'))).toBe(false);
  storage.close();
  storage = new SQLiteAgentStorage({ filename });
  expect(await storage.verifyAttachment(ref.contentHash)).toBe(true);
  storage.close();
  storage = new SQLiteAgentStorage({ filename: snapshot });
  expect(await storage.verifyAttachment(hash(bytes))).toBe(true);
  expect(await storage.stageAttachmentChunk(ref, 0, staged.subarray(0, 4))).toBe(4);
  await storage.stageAttachmentChunk(ref, 4, staged.subarray(4));
  await storage.commitStagedAttachment(ref.contentHash);
  expect(await storage.verifyAttachment(ref.contentHash)).toBe(true);
});

it('imports from the granted file root, deduplicates content, does not authorize a conversation, and bounds reads', async () => {
  storage = new SQLiteAgentStorage({ filename });
  const fileBaseDir = join(directory, 'project');
  mkdirSync(fileBaseDir);
  const path = join(fileBaseDir, 'report.dat');
  const size = 17 * 1024 * 1024 + 3;
  const fd = openSync(path, 'wx');
  writeSync(fd, Buffer.from('end'), 0, 3, size - 3);
  closeSync(fd);
  const ref = await storage.importAttachmentFromPath('report.dat', { fileBaseDir });
  expect(ref).toEqual({ filename: 'report.dat', mimeType: 'application/octet-stream', size, contentHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u) });
  const alias = await storage.importAttachmentFromPath(path, { fileBaseDir, filename: 'other.pdf', mimeType: 'application/pdf' });
  expect(alias).toEqual({ ...ref, filename: 'other.pdf', mimeType: 'application/pdf' });
  expect(await storage.conversationReferencesAttachment('c', ref.contentHash)).toBe(false);
  expect(readdirSync(`${filename}.attachments`)).toEqual([ref.contentHash.slice(7)]);
  expect(statSync(filename).size).toBeLessThan(1024 * 1024);
  expect(await storage.verifyAttachment(ref.contentHash)).toBe(true);
  expect(await storage.readAttachmentRange(ref.contentHash, size - 3, 10)).toEqual(new Uint8Array(Buffer.from('end')));
  expect(await storage.readAttachmentRange(ref.contentHash, size, 1)).toEqual(new Uint8Array());
  await expect(storage.readAttachmentRange(ref.contentHash, 0, 3 * 1024 * 1024 + 1)).rejects.toThrow('invalid_attachment_range');
  await expect(storage.readAttachmentData(ref.contentHash)).rejects.toThrow('attachment_requires_range_read');
  truncateSync(path, 0);
  const empty = await storage.importAttachmentFromPath(path, { fileBaseDir });
  expect(empty.contentHash).toBe(hash(Buffer.alloc(0)));
  expect(await storage.verifyAttachment(empty.contentHash)).toBe(true);
  expect(await storage.readAttachmentData(empty.contentHash)).toEqual(new Uint8Array());
});

it('rejects path escapes, links, directories, alternate display paths, changes and cancellation without publishing', async () => {
  storage = new SQLiteAgentStorage({ filename });
  const fileBaseDir = join(directory, 'project');
  const outside = join(directory, 'outside');
  mkdirSync(fileBaseDir);
  mkdirSync(outside);
  writeFileSync(join(outside, 'private'), 'outside');
  symlinkSync(outside, join(fileBaseDir, 'alias'), 'junction');
  linkSync(join(outside, 'private'), join(fileBaseDir, 'hardlink'));
  const source = join(fileBaseDir, 'source');
  writeFileSync(source, Buffer.alloc(1024 * 1024));
  for (const path of ['../outside/private', join(outside, 'private'), 'alias/private', 'hardlink', '.']) {
    await expect(storage.importAttachmentFromPath(path, { fileBaseDir })).rejects.toThrow();
  }
  await expect(storage.importAttachmentFromPath(source, { fileBaseDir, filename: '../private' })).rejects.toThrow('invalid_attachment_metadata');
  const controller = new AbortController();
  const interrupted = storage.importAttachmentFromPath(source, { fileBaseDir, signal: controller.signal });
  controller.abort();
  await expect(interrupted).rejects.toThrow();
  const changed = storage.importAttachmentFromPath(source, { fileBaseDir });
  truncateSync(source, 1);
  await expect(changed).rejects.toThrow(/attachment_(unexpected_eof|source_changed)/u);
  expect(readdirSync(`${filename}.attachments`)).toEqual([]);
  expect(await storage.getAttachment(hash(Buffer.alloc(1024 * 1024)))).toBeNull();
});
