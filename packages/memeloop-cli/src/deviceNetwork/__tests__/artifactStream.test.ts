import { Libp2pDeviceNetworkService } from '@memeloop/libp2p';
import { AGENT_DEVICE_RPC_METHODS } from 'memeloop';
import { expect, it, vi } from 'vitest';
import { SQLiteAgentStorage } from '../../storage/sqliteStorage.js';
import * as authorization from '../authorizer.js';
import { createDaemonArtifactStream } from '../daemonAgentRpc.js';
import { createCliDeviceNetworkService } from '../index.js';

// Capture the actual service registration without starting discovery or listening on a port.
vi.mock('@memeloop/libp2p', () => ({ Libp2pDeviceNetworkService: vi.fn() }));

it('forwards the binary provider and scopes its agent.read check to the stored conversation definition', async () => {
  const storage = new SQLiteAgentStorage({ filename: ':memory:' });
  const authorize = vi.fn(async () => false);
  const bridge = vi.spyOn(authorization, 'authorizeAgentRuntimeRpcWithDeviceAuthorizer').mockReturnValue(authorize);
  try {
    await storage.appendLocalEvent({
      kind: 'metadataPatch',
      eventId: 'create',
      conversationId: 'chat',
      originNodeId: 'cli',
      timestamp: 1,
      patch: { definitionId: 'local-definition' },
    });
    const authorizer = { canOpenProtocol: vi.fn() };
    createCliDeviceNetworkService({
      identity: {
        peerId: 'cli',
        deviceName: 'CLI',
        platform: 'cli',
        createdAt: 1,
        privateKeyRef: 'test',
        privateKeyRawSeedBase64Url: 'test',
        publicKeyMultibase: 'test',
      },
      authorizer,
      artifactStream: createDaemonArtifactStream(storage, authorizer),
    });
    const [{ artifactStream }] = vi.mocked(Libp2pDeviceNetworkService).mock.calls[0];
    await expect(artifactStream!({
      remotePeerId: 'remote',
      sessionId: 'chat',
      artifactId: `sha256:${'a'.repeat(64)}`,
      offset: 0,
      signal: new AbortController().signal,
    })).resolves.toBeUndefined();
    expect(bridge).toHaveBeenCalledWith(authorizer);
    expect(authorize).toHaveBeenCalledWith({
      remotePeerId: 'remote',
      conversationId: 'chat',
      definitionId: 'local-definition',
      permission: 'agent.read',
      method: AGENT_DEVICE_RPC_METHODS.getAttachmentChunk,
      presentedGrant: undefined,
    });
  } finally {
    bridge.mockRestore();
    storage.close();
  }
});
