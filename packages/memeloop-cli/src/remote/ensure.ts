import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, constants, mkdirSync, openSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getDefaultConfigPath, loadRawConfig } from '../config.js';
import { controlEndpoint, DaemonOfflineError, type DaemonStatus, getDaemonStatus } from '../deviceNetwork/daemonControl.js';
import { acquireDaemonLock } from '../deviceNetwork/daemonControlServer.js';

async function probe(identityPath: string, peer?: string) {
  try {
    const status = await getDaemonStatus(identityPath);
    if (peer !== undefined && status.peerId !== peer) throw new Error('ssh_device_identity_mismatch');
    return status;
  } catch (error) {
    if (error instanceof DaemonOfflineError) return undefined;
    throw error;
  }
}

/** One login can outlive many SSH connections. The daemon owns the exclusive
 * identity lease; concurrent launchers wait for the same ready endpoint. */
export async function ensureRemoteNode(identityPath: string, peer?: string): Promise<DaemonStatus> {
  const existing = await probe(identityPath, peer);
  if (existing) return existing;
  const dataDirectory = join(dirname(identityPath), 'node');
  if (peer !== undefined) {
    // Recovery must never mint a different identity or open a fresh database.
    const identity = JSON.parse(readFileSync(identityPath, 'utf8')) as { peerId: string };
    if (!peer || identity.peerId !== peer) throw new Error('ssh_device_identity_mismatch');
    if (!statSync(join(dataDirectory, 'memeloop.db')).isFile()) throw new Error('ssh_node_data_missing');
  }
  const endpoint = controlEndpoint(identityPath, true);
  // Each SSH login runs its own short-lived process. Serialize only cold starts.
  const launch = acquireDaemonLock(`${endpoint}.launch`, 95_000);
  try {
    return await probe(identityPath, peer) ?? await startAndWait(identityPath, dataDirectory, peer);
  } finally {
    launch.close();
  }
}

export function resolveRemoteFileBase(dataDirectory: string, configPath = getDefaultConfigPath(dataDirectory)): string {
  // Never expose the node database and broker keys through file.* by default.
  const config = loadRawConfig(configPath);
  if (config.fileBaseDir) return resolve(dataDirectory, config.fileBaseDir);
  const workspace = join(dirname(dataDirectory), 'workspace');
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  return workspace;
}

async function startAndWait(identityPath: string, dataDirectory: string, peer?: string) {
  mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
  const arguments_ = [resolve(process.argv[1]), 'start', '--identity', identityPath, '--data-dir', dataDirectory, '--file-base-dir', resolveRemoteFileBase(dataDirectory)];
  const log = openSync(join(dataDirectory, 'daemon.log'), constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  let child;
  try {
    child = spawn(process.execPath, arguments_, {
      cwd: dataDirectory, detached: true, stdio: ['ignore', log, log],
    });
    child.unref();
    await once(child, 'spawn');
  } finally {
    closeSync(log);
  }
  const deadline = Date.now() + 90_000;
  do {
    await delay(300);
    const status = await probe(identityPath, peer);
    if (status) return status;
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('MemeLoop stopped during startup. See ~/.memeloop/node/daemon.log');
  } while (Date.now() < deadline);
  throw new Error('MemeLoop startup timed out. See ~/.memeloop/node/daemon.log');
}
