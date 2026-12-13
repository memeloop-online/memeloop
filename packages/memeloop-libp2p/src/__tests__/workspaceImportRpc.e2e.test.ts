import { type DeviceRpcHandlerInput, type LocalDeviceIdentity, type TrustedDeviceRecord, WORKSPACE_IMPORT_RPC_METHODS, WORKSPACE_IMPORT_RPC_REGISTRATIONS } from 'memeloop';
import { describe, expect, it, vi } from 'vitest';
import { BrowserLibp2pDeviceNetworkService } from '../browserLibp2pDeviceNetworkService.js';
import { createDeviceIdentity, Libp2pDeviceNetworkService } from '../libp2pDeviceNetworkService.js';

function paired(identity: LocalDeviceIdentity): TrustedDeviceRecord {
  return {
    peerId: identity.peerId,
    publicKeyMultibase: identity.publicKeyMultibase,
    deviceName: identity.deviceName,
    platform: identity.platform,
    trustMode: 'local-pairing',
    createdAt: Date.now(),
  };
}

describe('workspace import over the Mobile WebSocket transport', () => {
  it('dispatches both registered methods with the authenticated route and rejects revoked trust', async () => {
    const desktopIdentity = await createDeviceIdentity('desktop', 'RPC Desktop');
    const phoneIdentity = await createDeviceIdentity('mobile', 'RPC Phone');
    const received: DeviceRpcHandlerInput[] = [];
    const directory = { version: 1, workspaces: [{ workspaceId: 'wiki', workspaceName: 'Wiki', syncType: 'git', available: true }] };
    const importData = { workspaceId: 'wiki', workspaceName: 'Wiki', baseUrl: 'http://192.168.1.13:5212' };
    const desktop = new Libp2pDeviceNetworkService({
      identity: desktopIdentity,
      enableMdns: false,
      enableCircuitRelay: false,
      listen: { addresses: ['/ip4/127.0.0.1/tcp/0/ws'] },
      trustedDevices: [paired(phoneIdentity)],
      rpcMethods: WORKSPACE_IMPORT_RPC_REGISTRATIONS,
      rpcHandler: async request => {
        received.push(request);
        return request.method === WORKSPACE_IMPORT_RPC_METHODS.list ? directory : importData;
      },
    });
    let phone: BrowserLibp2pDeviceNetworkService | undefined;
    try {
      await desktop.start();
      phone = new BrowserLibp2pDeviceNetworkService({
        identity: phoneIdentity,
        enableCircuitRelay: false,
        trustedDevices: [paired(desktopIdentity)],
        bootstrapMultiaddrs: desktop.getMultiaddrs(),
        rpcMethods: WORKSPACE_IMPORT_RPC_REGISTRATIONS,
      });
      await phone.start();
      const dial = vi.spyOn(phone, 'openStream');
      await expect(phone.sendRpc(desktopIdentity.peerId, WORKSPACE_IMPORT_RPC_METHODS.list, { version: 2 })).rejects.toThrow('workspace_rpc_invalid_request');
      await expect(phone.sendRpc(desktopIdentity.peerId, 'tidgi.workspaces.unregistered', {})).rejects.toThrow('rpc_method_not_found');
      expect(dial).not.toHaveBeenCalled();
      await expect(phone.sendRpc(desktopIdentity.peerId, WORKSPACE_IMPORT_RPC_METHODS.list, { version: 1 })).resolves.toEqual(directory);
      await expect(phone.sendRpc(desktopIdentity.peerId, WORKSPACE_IMPORT_RPC_METHODS.getImportData, { version: 1, workspaceId: 'wiki' })).resolves.toEqual(importData);
      expect(received).toHaveLength(2);
      for (const request of received) {
        expect(request.remotePeerId).toBe(phoneIdentity.peerId);
        expect(request.remoteMultiaddr).toMatch(/^\/ip4\/127\.0\.0\.1\/tcp\/\d+/u);
        expect(request.signal).toBeInstanceOf(AbortSignal);
      }
      await desktop.removeTrustedDevice(phoneIdentity.peerId);
      await expect(phone.sendRpc(desktopIdentity.peerId, WORKSPACE_IMPORT_RPC_METHODS.list, { version: 1 })).rejects.toThrow();
      expect(received).toHaveLength(2);
    } finally {
      await phone?.stop();
      await desktop.stop();
    }
  }, 30_000);
});
