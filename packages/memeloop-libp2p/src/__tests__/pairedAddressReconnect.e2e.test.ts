import type { LocalDeviceIdentity, TrustedDeviceRecord } from 'memeloop';
import { expect, it, vi } from 'vitest';
import { BrowserLibp2pDeviceNetworkService } from '../browserLibp2pDeviceNetworkService.js';
import { createDeviceIdentity, Libp2pDeviceNetworkService, PortableLibp2pDeviceNetworkService } from '../libp2pDeviceNetworkService.js';

function paired(identity: LocalDeviceIdentity): TrustedDeviceRecord {
  return {
    peerId: identity.peerId,
    publicKeyMultibase: identity.publicKeyMultibase,
    deviceName: identity.deviceName,
    platform: identity.platform,
    trustMode: 'local-pairing',
    createdAt: 1,
  };
}

it('verifies a second WebSocket route without another pairing session and retains the original route across restart', async () => {
  const desktopIdentity = await createDeviceIdentity('desktop', 'Paired Desktop');
  const phoneIdentity = await createDeviceIdentity('mobile', 'Paired Phone');
  const desktop = new Libp2pDeviceNetworkService({
    identity: desktopIdentity,
    trustedDevices: [paired(phoneIdentity)],
    enableMdns: false,
    enableCircuitRelay: false,
    listen: { addresses: ['/ip4/127.0.0.1/tcp/0/ws', '/ip4/127.0.0.2/tcp/0/ws'] },
    rpcHandler: async () => ({ conversationId: 'main' }),
  });
  let phone: BrowserLibp2pDeviceNetworkService | undefined;
  let restarted: BrowserLibp2pDeviceNetworkService | undefined;
  try {
    await desktop.start();
    const first = desktop.getMultiaddrs().find(address => address.startsWith('/ip4/127.0.0.1/'))!;
    const second = desktop.getMultiaddrs().find(address => address.startsWith('/ip4/127.0.0.2/'))!;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    phone = new BrowserLibp2pDeviceNetworkService({ identity: phoneIdentity, trustedDevices: [paired(desktopIdentity)], bootstrapMultiaddrs: [first], enableCircuitRelay: false });
    await phone.start();
    await expect(phone.sendRpc(desktopIdentity.peerId, 'memeloop.chat.getMainConversation', {})).resolves.toEqual({ conversationId: 'main' });
    const savedOffline = '/ip4/192.168.1.8/tcp/9000/ws/p2p/' + desktopIdentity.peerId;
    const connected = await phone.connectLocalPairedDevice(desktopIdentity.peerId, { multiaddrs: [second], retainedMultiaddrs: [savedOffline] });
    expect(connected.multiaddrs).toContain(savedOffline);
    expect(connected.multiaddrs[0]).toBe(second);
    expect(connected.multiaddrs).toContain(first);
    expect(await phone.listPairingSessions()).toEqual([]);
    expect(await desktop.listPairingSessions()).toEqual([]);
    expect(phone.getTrustedDevice(desktopIdentity.peerId)).toEqual(paired(desktopIdentity));
    const cancelled = AbortSignal.abort(new Error('cancelled-route'));
    await expect(phone.connectLocalPairedDevice(desktopIdentity.peerId, { multiaddrs: [first], signal: cancelled })).rejects.toThrow('cancelled-route');
    await phone.stop();
    restarted = new BrowserLibp2pDeviceNetworkService({
      identity: phoneIdentity,
      trustedDevices: [paired(desktopIdentity)],
      bootstrapMultiaddrs: connected.multiaddrs,
      enableCircuitRelay: false,
    });
    await restarted.start();
    await expect(restarted.sendRpc(desktopIdentity.peerId, 'memeloop.chat.getMainConversation', {})).resolves.toEqual({ conversationId: 'main' });
    expect(await restarted.listPairingSessions()).toEqual([]);
    expect(await desktop.listPairingSessions()).toEqual([]);
  } finally {
    await restarted?.stop();
    await phone?.stop();
    await desktop.stop();
  }
}, 30_000);

it('refuses to use the paired reconnect shortcut for unknown, revoked, or Cloud-only identities', async () => {
  const identity = await createDeviceIdentity('mobile', 'Phone');
  const remote = await createDeviceIdentity('desktop', 'Desktop');
  const nodeFactory = vi.fn(async () => {
    throw new Error('must not dial');
  });
  for (const record of [undefined, { ...paired(remote), revokedAt: 2 }, { ...paired(remote), trustMode: 'cloud-account' as const }]) {
    const service = new PortableLibp2pDeviceNetworkService({ identity, trustedDevices: record ? [record] : [], authorizer: { canOpenProtocol: async () => true }, nodeFactory });
    await expect(service.connectLocalPairedDevice(remote.peerId, { multiaddrs: ['/ip4/100.64.1.2/tcp/9000/ws/p2p/' + remote.peerId] })).rejects.toThrow(
      'device_not_locally_paired',
    );
    expect(await service.listPairingSessions()).toEqual([]);
  }
  expect(nodeFactory).not.toHaveBeenCalled();
});
