import { createDeviceIdentity, createSignedDevicePairingInvite } from '@memeloop/libp2p';
import { encodeDevicePairingInvite } from 'memeloop';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { connectControl, controlEndpoint, DaemonOfflineError, getDaemonStatus, pairWithRunningDaemon, readBounded } from '../daemonControl.js';
import { createControlHandler, reserveDaemonControl, withDaemonControl } from '../daemonControlServer.js';

async function fixture() {
  const identity = await createDeviceIdentity('desktop', 'Test');
  const multiaddrs = [`/ip4/127.0.0.1/tcp/9000/ws/p2p/${identity.peerId}`];
  const invite = encodeDevicePairingInvite(await createSignedDevicePairingInvite({ identity, multiaddrs }));
  const session = {
    status: 'pending',
    direction: 'outbound',
    sessionId: 'session',
    remotePeerId: identity.peerId,
    remotePublicKeyMultibase: identity.publicKeyMultibase,
    confirmCode: '001234',
  };
  const network = {
    requestLocalPairing: vi.fn().mockResolvedValue(session),
    acceptPairing: vi.fn().mockResolvedValue(undefined),
    rejectPairing: vi.fn().mockResolvedValue(undefined),
  };
  const status = { peerId: 'local', dataDir: '/node', fileBaseDir: '/workspace', multiaddrs: ['/one'] };
  return { invite, network, status, session };
}

it('uses verified pairing, rejects concurrent attempts, and never returns invite or peer errors', async () => {
  const { invite, network, status, session } = await fixture();
  const handle = createControlHandler(network, () => status);
  expect(await handle('pair\nnot-an-invite')).toBe('error');
  expect(network.requestLocalPairing).not.toHaveBeenCalled();
  const first = handle(`pair\n${invite}`);
  expect(await handle(`pair\n${invite}`)).toBe('busy');
  expect(await handle('status')).toBe(JSON.stringify(status));
  expect(await first).toBe('001234');
  expect(network.acceptPairing).toHaveBeenCalledWith('session');
  network.requestLocalPairing.mockRejectedValueOnce(new Error(invite));
  expect(await handle(`pair\n${invite}`)).toBe('error');
  network.requestLocalPairing.mockResolvedValueOnce({ ...session, remotePeerId: 'wrong' });
  expect(await handle(`pair\n${invite}`)).toBe('error');
  expect(network.rejectPairing).toHaveBeenCalledWith('session');
  expect(network.acceptPairing).toHaveBeenCalledTimes(1);
});

it('bounds stdin by bytes across chunks and rejects malformed UTF-8', async () => {
  await expect(readBounded(Readable.from([Buffer.from('abc'), Buffer.from('é')]), 4)).rejects.toThrow('too large');
  await expect(readBounded(Readable.from([Buffer.from([255])]), 4)).rejects.toThrow();
  await expect(pairWithRunningDaemon('x'.repeat(65537))).rejects.toThrow('size');
});

it.runIf(process.platform === 'win32')('leaves Windows startup alone and never treats unsupported control as offline', async () => {
  expect(await reserveDaemonControl('unused')).toBeUndefined();
  await expect(getDaemonStatus()).rejects.toThrow('Unix sockets');
});

describe.skipIf(process.platform === 'win32')('private daemon Unix socket', () => {
  let directory: string;
  let identityPath: string;
  const leases: NonNullable<Awaited<ReturnType<typeof reserveDaemonControl>>>[] = [];
  async function reserve(identity = identityPath) {
    const control = await reserveDaemonControl(identity);
    if (!control) throw new Error('Expected Unix control');
    leases.push(control);
    return control;
  }
  beforeEach(() => {
    directory = fs.mkdtempSync('/tmp/ml-');
    fs.chmodSync(directory, 0o2750);
    vi.spyOn(os, 'homedir').mockReturnValue(directory);
    identityPath = path.join(directory, '.memeloop', 'device-identity.json');
  });
  afterEach(async () => {
    await Promise.all(leases.splice(0).map(control => control.close()));
    vi.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('serves live addresses, preserves leading zeros and fences both paths and duplicate identities until shutdown', async () => {
    await expect(getDaemonStatus()).rejects.toMatchObject({ exitCode: 3 });
    expect(fs.existsSync(path.dirname(identityPath))).toBe(false);
    const { network, invite, status } = await fixture();
    const first = await reserve();
    first.claimPeer(status.peerId);
    await expect(reserve()).rejects.toThrow(/already running/);
    const copy = await reserve(path.join(directory, 'copy'));
    expect(() => {
      copy.claimPeer(status.peerId);
    }).toThrow(/already running/);
    await first.listen(network, () => status);
    const endpoint = controlEndpoint(identityPath, false);
    expect(fs.statSync(path.dirname(endpoint)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(endpoint).mode & 0o777).toBe(0o600);
    expect(await getDaemonStatus()).toEqual(status);
    status.multiaddrs = ['/two'];
    expect((await getDaemonStatus()).multiaddrs).toEqual(['/two']);
    expect(await pairWithRunningDaemon(`${invite}\n`)).toBe('001234');
    await expect(pairWithRunningDaemon('invalid')).rejects.toThrow('rejected');
    await first.stopAccepting();
    await expect(getDaemonStatus()).rejects.toBeInstanceOf(DaemonOfflineError);
    await expect(reserve()).rejects.toThrow(/already running/);
    await first.close();
    expect(fs.existsSync(endpoint)).toBe(false);
    const next = await reserve();
    next.claimPeer(status.peerId);
  });

  it('keeps the reply side open after request EOF while pairing awaits confirmation', async () => {
    const { network, invite, status } = await fixture();
    const control = await reserve();
    control.claimPeer(status.peerId);
    let confirm!: () => void;
    const pending = new Promise<void>(resolve => {
      confirm = resolve;
    });
    network.acceptPairing.mockReturnValueOnce(pending);
    await control.listen(network, () => status);
    const socket = await connectControl(controlEndpoint(identityPath, false));
    try {
      socket.write('pair\n');
      socket.end(invite);
      await vi.waitFor(() => {
        expect(network.acceptPairing).toHaveBeenCalledWith('session');
      });
      expect(await getDaemonStatus()).toEqual(status);
      confirm();
      expect(await readBounded(socket, 6)).toBe('001234');
    } finally {
      confirm();
      socket.destroy();
    }
  });

  it('reclaims a refused socket after startup failure, never a file, symlink or unsafe directory', async () => {
    const endpoint = controlEndpoint(identityPath, true);
    const stale = createServer();
    stale.listen(endpoint);
    await once(stale, 'listening');
    fs.chmodSync(endpoint, 0o600);
    fs.renameSync(endpoint, `${endpoint}.stale`);
    stale.close();
    await once(stale, 'close');
    fs.renameSync(`${endpoint}.stale`, endpoint);
    await expect(getDaemonStatus()).rejects.toBeInstanceOf(DaemonOfflineError);
    const fail = withDaemonControl(async (identity: string, acquire) => {
      await acquire(identity);
      throw new Error('startup failed');
    });
    await expect(fail(identityPath)).rejects.toThrow('startup failed');
    expect(fs.existsSync(endpoint)).toBe(false);
    const control = await reserve();
    await control.close();
    fs.writeFileSync(endpoint, 'keep');
    await expect(reserve()).rejects.toThrow('Unsafe');
    expect(fs.readFileSync(endpoint, 'utf8')).toBe('keep');
    fs.renameSync(endpoint, `${endpoint}.file`);
    fs.symlinkSync(`${endpoint}.file`, endpoint);
    await expect(reserve()).rejects.toThrow('Unsafe');
    fs.chmodSync(path.dirname(endpoint), 0o755);
    await expect(getDaemonStatus()).rejects.toThrow('Unsafe daemon control directory');
  });
});
