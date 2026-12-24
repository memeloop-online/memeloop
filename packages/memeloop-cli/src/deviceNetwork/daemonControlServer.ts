import Database from 'better-sqlite3';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer, type Socket } from 'node:net';
import path from 'node:path';

import { connectControl, controlEndpoint, controlKey, type DaemonStatus, readBounded } from './daemonControl.js';
import { MAXIMUM_INVITE_FILE_BYTES, type PairingInviteNetwork, pairWithInvite } from './pairingInviteFile.js';

// Only the lock is significant. Never unlink the lock file: a successor may
// have already opened the same inode. SQLite releases it even after SIGKILL.
export function acquireDaemonLock(filename: string, timeout = 0): Database.Database {
  const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1)) throw new Error('Unsafe daemon lock');
  const database = new Database(filename, { timeout });
  try {
    database.exec('BEGIN EXCLUSIVE');
    return database;
  } catch (error) {
    database.close();
    if ((error as NodeJS.ErrnoException).code === 'SQLITE_BUSY') throw new Error('MemeLoop daemon already running for this identity');
    throw error;
  }
}

async function removeStaleSocket(endpoint: string): Promise<void> {
  if (!fs.lstatSync(endpoint, { throwIfNoEntry: false })) return;
  try {
    const socket = await connectControl(endpoint);
    socket.destroy();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ECONNREFUSED') throw error;
    // connectControl checked ownership, type and permissions. Only the path
    // lease holder can remove a refused endpoint and bind its replacement.
    fs.unlinkSync(endpoint);
    return;
  }
  throw new Error('MemeLoop daemon already running for this identity');
}

export function createControlHandler(network: PairingInviteNetwork, status: () => DaemonStatus) {
  let pairing = false;
  return async (command: string): Promise<string> => {
    if (command === 'status') return JSON.stringify(status());
    if (!command.startsWith('pair\n')) return 'error';
    if (pairing) return 'busy';
    pairing = true;
    try {
      const { confirmCode } = await pairWithInvite(command.slice(5), network);
      return /^\d{6}$/u.test(confirmCode) ? confirmCode : 'error';
    } catch {
      return 'error';
    } finally {
      pairing = false;
    }
  };
}

/** Reserve before loading/creating the identity, well before opening runtime storage. */
export async function reserveDaemonControl(identityPath: string) {
  if (process.platform === 'win32') return undefined;
  const endpoint = controlEndpoint(identityPath, true);
  const pathLock = acquireDaemonLock(`${endpoint}.lock`);
  try {
    await removeStaleSocket(endpoint);
  } catch (error) {
    pathLock.close();
    throw error;
  }
  const connections = new Set<Socket>();
  let peerLock: Database.Database | undefined;
  const server = createServer({ allowHalfOpen: true });
  server.maxConnections = 16;
  let closing: Promise<void> | undefined;
  function stopAccepting(): Promise<void> {
    closing ??= new Promise<void>(resolve => {
      for (const socket of connections) socket.destroy();
      if (server.listening) {
        server.close(() => {
          resolve();
        });
      } else resolve();
    });
    return closing;
  }
  async function close(): Promise<void> {
    await stopAccepting();
    if (peerLock?.open) peerLock.close();
    if (pathLock.open) pathLock.close();
  }
  return {
    claimPeer(peerId: string) {
      // Also fence copies of an existing identity stored under another path.
      peerLock = acquireDaemonLock(path.join(path.dirname(endpoint), `${controlKey(peerId)}.peer.lock`));
    },
    async listen(network: PairingInviteNetwork, status: () => DaemonStatus) {
      if (closing || !peerLock) throw new Error('Daemon control not reserved');
      const handle = createControlHandler(network, status);
      server.on('connection', socket => {
        connections.add(socket);
        const timer = setTimeout(() => socket.destroy(), 5_000);
        socket.on('error', () => socket.destroy());
        socket.once('close', () => {
          clearTimeout(timer);
          connections.delete(socket);
        });
        // Request EOF is only a half-close. Node 24.24's default async iterator
        // destroys the duplex socket at EOF, before we can send the reply.
        const request = socket.iterator({ destroyOnReturn: false });
        void readBounded(request, MAXIMUM_INVITE_FILE_BYTES + 5).then(async command => {
          if (socket.destroyed || closing) return;
          clearTimeout(timer);
          socket.setTimeout(65_000, () => socket.destroy());
          socket.end(await handle(command));
        }).catch(() => socket.destroy());
      });
      server.listen(endpoint);
      await once(server, 'listening');
      fs.chmodSync(endpoint, 0o600);
    },
    stopAccepting,
    close,
  };
}

/** Release on startup failure as well as on a normal return from the command. */
export function withDaemonControl<Options>(start: (options: Options, reserve: typeof reserveDaemonControl) => Promise<void>) {
  return async (options: Options): Promise<void> => {
    let control: Awaited<ReturnType<typeof reserveDaemonControl>>;
    try {
      await start(options, async identityPath => {
        control = await reserveDaemonControl(identityPath);
        return control;
      });
    } finally {
      await control?.close();
    }
  };
}
