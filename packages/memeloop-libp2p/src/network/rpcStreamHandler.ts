import type { Stream } from '@libp2p/interface';
import type { DeviceAuthorizer } from 'memeloop/device-network/portable';
import {
  AGENT_DEVICE_RPC_METHODS,
  deviceConnectionGrantAllowsRpc,
  isLibp2pRpcRequest,
  LIBP2P_RPC_RESPONSE_TYPE,
  parseAgentDeviceRpcResponse,
} from 'memeloop/device-network/portable';
import type { Libp2pDeviceNetworkServiceOptions } from './networkTypes.js';
import { RPC_IDLE_TIMEOUT_MS, RPC_MESSAGE_MAX_BYTES, RPC_PROTOCOL, RPC_TOTAL_TIMEOUT_MS } from './protocolConstants.js';
import { rpcErrorCode } from './protocolErrors.js';
import { rpcGrantResources } from './rpcGrantResources.js';
import { abortLibp2pStreamOnce, abortSignalError, raceWithAbortSignal, readJsonMessage, writeJsonMessage } from './streamIO.js';

export async function handleRpcStream(
  host: { authorizer: DeviceAuthorizer; options: Pick<Libp2pDeviceNetworkServiceOptions, 'rpcHandler' | 'rpcMethods' | 'resolveRunGrantResources'> },
  stream: Stream,
  remotePeerId: string,
  remoteMultiaddr?: string,
  stopSignal?: AbortSignal,
): Promise<void> {
  const requestAbort = new AbortController();
  const { signal } = requestAbort;
  const onStop = (): void => {
    if (!stopSignal || signal.aborted) return;
    const error = abortSignalError(stopSignal);
    requestAbort.abort(error);
    abortLibp2pStreamOnce(stream, error);
  };
  let responseFinished = false;
  const onStreamClose = (event: Event): void => {
    if (responseFinished || requestAbort.signal.aborted) return;
    const closeEvent = event as Event & { error?: Error };
    requestAbort.abort(closeEvent.error ?? new Error('rpc_stream_closed'));
  };
  stream.addEventListener?.('close', onStreamClose, { once: true });
  stopSignal?.addEventListener('abort', onStop, { once: true });
  let requestId = 'unknown';
  try {
    if (stopSignal?.aborted) {
      onStop();
      return;
    }
    // Cloud authorization needs request.grant, which v2 carries inside this bounded frame.
    const request = await readJsonMessage<unknown>(
      stream,
      RPC_MESSAGE_MAX_BYTES,
      RPC_IDLE_TIMEOUT_MS,
      RPC_TOTAL_TIMEOUT_MS,
      signal,
    );
    requestAbort.signal.throwIfAborted();
    if (!isLibp2pRpcRequest(request)) throw new Error('invalid_rpc_request');
    requestId = request.id;
    const authorized = await raceWithAbortSignal(
      host.authorizer.canOpenProtocol({
        remotePeerId,
        protocol: RPC_PROTOCOL,
        direction: 'inbound',
        presentedGrant: request.grant,
      }),
      signal,
    );
    signal.throwIfAborted();
    if (!authorized) throw new Error('device_not_trusted');
    const grantResources = await raceWithAbortSignal(
      rpcGrantResources({
        method: request.method,
        parameters: request.params,
        remotePeerId,
        presentedGrant: request.grant,
        resolveRunGrantResources: host.options.resolveRunGrantResources,
        rpcMethods: host.options.rpcMethods,
      }),
      signal,
    );
    signal.throwIfAborted();
    if (request.grant) {
      if (
        grantResources.requiresAllConversations &&
        request.grant.conversationScope.mode !== 'all'
      ) throw new Error('device_grant_rpc_scope_violation');
      if (
        grantResources.requiresAllDefinitions &&
        request.grant.definitionScope.mode !== 'all'
      ) throw new Error('device_grant_rpc_scope_violation');
      if (
        !deviceConnectionGrantAllowsRpc(request.grant, {
          method: request.method,
          ...(grantResources.conversationId
            ? { conversationId: grantResources.conversationId }
            : {}),
          ...(grantResources.definitionId ? { definitionId: grantResources.definitionId } : {}),
        })
      ) throw new Error('device_grant_rpc_scope_violation');
    }
    if (!host.options.rpcHandler) throw new Error('rpc_handler_not_configured');
    const result = await raceWithAbortSignal(
      host.options.rpcHandler({
        remotePeerId,
        remoteMultiaddr,
        method: request.method,
        parameters: request.params,
        presentedGrant: request.grant,
        signal,
      }),
      signal,
    );
    requestAbort.signal.throwIfAborted();
    // A custom rpcHandler cannot export the executing host's private definition.
    if (request.method === AGENT_DEVICE_RPC_METHODS.getDefinitions) parseAgentDeviceRpcResponse(request.method, result);
    await writeJsonMessage(
      stream,
      {
        type: LIBP2P_RPC_RESPONSE_TYPE,
        id: request.id,
        ok: true,
        result,
      },
      RPC_MESSAGE_MAX_BYTES,
    );
  } catch (error) {
    if (!requestAbort.signal.aborted) {
      await writeJsonMessage(
        stream,
        {
          type: LIBP2P_RPC_RESPONSE_TYPE,
          id: requestId,
          ok: false,
          error: { code: rpcErrorCode(error) },
        },
        RPC_MESSAGE_MAX_BYTES,
      ).catch(() => undefined);
    }
  } finally {
    responseFinished = true;
    stopSignal?.removeEventListener('abort', onStop);
    stream.removeEventListener?.('close', onStreamClose);
    await stream.close().catch(() => undefined);
  }
}
