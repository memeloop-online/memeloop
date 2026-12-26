import type {
  DeviceAuthorizer,
  DeviceConnectionGrant,
  DeviceNetworkService,
  DeviceStreamOptions,
  DeviceSyncOptions,
  FullAgentStorage,
  SyncResult,
} from 'memeloop/device-network/portable';
import {
  AGENT_DEVICE_RPC_METHODS,
  type ChatSyncEngine,
  CONVERSATION_TOOLS_RPC_METHODS,
  createAgentDeviceRpcRequestId,
  isLibp2pRpcResponse,
  LIBP2P_RPC_REQUEST_TYPE,
  parseAgentDeviceRpcResponse,
} from 'memeloop/device-network/portable';
import { DEVICE_SYNC_MAX_PASSES, RPC_PROTOCOL, SYNC_TOTAL_TIMEOUT_MS } from './protocolConstants.js';
import { abortSignalError, elapsedMilliseconds, linkedTimeoutController, raceWithAbortSignal, readStreamJson, writeStreamJson } from './streamIO.js';
import { requestedConversationIdsForGrant } from './syncParameters.js';

interface PeerSyncHost {
  authorizer: DeviceAuthorizer;
  storage: FullAgentStorage | undefined;
  createDeviceSyncEngine(peerId: string, grant: DeviceConnectionGrant | undefined, conversationIds: string[] | undefined): ChatSyncEngine;
}

// Only execution requests may be silent while the remote handler works.
// Discovery, cancellation, status and arbitrary registered methods stay bounded.
const executionMethods = new Set<string>([
  AGENT_DEVICE_RPC_METHODS.runTurn,
  AGENT_DEVICE_RPC_METHODS.send,
  AGENT_DEVICE_RPC_METHODS.continueConversation,
  AGENT_DEVICE_RPC_METHODS.retryTurn,
  CONVERSATION_TOOLS_RPC_METHODS.execute,
  CONVERSATION_TOOLS_RPC_METHODS.child,
  CONVERSATION_TOOLS_RPC_METHODS.invokeHook,
]);

export async function sendRpc<T>(
  host: Pick<DeviceNetworkService, 'openStream'>,
  peerId: string,
  method: string,
  parameters: unknown,
  options: DeviceStreamOptions = {},
): Promise<T> {
  const { presentedGrant, signal } = options;
  signal?.throwIfAborted();
  const stream = await host.openStream(peerId, RPC_PROTOCOL, options);
  const request = {
    type: LIBP2P_RPC_REQUEST_TYPE,
    id: createAgentDeviceRpcRequestId(),
    method,
    params: parameters,
    grant: presentedGrant,
  };
  let response: unknown;
  try {
    signal?.throwIfAborted();
    const writing = writeStreamJson(stream, request);
    await (signal ? raceWithAbortSignal(writing, signal) : writing);
    response = await readStreamJson(stream, { signal, waitForExecution: executionMethods.has(method) });
    signal?.throwIfAborted();
  } catch (error) {
    const failure = signal?.aborted
      ? abortSignalError(signal)
      : error instanceof Error
      ? error
      : new Error('rpc_stream_failed', { cause: error });
    await stream.abort(failure);
    throw failure;
  } finally {
    await stream.close().catch(() => undefined);
  }
  if (!isLibp2pRpcResponse(response)) throw new Error('invalid_rpc_response');
  if (response.id !== request.id) throw new Error('rpc_response_id_mismatch');
  if (!response.ok) throw new Error(response.error.code);
  // Raw sendRpc callers must not receive a legacy or host-enriched Persona.
  if (method === AGENT_DEVICE_RPC_METHODS.getDefinitions) parseAgentDeviceRpcResponse(method, response.result);
  return response.result as T;
}

export async function syncWithDevice(host: PeerSyncHost, peerId: string, options: DeviceSyncOptions = {}): Promise<SyncResult> {
  const startedAt = Date.now();
  const externalSignal = options.signal ?? new AbortController().signal;
  externalSignal.throwIfAborted();
  const overall = linkedTimeoutController(
    externalSignal,
    SYNC_TOTAL_TIMEOUT_MS,
    'sync_total_timeout',
  );
  const progress = {
    passes: 0,
    peers: 0,
    frontierPages: 0,
    pages: 0,
    events: 0,
    bytes: 0,
    elapsedMs: 0,
  };
  const { presentedGrant } = options;
  try {
    const authorized = await raceWithAbortSignal(
      host.authorizer.canOpenProtocol({
        remotePeerId: peerId,
        protocol: '/memeloop/sync/2.0.0',
        direction: 'outbound',
        presentedGrant,
      }),
      overall.signal,
    );
    if (!authorized) throw new Error('device_not_trusted');
    externalSignal.throwIfAborted();
    if (!host.storage) throw new Error('sync_storage_not_configured');
    const conversationIds = requestedConversationIdsForGrant(
      presentedGrant,
      options.conversationIds,
    );
    // A call owns its engine and AbortSignal. Reusing an in-flight engine across
    // Cloud configuration generations would make the first caller's signal win
    // ChatSyncEngine's pass coalescing and could let stale work outlive its
    // generation. Durable frontiers plus bounded discovery make a fresh engine
    // safe after cancellation or process restart.
    const engine = host.createDeviceSyncEngine(peerId, presentedGrant, conversationIds);
    while (progress.passes < DEVICE_SYNC_MAX_PASSES) {
      externalSignal.throwIfAborted();
      overall.signal.throwIfAborted();
      const pass = await raceWithAbortSignal(
        engine.syncOnce({ signal: overall.signal }),
        overall.signal,
      );
      progress.passes += 1;
      progress.peers += pass.progress.peers;
      progress.frontierPages += pass.progress.frontierPages;
      progress.pages += pass.progress.pages;
      progress.events += pass.progress.events;
      progress.bytes += pass.progress.bytes;
      if (pass.complete) {
        progress.elapsedMs = elapsedMilliseconds(startedAt);
        return {
          ok: true,
          peerId,
          syncedAt: Date.now(),
          complete: true,
          progress,
        };
      }
      if (!pass.continuation) throw new Error(`event_sync_incomplete:${peerId}`);
    }
    progress.elapsedMs = elapsedMilliseconds(startedAt);
    return {
      ok: true,
      peerId,
      syncedAt: Date.now(),
      complete: false,
      progress,
      continuation: {
        reason: 'pass-limit',
        resumeFrom: 'durable-frontier',
      },
    };
  } catch (error) {
    externalSignal.throwIfAborted();
    if (overall.signal.aborted) {
      progress.elapsedMs = elapsedMilliseconds(startedAt);
      return {
        ok: true,
        peerId,
        syncedAt: Date.now(),
        complete: false,
        progress,
        continuation: {
          reason: 'time-limit',
          resumeFrom: 'durable-frontier',
        },
      };
    }
    throw error;
  } finally {
    overall.dispose();
  }
}
