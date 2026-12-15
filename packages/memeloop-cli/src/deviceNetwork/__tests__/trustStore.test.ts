import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { DeviceCloudCommitFence, TrustedDeviceRecord } from 'memeloop';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FileDeviceTrustStore as PublicFileDeviceTrustStore, getDefaultDeviceTrustStorePath } from '../../index.js';
import type { CliCloudDirectorySnapshotTrustStore } from '../../index.js';
import { resolveWorkerModeConfig } from '../../runtime/workerMode.js';
import { getDefaultDeviceIdentityPath } from '../identity.js';
import { deviceTrustStorePath, FileDeviceTrustStore } from '../trustStore.js';

const temporaryDirectories: string[] = [];

function fence(current: () => boolean, generation = 1): DeviceCloudCommitFence {
  const signal = new AbortController().signal;
  return {
    generation,
    signal,
    isCurrent: current,
    throwIfStale: () => {
      if (!current()) throw new Error('stale generation');
    },
    commitSynchronous: (operation) => {
      if (!current()) return false;
      operation();
      return true;
    },
  };
}

function record(
  peerId: string,
  trustMode: TrustedDeviceRecord['trustMode'],
  accountId?: string,
): TrustedDeviceRecord {
  return {
    peerId,
    publicKeyMultibase: `z-${peerId}`,
    deviceName: peerId,
    platform: 'cli',
    trustMode,
    ...(accountId === undefined ? {} : { accountId }),
    createdAt: 1,
  };
}

describe('FileDeviceTrustStore Cloud snapshot CAS', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    for (const directory of temporaryDirectories.splice(0)) {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('never inherits legacy trust, including after replacing the default identity at the same path', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memeloop-identity-trust-'));
    temporaryDirectories.push(home);
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    const identityPath = getDefaultDeviceIdentityPath();
    const ordinary = resolveWorkerModeConfig({ identityPath });
    const legacy = getDefaultDeviceTrustStorePath();
    expect(legacy).toBe(path.join(home, '.memeloop', 'trusted-devices.json'));
    await new FileDeviceTrustStore(legacy).saveTrustedDevice(record('existing', 'local-pairing'));
    const originalBytes = fs.readFileSync(legacy);
    const custom = resolveWorkerModeConfig({ identityPath: path.join(home, 'custom.json') });
    const paths = [
      deviceTrustStorePath('local', ordinary),
      deviceTrustStorePath('new-local', ordinary),
      deviceTrustStorePath('custom', custom),
      deviceTrustStorePath('replacement', custom),
      deviceTrustStorePath('custom', resolveWorkerModeConfig({ identityPath, mode: 'restricted' })),
      deviceTrustStorePath('custom', resolveWorkerModeConfig({ identityPath, mode: 'quarantine' })),
    ];
    expect(new Set(paths).size).toBe(paths.length);
    for (const filePath of paths) {
      expect(await new FileDeviceTrustStore(filePath).loadTrustedDevices()).toEqual([]);
      await new FileDeviceTrustStore(filePath).saveTrustedDevice(record('isolated', 'local-pairing'));
    }
    expect(await new FileDeviceTrustStore(deviceTrustStorePath('custom', custom)).loadTrustedDevices()).toEqual([record('isolated', 'local-pairing')]);
    expect(deviceTrustStorePath('local')).toBe(deviceTrustStorePath('local', ordinary));
    expect(fs.readFileSync(legacy)).toEqual(originalBytes);
  });

  it('is available from the package public entry with its strict host type', () => {
    const constructor: new(filePath: string) => CliCloudDirectorySnapshotTrustStore = PublicFileDeviceTrustStore;
    expect(constructor).toBe(FileDeviceTrustStore);
    expect(() => new PublicFileDeviceTrustStore('')).toThrow('explicit device trust store path');
  });

  it('persists one fenced snapshot atomically and preserves it across restart', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'memeloop-cloud-trust-'));
    temporaryDirectories.push(directory);
    const filePath = path.join(directory, 'trusted-devices.json');
    const store = new FileDeviceTrustStore(filePath);
    await store.saveTrustedDevice(record('local-peer', 'local-pairing'));
    let current = true;

    const committed = store.commitCloudAccountSnapshot(
      [record('cloud-peer', 'cloud-account', 'account-b')],
      fence(() => current),
    );
    current = false;
    const staleCommit = store.commitCloudAccountSnapshot(
      [record('stale-peer', 'cloud-account', 'account-a')],
      fence(() => current, 0),
    );

    expect(committed?.map(value => value.peerId)).toEqual([
      'cloud-peer',
      'local-peer',
    ]);
    expect(staleCommit).toBeUndefined();
    const restarted = new FileDeviceTrustStore(filePath);
    expect((await restarted.loadTrustedDevices()).map(value => value.peerId)).toEqual([
      'cloud-peer',
      'local-peer',
    ]);
  });
});
