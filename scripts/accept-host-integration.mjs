#!/usr/bin/env node

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createControlStoreOrchestrationClient,
  createNamespacedOrchestrationClient,
  createRemoteOrchestrationHandler,
} from '../packages/memeloop/dist/index.js';
import { SQLiteControlStore } from '../packages/memeloop-cli/dist/index.js';
import { createIndexedDatabaseResourceCache, createRemoteOrchestrationClient } from '../packages/memeloop-protocol/dist/index.js';

const { IDBFactory } = createRequire(new URL('../packages/memeloop-protocol/package.json', import.meta.url))('fake-indexeddb');
const query = { apiVersion: 'tests.memeloop.io/v1alpha1', kind: 'HostProbe', namespace: 'acceptance' };
const reference = { ...query, name: 'portable-host' };
const actor = { id: 'controller/host-acceptance', kind: 'controller' };

// Exercise the portable resource protocol in process, with the host (not the
// caller) setting the write scope. No HTTP listener or cluster is required.
async function withHost(filename, check) {
  const store = new SQLiteControlStore({ filename, authorizer: { authorize() {} } });
  try {
    const host = createControlStoreOrchestrationClient(store, actor, { resourceKinds: [query.kind] });
    const scoped = createNamespacedOrchestrationClient(host, {
      namespace: query.namespace,
      allowedResourceKinds: [query.kind],
    });
    return await check(createRemoteOrchestrationClient(createRemoteOrchestrationHandler(scoped)));
  } finally {
    await store.close();
  }
}

const cache = createIndexedDatabaseResourceCache({ indexedDB: new IDBFactory(), databaseName: 'host-acceptance' });
const directory = await mkdtemp(join(tmpdir(), 'memeloop-host-acceptance-'));
const filename = join(directory, 'control.db');
try {
  const created = await withHost(filename, async client => {
    const capabilities = await client.getCapabilities();
    assert.ok(capabilities.operations.includes('watch'));
    assert.deepEqual(capabilities.resourceKinds, [query.kind]);
    const manifest = {
      apiVersion: query.apiVersion,
      kind: query.kind,
      metadata: { name: reference.name, namespace: query.namespace, labels: { suite: 'host-integration' } },
      spec: { value: 'persisted' },
    };
    await assert.rejects(client.apply({
      ...manifest, metadata: { ...manifest.metadata, namespace: 'outside' },
    }), { code: 'FORBIDDEN' });

    // Start at the pre-write revision so the assertion does not race the first poll.
    const { resourceVersion } = await client.list(query);
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]);
    const watch = client.watch(query, { resourceVersion, signal })[Symbol.asyncIterator]();
    let resource;
    try {
      const [event, written] = await Promise.all([watch.next(), client.apply(manifest)]);
      assert.equal(event.done, false);
      assert.equal(event.value.type, 'ADDED');
      assert.equal(event.value.resource.metadata.uid, written.metadata.uid);
      resource = written;
    } finally {
      controller.abort();
      await watch.return();
    }
    await cache.put(resource);
    const cached = await cache.list({ ...query, labels: manifest.metadata.labels });
    assert.equal(cached.items.length, 1);
    return resource;
  });

  assert.equal((await cache.get(reference))?.metadata.uid, created.metadata.uid);
  await withHost(filename, async client => {
    const restored = await client.get(reference);
    assert.equal(restored?.metadata.uid, created.metadata.uid);
    assert.deepEqual(restored.spec, created.spec);
    await client.delete(reference);
    assert.equal(await client.get(reference), null);
  });
  await cache.remove(reference);
  assert.equal((await cache.list(query)).items.length, 0);
  console.log(JSON.stringify({ ok: true, namespaceEnforced: true, watchAndDisconnect: true, offlineCache: true, durableReconnect: true }));
} finally {
  cache.close();
  await rm(directory, { recursive: true, force: true });
}
