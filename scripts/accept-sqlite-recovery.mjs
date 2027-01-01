#!/usr/bin/env node

import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

const actor = { id: 'controller/recovery-writer', kind: 'controller' };
const conversation = 'recovery-test';
const key = 'quality-gate:1:attempt';
const value = { text: 'acknowledged-before-kill' };

async function open(filename) {
  const [{ createControlStoreLoopCheckpointStore }, { SQLiteControlStore }] = await Promise.all([
    import('../packages/memeloop/dist/index.js'),
    import('../packages/memeloop-cli/dist/index.js'),
  ]);
  const store = new SQLiteControlStore({ filename, authorizer: { authorize() {} } });
  return { store, checkpoints: createControlStoreLoopCheckpointStore(store, actor) };
}

async function crashWriter(filename) {
  const child = fork(new URL(import.meta.url), ['--writer', filename], { windowsHide: true });
  const closed = new Promise(resolve => child.once('close', (_, signal) => resolve(signal)));
  let timeout;
  let exitSignal;
  try {
    await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('Checkpoint writer did not acknowledge in time')), 10_000);
      child.once('error', reject);
      child.once('close', () => reject(new Error('Checkpoint writer exited before acknowledgement')));
      child.once('message', message => {
        if (message === 'committed') resolve();
        else reject(new Error('Unexpected checkpoint acknowledgement'));
      });
    });
  } finally {
    clearTimeout(timeout);
    child.kill('SIGKILL');
    exitSignal = await closed;
  }
  assert.equal(exitSignal, 'SIGKILL', 'writer must not shut down gracefully');
}

async function acceptRecovery() {
  const targetRtoMs = Number(process.env.MEMELOOP_ACCEPTANCE_RTO_TARGET_MS ?? 5_000);
  assert.ok(Number.isSafeInteger(targetRtoMs) && targetRtoMs > 0, 'MEMELOOP_ACCEPTANCE_RTO_TARGET_MS must be a positive integer');
  const directory = await mkdtemp(join(tmpdir(), 'memeloop-recovery-'));
  const filename = join(directory, 'control.db');
  try {
    await crashWriter(filename);
    const started = performance.now();
    const { store, checkpoints } = await open(filename);
    try {
      const recovered = await checkpoints.loadCheckpoint(conversation, key);
      const observedRtoMs = Math.round(performance.now() - started);
      assert.deepEqual(recovered, value, 'acknowledged checkpoint lost after SIGKILL');
      assert.ok(observedRtoMs <= targetRtoMs, `SQLite recovery took ${observedRtoMs}ms (target ${targetRtoMs}ms)`);
      console.log(JSON.stringify({ ok: true, observedRpoWrites: 0, observedRtoMs, targetRtoMs, fault: 'SIGKILL after commit' }));
    } finally {
      await store.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[2] === '--writer' && process.send) {
  const { checkpoints } = await open(process.argv[3]);
  await checkpoints.saveCheckpoint(conversation, key, value);
  process.send('committed');
  // Keep the database open until the parent kills this disposable writer.
  setTimeout(() => process.exit(1), 15_000);
} else {
  await acceptRecovery();
}
