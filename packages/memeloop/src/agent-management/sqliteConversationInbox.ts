import { type ConversationInboxBatch, type ConversationInboxDelivery, sameConversationInboxDeliveryIntent } from './conversationInbox.js';
import type { ConversationInboxCoordinatorStore } from './conversationInboxCoordinator.js';

type SqlValue = string | number | null;
export interface ConversationInboxSqliteDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): { run(...parameters: SqlValue[]): unknown; get(...parameters: SqlValue[]): unknown; all(...parameters: SqlValue[]): unknown[] };
}
/** Pass db.transaction(work)() on better-sqlite3, or an equivalent BEGIN IMMEDIATE/COMMIT wrapper. */
export interface ConversationInboxSqliteOptions {
  database: ConversationInboxSqliteDatabase;
  transaction<T>(work: () => T): T;
  /** Host-injected identity; all indexes and queries are scoped to this user. */
  principalId: string;
}

export type SqliteConversationInboxStore = ConversationInboxCoordinatorStore;

export function createSqliteConversationInboxStore(options: ConversationInboxSqliteOptions): SqliteConversationInboxStore {
  const { database, principalId } = options;
  const transaction = <T>(work: () => T): T => options.transaction(work);
  if (!principalId.trim()) throw new Error('conversation_inbox_principal_required');
  database.exec(`
    CREATE TABLE IF NOT EXISTS memeloop_conversation_inbox (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, principal_id TEXT NOT NULL,
      source_id TEXT NOT NULL, delivery_id TEXT NOT NULL, target_id TEXT NOT NULL,
      payload TEXT NOT NULL, batch_id TEXT,
      UNIQUE(principal_id, source_id, delivery_id)
    );
    CREATE INDEX IF NOT EXISTS memeloop_inbox_pending ON memeloop_conversation_inbox(principal_id, target_id, batch_id, sequence);
    CREATE INDEX IF NOT EXISTS memeloop_inbox_recovery ON memeloop_conversation_inbox(principal_id, batch_id, sequence);
    CREATE TABLE IF NOT EXISTS memeloop_conversation_inbox_batches (
      principal_id TEXT NOT NULL, conversation_id TEXT NOT NULL, batch_id TEXT NOT NULL,
      payload TEXT NOT NULL, PRIMARY KEY(principal_id, conversation_id, batch_id)
    );
  `);
  database.exec('CREATE INDEX IF NOT EXISTS memeloop_inbox_wake_recovery ON memeloop_conversation_inbox_batches(principal_id, batch_id)');
  const select = database.prepare('SELECT sequence, payload FROM memeloop_conversation_inbox WHERE principal_id=? AND source_id=? AND delivery_id=?');
  const parse = (row: unknown): ConversationInboxDelivery | undefined => {
    if (!row) return undefined;
    const record = row as { sequence: number; payload: string };
    return { ...JSON.parse(record.payload), sequence: record.sequence } as ConversationInboxDelivery;
  };
  return {
    async listPending({ conversationId, afterSequence = 0, limit = 100 }) {
      if (!Number.isSafeInteger(afterSequence) || afterSequence < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('conversation_inbox_invalid_page');
      const rows = conversationId === undefined
        ? database.prepare('SELECT sequence, payload FROM memeloop_conversation_inbox WHERE principal_id=? AND batch_id IS NULL AND sequence>? ORDER BY sequence LIMIT ?').all(
          principalId,
          afterSequence,
          limit,
        )
        : database.prepare(
          'SELECT sequence, payload FROM memeloop_conversation_inbox WHERE principal_id=? AND target_id=? AND batch_id IS NULL AND sequence>? ORDER BY sequence LIMIT ?',
        ).all(principalId, conversationId, afterSequence, limit);
      return rows.map(row => parse(row)!);
    },
    async listWakeBatches({ afterBatchId = '', limit = 100 }) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('conversation_inbox_invalid_page');
      return database.prepare("SELECT payload FROM memeloop_conversation_inbox_batches WHERE principal_id=? AND batch_id LIKE 'wake:%' AND batch_id>? ORDER BY batch_id LIMIT ?")
        .all(principalId, afterBatchId, limit).map(row => JSON.parse((row as { payload: string }).payload) as ConversationInboxBatch);
    },
    async getDelivery(sourceId, deliveryId) {
      return parse(select.get(principalId, sourceId, deliveryId));
    },
    async appendDeliveryIfAbsent(delivery) {
      return transaction(() => {
        database.prepare(
          'INSERT INTO memeloop_conversation_inbox(principal_id, source_id, delivery_id, target_id, payload) VALUES(?,?,?,?,?) ON CONFLICT(principal_id, source_id, delivery_id) DO NOTHING',
        )
          .run(principalId, delivery.sourceConversationId, delivery.deliveryId, delivery.targetConversationId, JSON.stringify(delivery));
        const stored = parse(select.get(principalId, delivery.sourceConversationId, delivery.deliveryId))!;
        if (!sameConversationInboxDeliveryIntent(stored, delivery)) {
          throw new Error('conversation_inbox_delivery_conflict');
        }
        return stored;
      });
    },
    async freezeBatch(input) {
      return transaction(() => {
        const previous = database.prepare('SELECT payload FROM memeloop_conversation_inbox_batches WHERE principal_id=? AND conversation_id=? AND batch_id=?').get(
          principalId,
          input.conversationId,
          input.batchId,
        ) as { payload: string } | undefined;
        if (previous) return JSON.parse(previous.payload) as ConversationInboxBatch;
        const rows = database.prepare(
          'SELECT sequence, payload FROM memeloop_conversation_inbox WHERE principal_id=? AND target_id=? AND batch_id IS NULL ORDER BY sequence LIMIT ?',
        ).all(principalId, input.conversationId, input.limit);
        const batch: ConversationInboxBatch = { conversationId: input.conversationId, batchId: input.batchId, createdAt: input.createdAt, deliveries: [] };
        for (const row of rows) {
          const delivery = parse(row)!;
          batch.deliveries.push(delivery);
          if (new TextEncoder().encode(JSON.stringify(batch)).byteLength > input.maxBytes) {
            batch.deliveries.pop();
            if (batch.deliveries.length === 0) throw new Error('conversation_inbox_batch_too_large');
            break;
          }
        }
        database.prepare('INSERT INTO memeloop_conversation_inbox_batches(principal_id, conversation_id, batch_id, payload) VALUES(?,?,?,?)').run(
          principalId,
          input.conversationId,
          input.batchId,
          JSON.stringify(batch),
        );
        const claim = database.prepare('UPDATE memeloop_conversation_inbox SET batch_id=? WHERE principal_id=? AND sequence=? AND batch_id IS NULL');
        for (const delivery of batch.deliveries) claim.run(input.batchId, principalId, delivery.sequence);
        return batch;
      });
    },
  };
}
