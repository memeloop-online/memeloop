import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { SQLiteAgentStorage } from '../../storage/sqliteStorage.js';
import { createTerminalReceiptReader, terminalReceiptToBackgroundResult } from '../backgroundResult.js';
import { TerminalSessionManager } from '../sessionManager.js';
import { prepareTerminalSessionStorage, readTerminalSessionReceipt, TerminalOutputPersistenceError, wireTerminalOutputToStorage } from '../sessionStorage.js';
import type { TerminalOutputChunk } from '../types.js';

function outputManager() {
  const listeners = new Set<(chunk: TerminalOutputChunk) => void>();
  return {
    onOutput(listener: (chunk: TerminalOutputChunk) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(chunk: TerminalOutputChunk): void {
      for (const listener of listeners) listener(chunk);
    },
  };
}

describe('terminal session storage boundary', () => {
  let storage: SQLiteAgentStorage | undefined;
  let directory: string | undefined;

  afterEach(() => {
    storage?.close();
    storage = undefined;
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it('drains a slow final append before publishing the receipt, without relying on an observer', async () => {
    directory = mkdtempSync(path.join(tmpdir(), 'memeloop-terminal-'));
    const filename = path.join(directory, 'test.sqlite');
    // Keep the real close/reopen boundary without a separate rollback-journal
    // creation and sync for each schema migration on slow Windows volumes.
    const fixture = new Database(filename);
    try {
      fixture.pragma('journal_mode = WAL');
    } finally {
      fixture.close();
    }
    const db = storage = new SQLiteAgentStorage({ filename });
    const manager = new TerminalSessionManager();
    const original = db.appendLocalEvent.bind(db);
    let writingStderr = false;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => {
      release = resolve;
    });
    const events: string[] = [];
    vi.spyOn(db, 'appendLocalEvent').mockImplementation(async event => {
      events.push(event.eventId);
      if (event.kind === 'message' && event.message.content?.startsWith('[stderr]')) {
        writingStderr = true;
        await blocked;
      }
      return original(event);
    });
    const { sessionId } = await manager.start({
      command: process.execPath,
      args: ['-e', 'console.log("early"); console.error("tail"); process.exitCode = 23'],
      prepare: id => prepareTerminalSessionStorage(db, 'node-1', id),
    });
    try {
      await vi.waitFor(() => {
        expect(writingStderr).toBe(true);
      }, { timeout: 15_000 });
      expect(await readTerminalSessionReceipt(db, sessionId)).toBeUndefined();
      expect(manager.get(sessionId)?.status).toBe('running');
    } finally {
      release();
    }
    const receipt = await manager.waitForCompletion(sessionId);
    expect(receipt).toMatchObject({ exitCode: 23, lastSeq: 2, outputComplete: true });
    expect(events).toEqual([`metadata:create:terminal:${sessionId}`, `${sessionId}-out-1`, `${sessionId}-out-2`, `term-done-${sessionId}`]);
    db.close();
    storage = new SQLiteAgentStorage({ filename });
    expect(await readTerminalSessionReceipt(storage, sessionId)).toEqual(receipt);
    expect(await createTerminalReceiptReader(storage)({ kind: 'terminal', resourceId: sessionId })).toEqual(terminalReceiptToBackgroundResult(receipt));
    expect(await storage.getMessageById(`terminal:${sessionId}`, `${sessionId}-out-2`)).not.toBeNull();
  }, 60_000);

  it('does not start on failed metadata registration or expose a raw database error', async () => {
    const db = storage = new SQLiteAgentStorage();
    const manager = new TerminalSessionManager();
    vi.spyOn(db, 'appendLocalEvent').mockRejectedValue(new Error('private database diagnostic'));
    await expect(manager.start({
      command: process.execPath,
      args: ['--version'],
      prepare: id => prepareTerminalSessionStorage(db, 'local', id),
    })).rejects.toMatchObject({ code: 'TERMINAL_RECEIPT_PERSISTENCE_FAILED', message: expect.not.stringContaining('private') });
    expect(await manager.list()).toEqual([]);
  });

  it.each([
    ['output', 'TERMINAL_OUTPUT_PERSISTENCE_FAILED'],
    ['receipt', 'TERMINAL_RECEIPT_PERSISTENCE_FAILED'],
  ])('reports a redacted %s error without losing the known exit', async (stage, code) => {
    const db = storage = new SQLiteAgentStorage();
    const append = db.appendLocalEvent.bind(db);
    const manager = new TerminalSessionManager();
    vi.spyOn(db, 'appendLocalEvent').mockImplementation(async event => {
      if (stage === 'output' ? event.eventId.endsWith('-out-1') : event.eventId.startsWith('term-done-')) {
        throw new Error('private storage diagnostic');
      }
      return append(event);
    });
    const { sessionId } = await manager.start({
      command: process.execPath,
      args: ['-e', 'console.log("sample");process.exitCode=11'],
      prepare: id => prepareTerminalSessionStorage(db, 'node-1', id),
    });
    await expect(manager.waitForCompletion(sessionId)).rejects.toMatchObject({ code, message: expect.not.stringContaining('private') });
    expect(manager.get(sessionId)).toMatchObject({ exitCode: 11, persistenceError: code });
    const receipt = await readTerminalSessionReceipt(db, sessionId);
    if (stage === 'receipt') expect(receipt).toBeUndefined();
    else expect(receipt).toMatchObject({ outputComplete: false, status: 'exited', exitCode: 11 });
  });

  it('preserves the first chunk and surfaces a second-chunk persistence failure', async () => {
    storage = new SQLiteAgentStorage();
    await prepareTerminalSessionStorage(storage, 'node-test', 's1');

    let messageAppends = 0;
    const append = storage.appendLocalEvent.bind(storage);
    vi.spyOn(storage, 'appendLocalEvent').mockImplementation(async (event) => {
      if (event.kind === 'message') {
        messageAppends += 1;
        if (messageAppends === 2) throw new Error('injected storage write failure');
      }
      return append(event);
    });

    const manager = outputManager();
    const wired = wireTerminalOutputToStorage(storage, 'node-test', 'terminal:s1', 's1', manager);
    manager.emit({ sessionId: 's1', seq: 1, stream: 'stdout', data: 'first', ts: 1_000 });
    manager.emit({ sessionId: 's1', seq: 2, stream: 'stdout', data: 'second', ts: 1_001 });

    await expect(wired.persistQueue).rejects.toMatchObject({
      name: 'TerminalOutputPersistenceError',
      code: 'TERMINAL_OUTPUT_PERSISTENCE_FAILED',
      sessionId: 's1',
      seq: 2,
    });

    const page = await storage.getFullContentMessagePage('terminal:s1', {
      direction: 'forward',
      limit: 10,
      maxBytes: 64 * 1024,
    });
    expect(page.reset).toBe(false);
    if (page.reset) return;
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.content).toBe('[stdout] first');

    // Once the queue is failed, unsubscribing prevents later chunks from
    // creating a misleading successful tail; the original failure remains
    // observable to the caller.
    wired.unsubOutput();
    manager.emit({ sessionId: 's1', seq: 3, stream: 'stdout', data: 'third', ts: 1_002 });
    await expect(wired.persistQueue).rejects.toBeInstanceOf(TerminalOutputPersistenceError);
  });
});
