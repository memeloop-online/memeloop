import { AgentRunRequestConflictError } from '../runState.js';
import type { MemeLoopRuntime } from '../runtime.js';
import {
  readBridgeJson,
  SESSION_BRIDGE_LIMITS,
  type SessionBridgeOperation,
  type SessionBridgeRun,
  type SessionBridgeStatus,
  terminal,
  validBridgeId,
  validBridgeState,
} from './sessionBridge.js';
import { createBridgeStreams } from './sessionBridgeStream.js';

export interface SessionBridgeSession {
  conversationId: string;
  /** Optional host-pinned profile; otherwise the runtime uses persisted conversation metadata. */
  definitionId?: string;
  /** Verified runtime identity, never an ID supplied by the page or a fallback to the local user. */
  requestPeerId: string;
}

export interface SessionBridgeHandlerOptions {
  runtime: Pick<MemeLoopRuntime, 'sendMessage' | 'getRunStatus' | 'cancelRun' | 'subscribeToUpdates'>;
  /** Authenticate and authorize this operation for one host-selected session. Return null to deny. */
  authorize: (request: Request, operation: SessionBridgeOperation) => SessionBridgeSession | null | Promise<SessionBridgeSession | null>;
}

type Command =
  | { operation: 'send'; requestId: string; message: string }
  | ({ operation: 'watch' | 'stop' | 'status' } & SessionBridgeRun);

function isCommand(input: unknown): input is Command {
  if (
    !input || typeof input !== 'object' || Object.keys(input).length !== 3 ||
    !('operation' in input) || !('requestId' in input) || !validBridgeId(input.requestId)
  ) return false;
  if (input.operation === 'send') return 'message' in input && typeof input.message === 'string' && !!input.message.trim();
  return (input.operation === 'status' || input.operation === 'watch' || input.operation === 'stop') &&
    'runId' in input && validBridgeId(input.runId);
}

function response(status: number, result?: SessionBridgeStatus | ReadableStream<Uint8Array>): Response {
  const stream = result instanceof ReadableStream;
  return new Response(stream ? result : JSON.stringify(result ?? { error: 'session_bridge_failed' }), {
    status,
    headers: {
      'Content-Type': stream ? 'application/x-ndjson; charset=utf-8' : 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Accel-Buffering': 'no',
    },
  });
}

/**
 * Mount once on a host-owned route. The host still owns authentication, admission/rate limits
 * and its HTTP deadlines. No CORS grant, runtime creation, execution queue or implicit stop.
 */
export function createSessionBridgeHandler({ runtime, authorize }: SessionBridgeHandlerOptions): (request: Request) => Promise<Response> {
  const streams = createBridgeStreams(runtime);
  let pending = 0;

  return async request => {
    if (request.method !== 'POST') return response(405);
    const origin = request.headers.get('origin');
    const site = request.headers.get('sec-fetch-site');
    if (
      (origin !== null && (origin === 'null' || origin !== new URL(request.url).origin)) ||
      (site !== null && site !== 'same-origin' && site !== 'none')
    ) return response(403);
    if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') return response(415);
    if (Number(request.headers.get('content-length')) > SESSION_BRIDGE_LIMITS.requestBytes) return response(413);
    if (pending >= SESSION_BRIDGE_LIMITS.streams) return response(429);
    pending++;
    try {
      let command: unknown;
      try {
        command = await readBridgeJson(request.body, request.signal);
      } catch (error) {
        return response(error instanceof RangeError ? 413 : 400);
      }
      if (!isCommand(command) || request.signal.aborted) return response(400);
      const session = await authorize(request, command.operation);
      if (!session) return response(403);
      const { conversationId, requestPeerId, definitionId } = session;
      const ids = definitionId === undefined ? [conversationId, requestPeerId] : [conversationId, requestPeerId, definitionId];
      if (!ids.every(id => typeof id === 'string' && id.length > 0 && id.trim() === id && id.length <= 512)) return response(403);
      if (request.signal.aborted) return response(400);

      // The runtime ledger is keyed by peer + request, including requests made outside this bridge.
      const { requestId } = command;
      const runtimeRequestId = `session-bridge:${requestId}`;
      const readOwnedRun = async (runId: string) => {
        const run = await runtime.getRunStatus(runId);
        if (
          !run || run.runId !== runId || run.conversationId !== conversationId || run.requestPeerId !== requestPeerId ||
          (definitionId !== undefined && run.definitionId !== definitionId) || run.requestId !== runtimeRequestId || !validBridgeState(run.state)
        ) return undefined;
        return { status: { requestId, runId, state: run.state }, startedAt: run.startedAt };
      };

      if (command.operation === 'send') {
        const capture = streams.capture(conversationId);
        try {
          const handle = await runtime.sendMessage({
            conversationId,
            requestPeerId,
            requestId: runtimeRequestId,
            message: command.message,
            ...(definitionId !== undefined && { definitionId }),
          });
          if (handle.conversationId !== conversationId || handle.requestId !== runtimeRequestId || !validBridgeId(handle.runId)) return response(502);
          const owned = await readOwnedRun(handle.runId);
          if (!owned) return response(502);
          capture.retain(owned.status, requestPeerId, owned.startedAt);
          return response(200, owned.status);
        } finally {
          capture.discardUnbound();
        }
      }

      const { runId } = command;
      const readStatus = async () => (await readOwnedRun(runId))?.status;
      const status = await readStatus();
      if (!status) return response(404);
      if (request.signal.aborted) return response(400);
      if (command.operation === 'watch') {
        const stream = streams.watch(status, { conversationId, requestPeerId }, request.signal, readStatus);
        return stream ? response(200, stream) : response(429);
      }
      if (command.operation === 'stop' && !terminal(status.state)) {
        await runtime.cancelRun(runId);
        const current = await readStatus();
        return current ? response(200, current) : response(404);
      }
      return response(200, status);
    } catch (error) {
      return response(error instanceof AgentRunRequestConflictError ? 409 : 500);
    } finally {
      pending--;
    }
  };
}
