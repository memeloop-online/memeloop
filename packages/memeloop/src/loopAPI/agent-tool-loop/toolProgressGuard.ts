import { domainSeparatedCanonicalJsonBytes } from '../../encoding/canonicalJson.js';
import { portableSha256Hex, type Sha256HexProvider } from '../../storage/atomicAgentRetry.js';

import { decideToolProgress } from './defaultWorkflow.js';

export interface ToolProgressCall {
  readonly toolId: string;
  readonly parameters: unknown;
}

export interface ToolProgressGuardState {
  lastCallSignature?: string;
  repeatedCalls: number;
  lastToolIdBatchSignature?: string;
  consecutiveUnprogressedBatches: number;
  lastProgressFingerprint?: string;
}

export interface ToolProgressGuardOptions {
  decide?: typeof decideToolProgress;
  exactRepeatThreshold?: number;
  sameToolWithoutProgressThreshold?: number;
  sha256Hex?: Sha256HexProvider;
  signal?: AbortSignal;
}

export type ToolProgressGuardDecision = { blocked: false } | { blocked: true; message: string };

export function createToolProgressGuardState(): ToolProgressGuardState {
  return {
    repeatedCalls: 0,
    consecutiveUnprogressedBatches: 0,
  };
}

export async function fingerprintToolCalls(
  calls: readonly ToolProgressCall[],
  sha256Hex: Sha256HexProvider = portableSha256Hex,
  signal?: AbortSignal,
): Promise<string> {
  return digestCanonical(
    'memeloop-tool-call-batch-v2',
    calls.map(call => ({
      parameters: call.parameters,
      toolId: call.toolId,
    })),
    sha256Hex,
    signal,
  );
}

export async function observeToolProgress(
  state: ToolProgressGuardState,
  observation: unknown,
  options: Pick<ToolProgressGuardOptions, 'sha256Hex' | 'signal'> = {},
): Promise<void> {
  const fingerprint = await digestCanonical(
    'memeloop-tool-progress-v1',
    observation,
    options.sha256Hex ?? portableSha256Hex,
    options.signal,
  );
  if (
    state.lastProgressFingerprint !== undefined &&
    state.lastProgressFingerprint !== fingerprint
  ) {
    state.consecutiveUnprogressedBatches = 0;
    state.repeatedCalls = 0;
  }
  state.lastProgressFingerprint = fingerprint;
}

export async function evaluateToolProgressGuard(
  state: ToolProgressGuardState,
  calls: readonly ToolProgressCall[],
  options: ToolProgressGuardOptions = {},
): Promise<ToolProgressGuardDecision> {
  if (calls.length === 0) return { blocked: false };

  const sha256Hex = options.sha256Hex ?? portableSha256Hex;
  const exactSignature = await fingerprintToolCalls(calls, sha256Hex, options.signal);
  const toolIdSignature = await digestCanonical(
    'memeloop-tool-id-batch-v1',
    calls.map(call => call.toolId),
    sha256Hex,
    options.signal,
  );
  // Do not partially advance guard state if either provider call fails or the
  // run is cancelled between digests.
  options.signal?.throwIfAborted();
  state.repeatedCalls = state.lastCallSignature === exactSignature ? state.repeatedCalls + 1 : 1;
  state.lastCallSignature = exactSignature;

  if (state.lastToolIdBatchSignature === toolIdSignature) {
    state.consecutiveUnprogressedBatches += 1;
  } else {
    state.lastToolIdBatchSignature = toolIdSignature;
    state.consecutiveUnprogressedBatches = 1;
  }

  const message = (options.decide ?? decideToolProgress)({
    repeatedCalls: state.repeatedCalls,
    unchangedResults: state.consecutiveUnprogressedBatches,
    exactThreshold: options.exactRepeatThreshold,
    sameToolThreshold: options.sameToolWithoutProgressThreshold,
  });
  return message ? { blocked: true, message } : { blocked: false };
}

async function digestCanonical(
  domain: string,
  value: unknown,
  sha256Hex: Sha256HexProvider,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const bytes = domainSeparatedCanonicalJsonBytes(domain, value, {
    maxDepth: 32,
    maxNodes: 10_000,
    maxStringCodeUnits: 512 * 1_024,
    maxStringBytes: 512 * 1_024,
    maxBytes: 1_048_576,
  });
  let digest: string;
  try {
    digest = await sha256Hex(bytes, signal);
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
  signal?.throwIfAborted();
  if (!/^[\da-f]{64}$/u.test(digest)) {
    throw new Error('tool_progress_sha256_invalid_digest');
  }
  return digest;
}
