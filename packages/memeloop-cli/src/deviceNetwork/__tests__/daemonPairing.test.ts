import type { PairingSession, TrustedDeviceRecord } from 'memeloop';
import { expect, it, vi } from 'vitest';
import { confirmInbound, pairingCommand, startDaemonPairing } from '../daemonPairing.js';

const session = {
  direction: 'inbound',
  status: 'pending',
  sessionId: 's',
  remotePeerId: 'peer',
  confirmCode: '012345',
  expiresAt: Date.now() + 60_000,
} as PairingSession;

function fakeNetwork() {
  return {
    observePairingSessions: vi.fn(() => vi.fn()),
    listDevices: vi.fn().mockResolvedValue([]),
    acceptPairing: vi.fn(),
    rejectPairing: vi.fn(),
    removeTrustedDevice: vi.fn(),
    requestLocalPairing: vi.fn(),
    connectLocalPairedDevice: vi.fn().mockResolvedValue({}),
  };
}

it('only lists and unpairs exact active local pairings, never cloud or introduced peers', async () => {
  const network = fakeNetwork();
  network.listDevices.mockResolvedValue([
    { peerId: 'peer', trustMode: 'local-pairing', trusted: true, displayName: 'Laptop\nunpair other', reachability: { state: 'offline' } },
    { peerId: 'other', trustMode: 'local-pairing', trusted: false },
    { peerId: 'cloud', trustMode: 'cloud-account', trusted: true },
  ]);
  expect(await pairingCommand(network, [], 'list')).toBe('peer "Laptop\\nunpair other" (offline)');
  for (const line of ['list peer', 'unpair', 'unpair peer extra', 'unpair other', 'unpair cloud', 'unpair pee']) {
    await expect(pairingCommand(network, [], line)).rejects.toThrow();
  }
  expect(network.removeTrustedDevice).not.toHaveBeenCalled();
  const peers = new Set<string>();
  const sharing = {
    enabled: (id: string) => peers.has(id),
    set: (id: string, enabled: boolean) => enabled ? peers.add(id) : peers.delete(id),
  };
  for (const line of ['share-models cloud', 'share-models other', 'share-models peer extra']) {
    await expect(pairingCommand(network, [], line, sharing)).rejects.toThrow();
  }
  expect(peers.size).toBe(0);
  await pairingCommand(network, [], 'share-models peer', sharing);
  expect(await pairingCommand(network, [], 'list', sharing)).toContain('[sharing models]');
  await pairingCommand(network, [], 'unshare-models peer', sharing);
  expect(peers.size).toBe(0);
  await pairingCommand(network, [], 'unpair peer');
  expect(network.removeTrustedDevice).toHaveBeenCalledWith('peer');
});

it('offers only reachable introductions and never approves a pending fallback', async () => {
  const network = fakeNetwork();
  const multiaddrs = ['/p2p/relay/p2p-circuit/p2p/worker'];
  const worker = {
    peerId: 'worker',
    displayName: 'Worker',
    trustMode: 'local-pairing',
    trusted: false,
    multiaddrs,
    introducedBy: { peerId: 'relay', displayName: 'Laptop' },
    reachability: { state: 'nearby' },
  };
  network.listDevices.mockResolvedValue([worker, { ...worker, peerId: 'offline', reachability: { state: 'offline' } }]);
  expect(await pairingCommand(network, [], 'list')).toBe('worker "Worker" (introduced by "Laptop")');
  await expect(pairingCommand(network, [], 'pair offline')).rejects.toThrow('Not an available');
  expect(network.requestLocalPairing).not.toHaveBeenCalled();
  network.requestLocalPairing.mockResolvedValueOnce({ status: 'accepted' }).mockResolvedValueOnce({ status: 'pending', sessionId: 'fallback' });
  expect(await pairingCommand(network, [], 'pair worker')).toBe('Paired worker.');
  expect(network.requestLocalPairing).toHaveBeenCalledWith('worker', { multiaddrs });
  await expect(pairingCommand(network, [], 'pair worker')).rejects.toThrow('signed pairing invite');
  expect(network.rejectPairing).toHaveBeenCalledWith('fallback');
  expect(network.acceptPairing).not.toHaveBeenCalled();
});

it('requires one matching live inbound request, including the leading zero in its code', async () => {
  const network = fakeNetwork();
  for (const line of ['accept peer 12345', 'accept other 012345', 'accept peer 012345 extra']) {
    await expect(confirmInbound(network, [session], line)).rejects.toThrow();
  }
  await expect(confirmInbound(network, [session, session], 'accept peer 012345')).rejects.toThrow();
  await expect(confirmInbound(network, [{ ...session, expiresAt: 0 }], 'accept peer 012345')).rejects.toThrow();
  expect(network.acceptPairing).not.toHaveBeenCalled();
  await confirmInbound(network, [session], 'accept peer 012345');
  expect(network.acceptPairing).toHaveBeenCalledWith('s');
});

it('redials only offline local pairings with matching addresses and stops retrying on shutdown', async () => {
  vi.useFakeTimers();
  const network = fakeNetwork();
  const address = '/ip4/127.0.0.1/tcp/123/ws/p2p/peer';
  const record = { peerId: 'peer', trustMode: 'local-pairing', multiaddrs: [address, `${address}2`] } as TrustedDeviceRecord;
  const stop = startDaemonPairing(network, () => [record, { ...record, revokedAt: 10 }, { ...record, trustMode: 'cloud-account' }], false);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(network.connectLocalPairedDevice).toHaveBeenCalledWith('peer', expect.objectContaining({ multiaddrs: [address] }));
    network.listDevices.mockResolvedValue([{ peerId: 'peer', reachability: { state: 'online' } }]);
    await vi.advanceTimersByTimeAsync(30_000);
    network.listDevices.mockResolvedValue([]);
    await vi.advanceTimersByTimeAsync(30_000);
    stop();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(network.connectLocalPairedDevice).toHaveBeenCalledTimes(2);
    expect(network.acceptPairing).not.toHaveBeenCalled();
  } finally {
    stop();
    vi.useRealTimers();
  }
});
