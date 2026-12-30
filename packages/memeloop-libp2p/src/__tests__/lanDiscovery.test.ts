import { createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { describe, expect, it } from 'vitest';
import { BrowserLibp2pDeviceNetworkService } from '../browserLibp2pDeviceNetworkService.js';
import { createDeviceIdentity, Libp2pDeviceNetworkService } from '../libp2pDeviceNetworkService.js';
import { deviceAgentVersion, isPrivateLanIPv4, lanWebSocketAddresses, parseDeviceAgentVersion } from '../network/lanDiscovery.js';

const lanAddress = Object.values(networkInterfaces()).flat().find(entry => entry?.family === 'IPv4' && !entry.internal && isPrivateLanIPv4(entry.address))?.address;

describe('LAN discovery boundaries', () => {
  it('accepts only private IPv4 WS addresses bound to the advertised peer', async () => {
    const identity = await createDeviceIdentity('desktop', 'Desktop');
    const bound = (host: string, suffix = '/ws') => '/ip4/' + host + '/tcp/12345' + suffix + '/p2p/' + identity.peerId;
    expect(lanWebSocketAddresses(identity.peerId, [bound('192.168.1.5')])).toEqual([bound('192.168.1.5')]);
    for (const host of ['127.0.0.1', '0.0.0.0', '8.8.8.8', '224.0.0.1', '192.168.1.999']) expect(() => lanWebSocketAddresses(identity.peerId, [bound(host)])).toThrow();
    expect(() => lanWebSocketAddresses(identity.peerId, [bound('192.168.1.5', '')])).toThrow();
    expect(() => lanWebSocketAddresses('wrong-peer', [bound('192.168.1.5')])).toThrow();
    expect(() => lanWebSocketAddresses(identity.peerId, [])).toThrow();
  });

  it('bounds Identify names by Unicode code point in both directions', async () => {
    const name = 'x'.repeat(79) + '📱';
    const identity = await createDeviceIdentity('mobile', name + 'extra');
    expect(parseDeviceAgentVersion(deviceAgentVersion(identity))?.displayName).toBe(name);
    expect(parseDeviceAgentVersion('memeloop/1/mobile/' + encodeURIComponent('📱'.repeat(81)))?.displayName).toBe('📱'.repeat(80));
  });

  it('uses bounded Identify display metadata without interpreting trust fields', async () => {
    const identity = await createDeviceIdentity('mobile', '我的手机 / Phone');
    expect(parseDeviceAgentVersion(deviceAgentVersion(identity))).toEqual({ platform: 'mobile', displayName: '我的手机 / Phone' });
    expect(parseDeviceAgentVersion('memeloop/1/mobile/%xx')).toBeUndefined();
    expect(parseDeviceAgentVersion('memeloop/1/admin/Trusted')).toBeUndefined();
  });

  it.skipIf(!lanAddress)('retains a named untrusted native result and its WS address when dialing fails', async () => {
    if (!lanAddress) throw new Error('LAN IPv4 interface required');
    const server = createServer();
    await new Promise<void>(resolve => server.listen(0, lanAddress, resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>(resolve =>
      server.close(() => {
        resolve();
      })
    );
    const desktopIdentity = await createDeviceIdentity('desktop', 'Unreachable Desktop');
    const phone = new BrowserLibp2pDeviceNetworkService({ identity: await createDeviceIdentity('mobile', 'Phone'), enableCircuitRelay: false });
    const addresses = ['/ip4/' + lanAddress + '/tcp/' + String(port) + '/ws/p2p/' + desktopIdentity.peerId];
    try {
      await phone.start();
      await expect(phone.discoverLanPeer(desktopIdentity.peerId, addresses, 'Unreachable Desktop')).rejects.toThrow();
      expect((await phone.listDevices()).find(device => device.peerId === desktopIdentity.peerId)).toMatchObject({
        displayName: 'Unreachable Desktop',
        platform: 'desktop',
        trusted: false,
        multiaddrs: addresses,
        reachability: { state: 'nearby' },
      });
      phone.forgetLanPeer(desktopIdentity.peerId);
      expect(await phone.listDevices()).toEqual([]);
    } finally {
      await phone.stop();
    }
  }, 15_000);

  it.skipIf(!lanAddress)('discovers both sides and pairs from Desktop over a Mobile-originated LAN WebSocket', async () => {
    if (!lanAddress) throw new Error('LAN IPv4 interface required');
    const desktopIdentity = await createDeviceIdentity('desktop', 'LAN Desktop');
    const phoneIdentity = await createDeviceIdentity('mobile', 'LAN Phone');
    const desktop = new Libp2pDeviceNetworkService({
      identity: desktopIdentity,
      enableMdns: false,
      enableCircuitRelay: false,
      listen: { addresses: ['/ip4/' + lanAddress + '/tcp/0/ws'] },
    });
    const phone = new BrowserLibp2pDeviceNetworkService({ identity: phoneIdentity, enableCircuitRelay: false });
    try {
      await desktop.start();
      await phone.start();
      await phone.discoverLanPeer(desktopIdentity.peerId, desktop.getMultiaddrs());
      await expect.poll(async () => (await desktop.listDevices()).find(device => device.peerId === phoneIdentity.peerId)).toMatchObject({
        displayName: 'LAN Phone',
        platform: 'mobile',
        trusted: false,
      });
      await expect.poll(async () => (await phone.listDevices()).find(device => device.peerId === desktopIdentity.peerId)).toMatchObject({
        displayName: 'LAN Desktop',
        platform: 'desktop',
        trusted: false,
      });
      expect(phone.getMultiaddrs()).toEqual([]);
      await expect(phone.sendRpc(desktopIdentity.peerId, 'test', {})).rejects.toThrow();
      const session = await desktop.requestLocalPairing(phoneIdentity.peerId);
      expect((await phone.listPairingSessions())[0].confirmCode).toBe(session.confirmCode);
      await desktop.acceptPairing(session.sessionId);
      expect((await phone.listDevices()).find(device => device.peerId === desktopIdentity.peerId)?.trusted).toBe(false);
      await expect(phone.sendRpc(desktopIdentity.peerId, 'test', {})).rejects.toThrow();
      await phone.acceptPairing(session.sessionId);
      await expect.poll(async () => (await desktop.listDevices()).find(device => device.peerId === phoneIdentity.peerId)?.trusted).toBe(true);
      await expect.poll(async () => (await phone.listDevices()).find(device => device.peerId === desktopIdentity.peerId)?.trusted).toBe(true);
    } finally {
      await phone.stop();
      await desktop.stop();
    }
  }, 30_000);
});
