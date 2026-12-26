import type { BackgroundLedger, BackgroundTaskStore } from './backgroundTasks.js';

interface SqliteDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): {
    get(...parameters: (string | number)[]): unknown;
    all(...parameters: (string | number)[]): unknown[];
  };
}

export interface BackgroundTaskSqliteOptions {
  /** Run work on the host's connection; resolve only after commit, roll back on throw. */
  transaction<T>(mode: 'read' | 'write', work: (database: SqliteDatabase) => T): T | Promise<T>;
}

// This local-only table is part of the CLI's strict schema and writer fencing.
// Keep one independent key per conversation, outside the synced event stream.
const prefix = 'memeloop:background:';

function initialize(database: SqliteDatabase): boolean {
  database.exec(`
    CREATE TABLE IF NOT EXISTS local_conversation_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);
  // Desktop discards volatile previews by deleting the instance itself. CLI
  // instances use a different primary key and are not conversation parents.
  if (database.prepare("SELECT 1 FROM pragma_table_info('agent_instances') WHERE name = 'id'").get()) {
    database.exec(`
      CREATE TRIGGER IF NOT EXISTS memeloop_background_discard
      AFTER DELETE ON agent_instances
      BEGIN
        DELETE FROM local_conversation_settings WHERE key = '${prefix}' || OLD.id;
      END
    `);
  }
  const lifecycle = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_metadata_fields'").get();
  if (!lifecycle) return false;

  // A terminal marker may arrive as either an insert or an update (including
  // remote replay). Erase the payload in that same transaction, never on trash.
  for (const operation of ['INSERT', 'UPDATE']) {
    database.exec(`
      CREATE TRIGGER IF NOT EXISTS memeloop_background_purge_${operation}
      AFTER ${operation} ON conversation_metadata_fields
      WHEN NEW.field = 'lifecycle' AND json_extract(NEW.valueJson, '$.state') = 'purged'
      BEGIN
        DELETE FROM local_conversation_settings WHERE key = '${prefix}' || NEW.conversationId;
      END
    `);
  }
  return true;
}

export function createSqliteBackgroundTaskStore(options: BackgroundTaskSqliteOptions): BackgroundTaskStore {
  let hasLifecycle: boolean | undefined;
  async function run<T>(mode: 'read' | 'write', work: (database: SqliteDatabase, lifecycle: boolean) => T): Promise<T> {
    // Only remember successful initialization. A failed first CAS rolls back DDL too.
    const result = await options.transaction(hasLifecycle === undefined ? 'write' : mode, database => {
      const lifecycle = hasLifecycle ?? initialize(database);
      return { lifecycle, value: work(database, lifecycle) };
    });
    hasLifecycle = result.lifecycle;
    return result.value;
  }

  return {
    listConversationIds() {
      return run('read', database => {
        const rows = database.prepare('SELECT key FROM local_conversation_settings WHERE key GLOB ? ORDER BY key').all(`${prefix}*`) as { key: string }[];
        return rows.map(row => row.key.slice(prefix.length));
      });
    },
    load(conversationId) {
      return run('read', database => {
        const row = database.prepare('SELECT value FROM local_conversation_settings WHERE key = ?').get(prefix + conversationId) as { value: string } | undefined;
        if (!row) return undefined;
        const ledger = JSON.parse(row.value) as BackgroundLedger;
        if (ledger.conversationId !== conversationId || !Number.isSafeInteger(ledger.version) || ledger.version < 1 || !Array.isArray(ledger.tasks)) {
          throw new Error('invalid_background_ledger');
        }
        return ledger;
      });
    },
    async commit(ledgers) {
      if (!ledgers.length) return;
      const ids = new Set<string>();
      const rows = ledgers.map(ledger => {
        const { conversationId, version } = ledger;
        if (ids.has(conversationId) || !Number.isSafeInteger(version) || version < 1) throw new Error('background_version_conflict');
        ids.add(conversationId);
        return { conversationId, version, value: JSON.stringify(ledger) };
      });
      await run('write', (database, lifecycle) => {
        const purged = lifecycle && database.prepare(`
          SELECT 1 FROM conversation_metadata_fields WHERE conversationId = ?
            AND field = 'lifecycle' AND json_extract(valueJson, '$.state') = 'purged'
        `);
        const insert = database.prepare('INSERT INTO local_conversation_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING RETURNING 1');
        const update = database.prepare(`
          UPDATE local_conversation_settings SET value = ?
          WHERE key = ? AND json_extract(value, '$.version') = ? RETURNING 1
        `);
        for (const { conversationId, version, value } of rows) {
          if (purged && purged.get(conversationId)) throw new Error('conversation_purged');
          const key = prefix + conversationId;
          const changed = version === 1 ? insert.get(key, value) : update.get(value, key, version - 1);
          if (!changed) throw new Error('background_version_conflict');
        }
      });
    },
  };
}
