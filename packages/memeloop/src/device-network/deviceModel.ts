import { linkAbortSignals } from '../agent-management/abortSignals.js';
import type { AgentModelConfig } from '../agent/types.js';
import { applyProviderModelRouteDefaults, type ResolvedAgentModelRoute } from '../llm/prepareModelRequest.js';
import type { ProviderAccountConfig } from '../llm/providerAccount.js';
import { isProviderApiMode, normalizeProviderModelRoutes, type ProviderModelRoute } from '../llm/providerRegistry.js';
import { resolveConversationCacheKey } from '../llm/request.js';
import { assertPortableLlmStreamPart, PORTABLE_LLM_STREAM_LIMITS, type PortableLlmStreamPart } from '../llm/response.js';
import { streamLlm } from '../loopAPI/agent-tool-loop/llmStream.js';
import { AGENT_RUN_ERROR_MESSAGE_KEYS, AgentRunFailure, createAgentRunError, isAgentRunFailure } from '../runState.js';
import type { ILLMProvider } from '../types.js';
import { decodeModelRequest, encodeModelRequest, isConversationModelProviderId, publicModelAccounts } from './deviceModelWire.js';
import { bindFramedStreamLifecycle } from './framedStreamLifecycle.js';
import { createJsonFrameReader, encodeJsonFrames } from './jsonFrame.js';
import type { DeviceNetworkService, MemeLoopDuplexStream } from './types.js';

export const DEVICE_MODEL_PROTOCOL = '/memeloop/model/1.0.0' as const;

type Network = Pick<DeviceNetworkService, 'openStream'>;
interface ConversationModelSelection {
  conversationId: string;
  providerId: string;
  modelId: string;
}
type Operation =
  | { operation: 'list' }
  | { operation: 'chat'; request: unknown }
  | ({ operation: 'resolve-conversation' } & ConversationModelSelection)
  | { operation: 'chat-conversation'; conversationId: string; runId: string; request: unknown };

export interface ConversationModelHost {
  isPaired(peerId: string): boolean | Promise<boolean>;
  /** Authenticate the executor and persisted selection on both calls; require a live owned run for chat. */
  resolve(input: ConversationModelSelection & { remotePeerId: string; runId?: string; signal: AbortSignal }): Promise<ResolvedAgentModelRoute>;
}

interface HandlerOptions {
  conversation?: ConversationModelHost;
  isSharedWith(peerId: string): boolean | Promise<boolean>;
  listAccounts(): Promise<readonly ProviderAccountConfig[]>;
  resolveLocal(selection: AgentModelConfig): Promise<ResolvedAgentModelRoute>;
}
export interface DeviceModelStreamHandler {
  (input: { remotePeerId: string; stream: MemeLoopDuplexStream }): Promise<void>;
  revoke(peerId: string): void;
}

const REQUEST_BYTES = 40 * 1024 * 1024;
const RESPONSE_BYTES = 4 * 1024 * 1024;
const DIRECTORY_MS = 10_000;
const INFERENCE_SETUP_MS = 10 * 60_000;
const RESPONSE_FRAME_MS = 10 * 60_000;
const remoteProviders = new WeakSet<ILLMProvider>();

function unavailable(): Error {
  return new Error('device_model_unavailable');
}

/** Bound setup and directory requests. Inference retains cancellation, not a clock. */
function deadline(ms: number, signal?: AbortSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(unavailable());
  }, ms);
  const linked = linkAbortSignals(controller.signal, signal);
  const { signal: lifetime } = linked;
  return {
    controller,
    signal: lifetime,
    beginInference() {
      lifetime.throwIfAborted();
      clearTimeout(timer);
    },
    // Secret stores and host registry lookups do not take an AbortSignal.
    // A revoked call must not remain registered waiting for one to settle.
    async wait<T>(operation: Promise<T> | T): Promise<T> {
      let rejectAbort: () => void = () => {};
      const aborted = new Promise<never>((_, reject) => {
        rejectAbort = () => {
          reject(unavailable());
        };
        lifetime.addEventListener('abort', rejectAbort, { once: true });
        if (lifetime.aborted) rejectAbort();
      });
      try {
        return await Promise.race([aborted, operation]);
      } finally {
        lifetime.removeEventListener('abort', rejectAbort);
      }
    },
    dispose() {
      clearTimeout(timer);
      linked.cleanup();
    },
  };
}

async function* exchange(network: Network, peerId: string, operation: Operation, signal?: AbortSignal): AsyncGenerator {
  const inference = operation.operation === 'chat' || operation.operation === 'chat-conversation';
  const call = deadline(inference ? INFERENCE_SETUP_MS : DIRECTORY_MS, signal);
  try {
    call.signal.throwIfAborted();
    const opening = network.openStream(peerId, DEVICE_MODEL_PROTOCOL, { signal: call.signal });
    const stream = await call.wait(opening.then(async opened => {
      if (call.signal.aborted) {
        await opened.abort(unavailable());
        throw unavailable();
      }
      return opened;
    }));
    const lifecycle = bindFramedStreamLifecycle(stream, call.signal, unavailable());
    // libp2p signals a clean close before buffered frames and EOF are drained.
    // Let the decoder validate EOF (including a required finish); resets and
    // shutdown must interrupt even a source blocked waiting for its first byte.
    const disconnected = () => {
      const reason: unknown = stream.signal?.reason;
      if (reason instanceof Error && reason.message === 'device_stream_closed') return;
      call.controller.abort(unavailable());
    };
    stream.signal?.addEventListener('abort', disconnected, { once: true });
    if (stream.signal?.aborted) disconnected();
    let completed = false;
    try {
      call.signal.throwIfAborted();
      await call.wait(stream.sink(encodeJsonFrames([operation], REQUEST_BYTES)));
      if (inference) call.beginInference();
      yield* createJsonFrameReader(stream.source, {
        maxPayloadBytes: RESPONSE_BYTES,
        waitForFrameStart: inference,
        idleTimeoutMs: inference ? 90_000 : DIRECTORY_MS,
        totalTimeoutMs: inference ? RESPONSE_FRAME_MS : DIRECTORY_MS,
        signal: call.signal,
        abort: error => lifecycle.abort(error),
      });
      completed = true;
    } finally {
      stream.signal?.removeEventListener('abort', disconnected);
      lifecycle.dispose();
      if (!completed) await lifecycle.abort(unavailable()).catch(() => undefined);
      else await stream.close().catch(() => undefined);
    }
  } catch {
    signal?.throwIfAborted();
    throw unavailable();
  } finally {
    call.dispose();
  }
}

export async function listDeviceModelAccounts(
  network: Network,
  peerId: string,
  signal?: AbortSignal,
): Promise<readonly ProviderAccountConfig[]> {
  let result: readonly ProviderAccountConfig[] | undefined;
  for await (const frame of exchange(network, peerId, { operation: 'list' }, signal)) {
    if (result || !Array.isArray(frame)) throw unavailable();
    try {
      result = publicModelAccounts(frame);
    } catch {
      throw unavailable();
    }
  }
  if (!result) throw unavailable();
  return result;
}

const modelFailures = ['MODEL_NOT_FOUND', 'PROVIDER_AUTH_MISSING', 'PROVIDER_UNAVAILABLE', 'RATE_LIMITED', 'INVALID_REQUEST'] as const;

/** Only a public code crosses the device boundary. Settings and diagnostics belong to the owner. */
async function* ownerFrames(parts: AsyncIterable<PortableLlmStreamPart>) {
  try {
    yield* modelParts(parts);
  } catch (error) {
    if (!isAgentRunFailure(error)) throw error;
    const code = modelFailures.find(value => value === error.agentRunError.code);
    if (!code) throw error;
    yield { type: 'model-error', code };
  }
}

/** Preserve part boundaries, including tool-input and usage events. A model
 * cannot execute tools on the owner's behalf or inject tool results. */
async function* modelParts(source: AsyncIterable<unknown>): AsyncGenerator<PortableLlmStreamPart> {
  let count = 0;
  let bytes = 0;
  const encoder = new TextEncoder();
  let usage = false;
  let finish: PortableLlmStreamPart | undefined;
  for await (const part of source) {
    if (!finish && part && typeof part === 'object' && 'type' in part && part.type === 'model-error' && 'code' in part) {
      const code = modelFailures.find(value => value === part.code);
      if (!code) throw unavailable();
      throw new AgentRunFailure(createAgentRunError({
        code,
        messageKey: AGENT_RUN_ERROR_MESSAGE_KEYS[code],
        retryable: code === 'RATE_LIMITED' || code === 'PROVIDER_UNAVAILABLE',
      }));
    }
    try {
      assertPortableLlmStreamPart(part);
    } catch {
      throw unavailable();
    }
    if (finish || ++count > PORTABLE_LLM_STREAM_LIMITS.parts || part.type === 'tool-result') throw unavailable();
    bytes += encoder.encode(JSON.stringify(part)).byteLength;
    if (bytes > PORTABLE_LLM_STREAM_LIMITS.aggregateBytes) throw unavailable();
    if (part.type === 'usage') {
      if (usage) throw unavailable();
      usage = true;
    }
    if (part.type === 'finish') finish = part;
    else yield part;
  }
  if (!finish) throw unavailable();
  yield finish;
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && value.trim() === value && !/\p{Cc}/u.test(value);
}

/** Fetch only one explicitly selected public route. No catalog, account, URL or provider defaults. */
export async function requestConversationModel(
  network: Network,
  peerId: string,
  selection: ConversationModelSelection,
): Promise<ProviderModelRoute> {
  const { conversationId, providerId, modelId } = selection;
  if (!identifier(conversationId) || !isConversationModelProviderId(providerId) || !identifier(modelId)) throw unavailable();
  let result: ProviderModelRoute | undefined;
  for await (const frame of exchange(network, peerId, { operation: 'resolve-conversation', conversationId, providerId, modelId })) {
    if (
      result || !frame || typeof frame !== 'object' || Object.keys(frame).length !== 5 ||
      !('conversationId' in frame) || frame.conversationId !== conversationId ||
      !('providerId' in frame) || frame.providerId !== providerId || !('modelId' in frame) || frame.modelId !== modelId ||
      !('wireModelId' in frame) || !identifier(frame.wireModelId) || !('apiMode' in frame) || !isProviderApiMode(frame.apiMode)
    ) throw unavailable();
    result = normalizeProviderModelRoutes([{ modelId, wireModelId: frame.wireModelId, apiMode: frame.apiMode }])[0];
  }
  if (!result) throw unavailable();
  return result;
}

export function createDeviceModelProvider(
  network: Network,
  peerId: string,
  providerId: string,
  scope?: { conversationId: string; runId: string },
): ILLMProvider {
  const provider: ILLMProvider = {
    name: providerId,
    async *chat(request) {
      if (request.providerId !== providerId || !!scope !== isConversationModelProviderId(providerId)) throw unavailable();
      if (scope && (request.conversationId !== scope.conversationId || !identifier(scope.runId))) throw unavailable();
      const operation: Operation = scope
        ? { operation: 'chat-conversation', conversationId: scope.conversationId, runId: scope.runId, request: encodeModelRequest(request) }
        : { operation: 'chat', request: encodeModelRequest(request) };
      yield* modelParts(exchange(network, peerId, operation, request.signal));
    },
  };
  remoteProviders.add(provider);
  return provider;
}

async function readOperation(stream: MemeLoopDuplexStream, signal: AbortSignal): Promise<Operation> {
  let operation: Operation | undefined;
  for await (
    const frame of createJsonFrameReader(stream.source, {
      signal,
      maxPayloadBytes: REQUEST_BYTES,
      idleTimeoutMs: DIRECTORY_MS,
      totalTimeoutMs: 30_000,
    })
  ) {
    if (operation || !frame || typeof frame !== 'object' || !('operation' in frame)) throw unavailable();
    const length = Object.keys(frame).length;
    if (frame.operation === 'list' && length === 1) operation = { operation: 'list' };
    else if (frame.operation === 'chat' && length === 2 && 'request' in frame) operation = { operation: 'chat', request: frame.request };
    else if (
      frame.operation === 'resolve-conversation' && length === 4 &&
      'conversationId' in frame && identifier(frame.conversationId) && 'providerId' in frame && isConversationModelProviderId(frame.providerId) &&
      'modelId' in frame && identifier(frame.modelId)
    ) {
      operation = { operation: 'resolve-conversation', conversationId: frame.conversationId, providerId: frame.providerId, modelId: frame.modelId };
    } else if (
      frame.operation === 'chat-conversation' && length === 4 && 'request' in frame &&
      'conversationId' in frame && identifier(frame.conversationId) && 'runId' in frame && identifier(frame.runId)
    ) {
      operation = { operation: 'chat-conversation', conversationId: frame.conversationId, runId: frame.runId, request: frame.request };
    } else throw unavailable();
  }
  if (!operation) throw unavailable();
  return operation;
}

/** The caller identity comes from the authenticated, locally paired
 * connection, never from the request body. Sharing is a separate opt-in. */
export function createDeviceModelStreamHandler(options: HandlerOptions): DeviceModelStreamHandler {
  const active = new Map<string, Set<AbortController>>();
  const handle: DeviceModelStreamHandler = async ({ remotePeerId, stream }) => {
    const call = deadline(INFERENCE_SETUP_MS, stream.signal);
    // A normal remote close also ends stream.signal. Only initiate a reset
    // for local revocation or expiry, never in response to that close.
    const lifecycle = bindFramedStreamLifecycle(stream, call.controller.signal, unavailable());
    const pending = active.get(remotePeerId) ?? new Set<AbortController>();
    pending.add(call.controller);
    active.set(remotePeerId, pending);
    const authorize = async (scoped = false) => {
      call.signal.throwIfAborted();
      const allowed = scoped ? options.conversation?.isPaired(remotePeerId) : options.isSharedWith(remotePeerId);
      if (await call.wait(allowed) !== true) throw unavailable();
      call.signal.throwIfAborted();
    };
    try {
      await authorize(!!options.conversation);
      const operation = await readOperation(stream, call.signal);
      call.signal.throwIfAborted();
      if (operation.operation === 'resolve-conversation' || operation.operation === 'chat-conversation') {
        if (!options.conversation) throw unavailable();
        const { conversationId } = operation;
        const request = operation.operation === 'chat-conversation' ? decodeModelRequest(operation.request) : undefined;
        const providerId = operation.operation === 'resolve-conversation' ? operation.providerId : request?.providerId;
        const modelId = operation.operation === 'resolve-conversation' ? operation.modelId : request?.logicalModelId;
        if (!isConversationModelProviderId(providerId) || !identifier(modelId) || (request && request.conversationCacheKey !== resolveConversationCacheKey({ conversationId }))) {
          throw unavailable();
        }
        const route = await call.wait(options.conversation.resolve({
          remotePeerId,
          conversationId,
          providerId,
          modelId,
          signal: call.signal,
          ...(operation.operation === 'chat-conversation' && { runId: operation.runId }),
        }));
        if (
          route.remote || route.ownerPeerId !== undefined || remoteProviders.has(route.provider) ||
          route.providerId !== providerId || route.modelId !== modelId
        ) throw unavailable();
        await authorize(true);
        const { wireModelId, apiMode } = route;
        if (!request) {
          await stream.sink(encodeJsonFrames([{ conversationId, providerId, modelId, wireModelId, apiMode }], RESPONSE_BYTES));
          return;
        }
        if (request.wireModelId !== wireModelId || request.apiMode !== apiMode) throw unavailable();
        const { conversationCacheKey: _cache, ...fields } = request;
        call.beginInference();
        const parts = streamLlm(route.provider, { ...fields, conversationId, signal: call.signal });
        await call.wait(stream.sink(encodeJsonFrames(ownerFrames(parts), RESPONSE_BYTES)));
        return;
      }
      if (options.conversation) await authorize();
      const accounts = publicModelAccounts(await call.wait(options.listAccounts()));
      await authorize();
      if (operation.operation === 'list') {
        await stream.sink(encodeJsonFrames([accounts], RESPONSE_BYTES));
        return;
      }
      const request = decodeModelRequest(operation.request);
      const { providerId, logicalModelId: modelId, wireModelId, apiMode } = request;
      const advertised = accounts.find(account => account.providerId === providerId)?.models.find(model => model.modelId === modelId);
      if (!advertised || advertised.wireModelId !== wireModelId || advertised.apiMode !== apiMode) throw unavailable();
      const route = await call.wait(options.resolveLocal({ providerId, modelId }));
      if (
        route.remote || route.ownerPeerId !== undefined || remoteProviders.has(route.provider) ||
        route.providerId !== providerId || route.modelId !== modelId || route.wireModelId !== wireModelId || route.apiMode !== apiMode
      ) throw unavailable();
      await authorize();
      const local = applyProviderModelRouteDefaults(route, { ...request, signal: call.signal });
      call.beginInference();
      const parts = streamLlm(route.provider, local);
      await call.wait(stream.sink(encodeJsonFrames(ownerFrames(parts), RESPONSE_BYTES)));
    } catch {
      // Do not serialize upstream SDK errors, auth headers, endpoints or causes.
      if (!stream.signal?.aborted) await lifecycle.abort(unavailable()).catch(() => undefined);
      throw unavailable();
    } finally {
      pending.delete(call.controller);
      if (!pending.size) active.delete(remotePeerId);
      lifecycle.dispose();
      call.controller.abort();
      call.dispose();
      await stream.close().catch(() => undefined);
    }
  };
  handle.revoke = peerId => {
    for (const controller of active.get(peerId) ?? []) controller.abort(unavailable());
  };
  return handle;
}
