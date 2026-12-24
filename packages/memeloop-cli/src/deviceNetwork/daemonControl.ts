import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';

import { getDefaultDeviceIdentityPath } from './identity.js';
import { MAXIMUM_INVITE_FILE_BYTES } from './pairingInviteFile.js';

export interface DaemonStatus {
  peerId: string;
  dataDir: string;
  fileBaseDir: string;
  multiaddrs: string[];
}

export class DaemonOfflineError extends Error {
  readonly exitCode = 3;
  constructor() {
    super('MemeLoop daemon is offline');
  }
}

export function controlKey(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

/** Clients never create directories, identities, leases or sockets. */
export function controlEndpoint(identityPath: string, create: boolean): string {
  if (process.platform === 'win32' || !process.getuid) throw new Error('Daemon control requires Unix sockets');
  const home = os.homedir();
  const root = path.join(home, '.memeloop');
  const directory = path.join(root, 'control');
  for (const location of [home, root, directory]) {
    if (create && location !== home) fs.mkdirSync(location, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(location);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & (location === directory ? 0o077 : 0o022))) {
      throw new Error('Unsafe daemon control directory ownership or permissions');
    }
  }
  const absolute = path.resolve(identityPath);
  if (create) fs.mkdirSync(path.dirname(absolute), { recursive: true, mode: 0o700 });
  const canonical = fs.existsSync(absolute)
    ? fs.realpathSync.native(absolute)
    : path.join(fs.realpathSync.native(path.dirname(absolute)), path.basename(absolute));
  const endpoint = path.join(directory, `${controlKey(canonical)}.sock`);
  // Some libuv versions silently truncate overlong sun_path values.
  if (Buffer.byteLength(endpoint) >= 104) throw new Error('Daemon control socket path too long');
  return endpoint;
}

export function checkSocket(endpoint: string): void {
  const stat = fs.lstatSync(endpoint);
  if (!stat.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) {
    throw new Error('Unsafe daemon control socket');
  }
}

export async function readBounded(stream: Readable, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream as AsyncIterable<Uint8Array>) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > limit) throw new Error('Daemon input too large');
    chunks.push(bytes);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}

export async function connectControl(endpoint: string): Promise<Socket> {
  checkSocket(endpoint);
  const socket = createConnection({ path: endpoint });
  socket.on('error', () => {}); // connection errors are returned by once; reads use the async iterator
  try {
    await once(socket, 'connect', { signal: AbortSignal.timeout(3_000) });
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function request(identityPath: string, body: string, timeout: number): Promise<string> {
  let socket: Socket;
  try {
    socket = await connectControl(controlEndpoint(identityPath, false));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ECONNREFUSED') throw new DaemonOfflineError();
    throw error;
  }
  const timer = setTimeout(() => socket.destroy(new Error('Daemon control timeout')), timeout);
  try {
    socket.end(body);
    const response = await readBounded(socket, 256 * 1024);
    if (response === 'busy') throw new Error('Pairing already in progress');
    if (response === 'error') throw new Error('Daemon rejected request');
    return response;
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}

export async function getDaemonStatus(identityPath = getDefaultDeviceIdentityPath()): Promise<DaemonStatus> {
  const response = await request(identityPath, 'status', 5_000);
  let status: Partial<DaemonStatus> | null;
  try {
    status = JSON.parse(response) as Partial<DaemonStatus> | null;
  } catch {
    throw new Error('Invalid daemon status');
  }
  if (
    !status || typeof status.peerId !== 'string' || !status.peerId ||
    typeof status.dataDir !== 'string' || !path.isAbsolute(status.dataDir) ||
    typeof status.fileBaseDir !== 'string' || !path.isAbsolute(status.fileBaseDir) ||
    !Array.isArray(status.multiaddrs) || !status.multiaddrs.every(address => typeof address === 'string')
  ) {
    throw new Error('Invalid daemon status');
  }
  const { peerId, dataDir, fileBaseDir, multiaddrs } = status;
  return { peerId, dataDir, fileBaseDir, multiaddrs };
}

export async function pairWithRunningDaemon(invite: string, identityPath = getDefaultDeviceIdentityPath()): Promise<string> {
  if (!invite.trim() || Buffer.byteLength(invite) > MAXIMUM_INVITE_FILE_BYTES) throw new Error('Invalid pairing invite size');
  const code = await request(identityPath, `pair\n${invite.trim()}`, 60_000);
  if (!/^\d{6}$/u.test(code)) throw new Error('Invalid pairing confirmation');
  return code;
}

export async function runDeviceControl(command: 'status' | 'pair', identity: string, source?: string): Promise<void> {
  try {
    if (command === 'pair' && source !== '-') throw new Error('Expected stdin');
    const output = command === 'status'
      ? JSON.stringify(await getDaemonStatus(identity))
      : await pairWithRunningDaemon(await readBounded(process.stdin, MAXIMUM_INVITE_FILE_BYTES), identity);
    process.stdout.write(`${output}\n`);
  } catch (error) {
    // Never echo invite text, parser diagnostics, peer replies or stack traces.
    const offline = error instanceof DaemonOfflineError;
    process.exitCode = offline ? error.exitCode : 1;
    process.stderr.write(offline ? 'MemeLoop daemon is offline\n' : `MemeLoop device ${command} failed\n`);
  }
}
