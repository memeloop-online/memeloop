import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DaemonOfflineError, type DaemonStatus } from '../../deviceNetwork/daemonControl.js';
import { ensureRemoteNode, resolveRemoteFileBase } from '../ensure.js';

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  unref = vi.fn();
}

const mocks = vi.hoisted(() => ({
  probe: vi.fn<(identity: string) => Promise<DaemonStatus>>(),
  endpoint: vi.fn<(identity: string, create: boolean) => string>(),
  acquire: vi.fn(),
  release: vi.fn(),
  spawn: vi.fn<(executable: string, args: string[], options: { cwd: string; detached: boolean; stdio: [string, number, number] }) => FakeChild>(),
  delay: vi.fn<(milliseconds: number) => Promise<void>>(),
}));

vi.mock('../../deviceNetwork/daemonControl.js', () => ({
  DaemonOfflineError: class extends Error {},
  getDaemonStatus: mocks.probe,
  controlEndpoint: mocks.endpoint,
}));
vi.mock('../../deviceNetwork/daemonControlServer.js', () => ({ acquireDaemonLock: mocks.acquire }));
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('node:timers/promises', () => ({ setTimeout: mocks.delay }));

describe('ensureRemoteNode', () => {
  let root: string;
  let identity: string;
  let database: string;
  let status: DaemonStatus;
  let child: FakeChild;

  beforeEach(() => {
    vi.resetAllMocks();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'memeloop-ensure-'));
    identity = path.join(root, 'device-identity.json');
    status = {
      peerId: 'paired-peer',
      dataDir: path.join(root, 'node'),
      fileBaseDir: path.join(root, 'workspace'),
      multiaddrs: ['/ip4/127.0.0.1/tcp/4001/ws/p2p/paired-peer'],
    };
    database = path.join(status.dataDir, 'memeloop.db');
    child = new FakeChild();
    mocks.endpoint.mockReturnValue(path.join(root, 'control.sock'));
    mocks.acquire.mockReturnValue({ close: mocks.release });
    mocks.probe.mockRejectedValue(new DaemonOfflineError());
    mocks.spawn.mockImplementation(() => {
      queueMicrotask(() => child.emit('spawn'));
      return child;
    });
    // Advance only the startup deadline, without scheduling real poll timers.
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    mocks.delay.mockImplementation(async milliseconds => {
      now += milliseconds;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function prepareRecovery() {
    fs.writeFileSync(identity, JSON.stringify({ peerId: status.peerId }));
    fs.mkdirSync(status.dataDir);
    fs.writeFileSync(database, 'existing database');
  }

  function expectNoLaunch() {
    expect(mocks.endpoint).not.toHaveBeenCalled();
    expect(mocks.acquire).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  }

  it('reuses an online daemon without reading or writing local recovery files', async () => {
    mocks.probe.mockResolvedValue(status);
    await expect(ensureRemoteNode(identity)).resolves.toEqual(status);
    await expect(ensureRemoteNode(identity, status.peerId)).resolves.toEqual(status);
    expect(mocks.probe.mock.calls).toEqual([[identity], [identity]]);
    expectNoLaunch();
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('does not treat another live identity or a control failure as offline', async () => {
    mocks.probe.mockResolvedValueOnce(status).mockResolvedValueOnce(status).mockRejectedValueOnce(new Error('permission denied'));
    await expect(ensureRemoteNode(identity, 'other')).rejects.toThrow('ssh_device_identity_mismatch');
    await expect(ensureRemoteNode(identity, '')).rejects.toThrow('ssh_device_identity_mismatch');
    await expect(ensureRemoteNode(identity)).rejects.toThrow('permission denied');
    expectNoLaunch();
  });

  it('rejects a missing or different recovery identity before opening storage', async () => {
    await expect(ensureRemoteNode(identity, status.peerId)).rejects.toThrow();
    expect(fs.existsSync(identity)).toBe(false);
    fs.writeFileSync(identity, JSON.stringify({ peerId: 'other' }));
    await expect(ensureRemoteNode(identity, status.peerId)).rejects.toThrow('ssh_device_identity_mismatch');
    expectNoLaunch();
    expect(fs.existsSync(status.dataDir)).toBe(false);
  });

  it('never creates a replacement database for recovery or accepts a directory as the database', async () => {
    fs.writeFileSync(identity, JSON.stringify({ peerId: status.peerId }));
    await expect(ensureRemoteNode(identity, status.peerId)).rejects.toThrow();
    expect(fs.existsSync(status.dataDir)).toBe(false);
    fs.mkdirSync(database, { recursive: true });
    await expect(ensureRemoteNode(identity, status.peerId)).rejects.toThrow('ssh_node_data_missing');
    expectNoLaunch();
  });

  it('probes again under the launch lock and reuses the concurrent winner', async () => {
    prepareRecovery();
    mocks.probe.mockRejectedValueOnce(new DaemonOfflineError()).mockImplementationOnce(async () => {
      expect(mocks.acquire).toHaveBeenCalledWith(`${path.join(root, 'control.sock')}.launch`, 95_000);
      expect(mocks.release).not.toHaveBeenCalled();
      return status;
    });
    await expect(ensureRemoteNode(identity, status.peerId)).resolves.toEqual(status);
    expect(mocks.endpoint).toHaveBeenCalledWith(identity, true);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it('rejects an unexpected winner and releases the lock without spawning', async () => {
    prepareRecovery();
    mocks.probe.mockRejectedValueOnce(new DaemonOfflineError()).mockResolvedValueOnce({ ...status, peerId: 'other' });
    await expect(ensureRemoteNode(identity, status.peerId)).rejects.toThrow('ssh_device_identity_mismatch');
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it('starts a detached daemon with a separate workspace and holds the lock until ready', async () => {
    mocks.probe.mockImplementation(async () => {
      expect(mocks.release).not.toHaveBeenCalled();
      if (mocks.delay.mock.calls.length < 2) throw new DaemonOfflineError();
      return status;
    });
    await expect(ensureRemoteNode(identity)).resolves.toEqual(status);
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    const [executable, args, options] = mocks.spawn.mock.calls[0];
    expect(executable).toBe(process.execPath);
    expect(args).toEqual([path.resolve(process.argv[1]), 'start', '--identity', identity, '--data-dir', status.dataDir, '--file-base-dir', status.fileBaseDir]);
    expect(fs.statSync(status.fileBaseDir).isDirectory()).toBe(true);
    expect(options).toMatchObject({ cwd: status.dataDir, detached: true, stdio: ['ignore', expect.any(Number), expect.any(Number)] });
    expect(options.stdio[1]).toBe(options.stdio[2]);
    expect(fs.existsSync(path.join(status.dataDir, 'daemon.log'))).toBe(true);
    expect(child.unref).toHaveBeenCalledTimes(1);
    expect(mocks.delay).toHaveBeenCalledTimes(2);
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it('resolves configured workspace paths against the data directory, including for a restored daemon', async () => {
    prepareRecovery();
    const config = path.join(root, 'custom.yaml');
    fs.writeFileSync(config, 'fileBaseDir: ../shared work\n');
    const configured = path.join(root, 'shared work');
    expect(resolveRemoteFileBase(status.dataDir, config)).toBe(configured);
    fs.copyFileSync(config, path.join(status.dataDir, 'memeloop-cli.yaml'));
    const restored = { ...status, fileBaseDir: configured };
    mocks.probe.mockRejectedValueOnce(new DaemonOfflineError()).mockRejectedValueOnce(new DaemonOfflineError()).mockResolvedValueOnce(restored);
    await expect(ensureRemoteNode(identity, status.peerId)).resolves.toEqual(restored);
    expect(mocks.spawn.mock.calls[0][1].slice(-2)).toEqual(['--file-base-dir', configured]);
    expect(fs.existsSync(status.fileBaseDir)).toBe(false);
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it('rechecks the recovered peer after spawning and releases the lock on mismatch', async () => {
    prepareRecovery();
    mocks.probe.mockRejectedValueOnce(new DaemonOfflineError()).mockRejectedValueOnce(new DaemonOfflineError())
      .mockResolvedValueOnce({ ...status, peerId: 'other' });
    await expect(ensureRemoteNode(identity, status.peerId)).rejects.toThrow('ssh_device_identity_mismatch');
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(database, 'utf8')).toBe('existing database');
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it('releases the lock immediately if the child cannot spawn', async () => {
    mocks.spawn.mockImplementationOnce(() => {
      queueMicrotask(() => child.emit('error', new Error('spawn failed')));
      return child;
    });
    await expect(ensureRemoteNode(identity)).rejects.toThrow('spawn failed');
    expect(mocks.delay).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it.each([
    { exitCode: 0, signalCode: null },
    { exitCode: 1, signalCode: null },
    { exitCode: null, signalCode: 'SIGTERM' },
  ])('stops polling after child termination: $exitCode / $signalCode', async termination => {
    Object.assign(child, termination);
    await expect(ensureRemoteNode(identity)).rejects.toThrow(/stopped during startup/i);
    expect(mocks.delay).toHaveBeenCalledTimes(1);
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it('accepts the ready winner even if the child launched by this caller has exited', async () => {
    child.exitCode = 1;
    mocks.probe.mockRejectedValueOnce(new DaemonOfflineError()).mockRejectedValueOnce(new DaemonOfflineError()).mockResolvedValueOnce(status);
    await expect(ensureRemoteNode(identity)).resolves.toEqual(status);
    expect(mocks.delay).toHaveBeenCalledTimes(1);
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it('times out a live but never-ready child without starting a second one', async () => {
    await expect(ensureRemoteNode(identity)).rejects.toThrow(/timed out/i);
    expect(mocks.delay).toHaveBeenCalledTimes(300);
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });
});
