import { linkAbortSignals } from '../agent-management/abortSignals.js';
import type { AgentModelConfig } from '../agent/types.js';
import { applyProviderModelRouteDefaults, type ResolvedAgentModelRoute } from '../llm/prepareModelRequest.js';
import type { ProviderAccountConfig } from '../llm/providerAccount.js';
import { assertPortableLlmStreamPart, PORTABLE_LLM_STREAM_LIMITS, type PortableLlmStreamPart } from '../llm/response.js';
import { streamLlm } from '../loopAPI/agent-tool-loop/llmStream.js';
import { AGENT_RUN_ERROR_MESSAGE_KEYS, AgentRunFailure, createAgentRunError, isAgentRunFailure } from '../runState.js';
import type { ILLMProvider } from '../types.js';
import { decodeModelRequest, encodeModelRequest, publicModelAccounts } from './deviceModelWire.js';
import { bindFramedStreamLifecycle } from './framedStreamLifecycle.js';
import { createJsonFrameReader, encodeJsonFrames } from './jsonFrame.js';
import type { DeviceNetworkService, MemeLoopDuplexStream } from './types.js';

export const DEVICE_MODEL_PROTOCOL = '/memeloop/model/1.0.0' as const;

type Network = Pick<DeviceNetworkService, 'openStream'>;
type Operation = { operation: 'list' } | { operation: 'chat'; request: unknown };
interface HandlerOptions {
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
const INFERENCE_MS = 10 * 60_000;
const remoteProviders = new WeakSet<ILLMProvider>();

function unavailable(): Error {
  return new Error('device_model_unavailable');
}

/** One request per stream. Both the requester and the owner independently
 * enforce the wall-clock budget (the frame reader resets after each frame). */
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
  const ms = operation.operation === 'list' ? DIRECTORY_MS : INFERENCE_MS;
  const call = deadline(ms, signal);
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
    let completed = false;
    try {
      call.signal.throwIfAborted();
      await call.wait(stream.sink(encodeJsonFrames([operation], REQUEST_BYTES)));
      yield* createJsonFrameReader(stream.source, {
        maxPayloadBytes: RESPONSE_BYTES,
        idleTimeoutMs: Math.min(ms, 90_000),
        totalTimeoutMs: ms,
        signal: call.signal,
        abort: error => lifecycle.abort(error),
      });
      completed = true;
    } finally {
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

export function createDeviceModelProvider(network: Network, peerId: string, providerId: string): ILLMProvider {
  const provider: ILLMProvider = {
    name: providerId,
    async *chat(request) {
      if (request.providerId !== providerId) throw unavailable();
      const operation = { operation: 'chat', request: encodeModelRequest(request) } as const;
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
    else throw unavailable();
  }
  if (!operation) throw unavailable();
  return operation;
}

/** The caller identity comes from the authenticated, locally paired
 * connection, never from the request body. Sharing is a separate opt-in. */
export function createDeviceModelStreamHandler(options: HandlerOptions): DeviceModelStreamHandler {
  const active = new Map<string, Set<AbortController>>();
  const handle: DeviceModelStreamHandler = async ({ remotePeerId, stream }) => {
    const call = deadline(INFERENCE_MS, stream.signal);
    // A normal remote close also ends stream.signal. Only initiate a reset
    // for local revocation or expiry, never in response to that close.
    const lifecycle = bindFramedStreamLifecycle(stream, call.controller.signal, unavailable());
    const pending = active.get(remotePeerId) ?? new Set<AbortController>();
    pending.add(call.controller);
    active.set(remotePeerId, pending);
    const authorize = async () => {
      call.signal.throwIfAborted();
      if (!await call.wait(options.isSharedWith(remotePeerId))) throw unavailable();
      call.signal.throwIfAborted();
    };
    try {
      await authorize();
      const operation = await readOperation(stream, call.signal);
      call.signal.throwIfAborted();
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
      const parts = streamLlm(route.provider, local);
      await stream.sink(encodeJsonFrames(ownerFrames(parts), RESPONSE_BYTES));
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
