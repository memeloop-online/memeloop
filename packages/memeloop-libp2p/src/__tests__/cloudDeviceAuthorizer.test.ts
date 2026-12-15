import { generateKeyPairFromSeed, publicKeyToProtobuf } from '@libp2p/crypto/keys';
import { toString } from 'uint8arrays';
import { describe, expect, it } from 'vitest';

import type { DeviceConnectionGrant, MemeLoopProtocol, TrustedDeviceRecord } from 'memeloop';
import { CloudDeviceAuthorizer } from '../cloudDeviceAuthorizer.js';
import { buildDeviceConnectionGrantMessage, createDeviceIdentity } from '../libp2pDeviceNetworkService.js';

async function createGrant(input: {
  subjectPeerId: string;
  allowedPeerId: string;
  issuedAt?: number;
  expiresAt?: number;
  protocols?: MemeLoopProtocol[];
}): Promise<{ grant: DeviceConnectionGrant; publicKeyMultibase: string }> {
  const privateKey = await generateKeyPairFromSeed('Ed25519', new Uint8Array(32).fill(8));
  const publicKeyMultibase = `libp2p-pub:${toString(publicKeyToProtobuf(privateKey.publicKey), 'base64url')}`;
  const unsignedGrant = {
    issuer: 'memeloop-cloud' as const,
    accountId: 'account-1',
    subjectPeerId: input.subjectPeerId,
    allowedPeerIds: [input.allowedPeerId],
    protocols: input.protocols ?? ['/memeloop/rpc/2.0.0', '/memeloop/sync/2.0.0'],
    rpcMethodScope: { mode: 'all' as const },
    conversationScope: { mode: 'all' as const },
    definitionScope: { mode: 'all' as const },
    issuedAt: input.issuedAt ?? 1_000,
    expiresAt: input.expiresAt ?? 60_000,
  };
  return {
    publicKeyMultibase,
    grant: {
      ...unsignedGrant,
      signature: toString(await privateKey.sign(buildDeviceConnectionGrantMessage(unsignedGrant)), 'base64url'),
    },
  };
}

function trustedDevice(overrides: Partial<TrustedDeviceRecord> = {}): TrustedDeviceRecord {
  return {
    peerId: 'trusted-peer',
    publicKeyMultibase: 'libp2p-pub:test',
    deviceName: 'Trusted Peer',
    platform: 'cli',
    trustMode: 'local-pairing',
    createdAt: 1,
    ...overrides,
  };
}

describe('CloudDeviceAuthorizer', () => {
  it('allows only a fresh pairing handshake after a local unpair, never an account revocation', async () => {
    const record = trustedDevice({ locallyUnpaired: true, revokedAt: 2 });
    const options = { localPeerId: 'local', grantVerificationPublicKeyMultibase: 'unused', getTrustedDevice: () => record };
    const authorizer = new CloudDeviceAuthorizer(options);
    const pairing = { remotePeerId: record.peerId, protocol: '/memeloop/pairing/2.0.0' as const };
    await expect(authorizer.canOpenProtocol(pairing)).resolves.toBe(true);
    await expect(authorizer.canOpenProtocol({ ...pairing, protocol: '/memeloop/rpc/2.0.0' })).resolves.toBe(false);
    await expect(new CloudDeviceAuthorizer({ ...options, allowPairingProtocol: false }).canOpenProtocol(pairing)).resolves.toBe(false);
    record.trustMode = 'cloud-account';
    await expect(authorizer.canOpenProtocol(pairing)).resolves.toBe(false);
  });

  it('allows explicitly paired devices from the local trust store', async () => {
    const local = await createDeviceIdentity('desktop', 'local');
    const { publicKeyMultibase } = await createGrant({
      subjectPeerId: 'remote-peer',
      allowedPeerId: local.peerId,
    });
    const authorizer = new CloudDeviceAuthorizer({
      localPeerId: local.peerId,
      grantVerificationPublicKeyMultibase: publicKeyMultibase,
      getTrustedDevice: (peerId) => peerId === 'trusted-peer' ? trustedDevice() : undefined,
    });

    await expect(authorizer.canOpenProtocol({
      remotePeerId: 'trusted-peer',
      protocol: '/memeloop/sync/2.0.0',
    })).resolves.toBe(true);
  });

  it('requires a current grant for cloud-account directory records', async () => {
    const local = await createDeviceIdentity('desktop', 'local');
    const remote = await createDeviceIdentity('cli', 'remote');
    const { grant, publicKeyMultibase } = await createGrant({
      subjectPeerId: remote.peerId,
      allowedPeerId: local.peerId,
    });
    const authorizer = new CloudDeviceAuthorizer({
      localPeerId: local.peerId,
      grantVerificationPublicKeyMultibase: publicKeyMultibase,
      getTrustedDevice: (peerId) =>
        peerId === remote.peerId
          ? trustedDevice({ peerId, trustMode: 'cloud-account' })
          : undefined,
      now: () => 2_000,
    });

    await expect(authorizer.canOpenProtocol({
      remotePeerId: remote.peerId,
      protocol: '/memeloop/sync/2.0.0',
      direction: 'inbound',
    })).resolves.toBe(false);
    await expect(authorizer.canOpenProtocol({
      remotePeerId: remote.peerId,
      protocol: '/memeloop/sync/2.0.0',
      direction: 'inbound',
      presentedGrant: grant,
    })).resolves.toBe(true);
  });

  it('allows inbound streams with a valid Cloud grant', async () => {
    const local = await createDeviceIdentity('desktop', 'local');
    const remote = await createDeviceIdentity('cli', 'remote');
    const { grant, publicKeyMultibase } = await createGrant({
      subjectPeerId: remote.peerId,
      allowedPeerId: local.peerId,
    });
    const authorizer = new CloudDeviceAuthorizer({
      localPeerId: local.peerId,
      grantVerificationPublicKeyMultibase: publicKeyMultibase,
      now: () => 2_000,
    });

    await expect(authorizer.canOpenProtocol({
      remotePeerId: remote.peerId,
      protocol: '/memeloop/rpc/2.0.0',
      direction: 'inbound',
      presentedGrant: grant,
    })).resolves.toBe(true);
  });

  it('rejects a valid signed grant that does not scope the requested protocol', async () => {
    const local = await createDeviceIdentity('desktop', 'local');
    const remote = await createDeviceIdentity('cli', 'remote');
    const { grant, publicKeyMultibase } = await createGrant({
      subjectPeerId: remote.peerId,
      allowedPeerId: local.peerId,
      protocols: ['/memeloop/sync/2.0.0'],
    });
    const authorizer = new CloudDeviceAuthorizer({
      localPeerId: local.peerId,
      grantVerificationPublicKeyMultibase: publicKeyMultibase,
      now: () => 2_000,
    });

    await expect(authorizer.canOpenProtocol({
      remotePeerId: remote.peerId,
      protocol: '/memeloop/rpc/2.0.0',
      direction: 'inbound',
      presentedGrant: grant,
    })).resolves.toBe(false);
    await expect(authorizer.canOpenProtocol({
      remotePeerId: remote.peerId,
      protocol: '/memeloop/sync/2.0.0',
      direction: 'inbound',
      presentedGrant: grant,
    })).resolves.toBe(true);
  });

  it('allows outbound streams with a valid Cloud grant issued to the local peer', async () => {
    const local = await createDeviceIdentity('desktop', 'local');
    const remote = await createDeviceIdentity('cli', 'remote');
    const { grant, publicKeyMultibase } = await createGrant({
      subjectPeerId: local.peerId,
      allowedPeerId: remote.peerId,
    });
    const authorizer = new CloudDeviceAuthorizer({
      localPeerId: local.peerId,
      grantVerificationPublicKeyMultibase: publicKeyMultibase,
      now: () => 2_000,
    });

    await expect(authorizer.canOpenProtocol({
      remotePeerId: remote.peerId,
      protocol: '/memeloop/rpc/2.0.0',
      direction: 'outbound',
      presentedGrant: grant,
    })).resolves.toBe(true);
  });

  it.each([0, 2])('rejects devices revoked at timestamp %s and mismatched grants', async revokedAt => {
    const local = await createDeviceIdentity('desktop', 'local');
    const remote = await createDeviceIdentity('cli', 'remote');
    const { grant, publicKeyMultibase } = await createGrant({
      subjectPeerId: remote.peerId,
      allowedPeerId: 'different-peer',
    });
    const authorizer = new CloudDeviceAuthorizer({
      localPeerId: local.peerId,
      grantVerificationPublicKeyMultibase: publicKeyMultibase,
      getTrustedDevice: (peerId) => peerId === 'trusted-peer' ? trustedDevice({ revokedAt }) : undefined,
      now: () => 2_000,
    });

    await expect(authorizer.canOpenProtocol({
      remotePeerId: 'trusted-peer',
      protocol: '/memeloop/sync/2.0.0',
    })).resolves.toBe(false);

    await expect(authorizer.canOpenProtocol({
      remotePeerId: remote.peerId,
      protocol: '/memeloop/sync/2.0.0',
      direction: 'inbound',
      presentedGrant: grant,
    })).resolves.toBe(false);
  });
});
