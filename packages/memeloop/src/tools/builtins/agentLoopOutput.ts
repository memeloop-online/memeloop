import type { AgentLoopStep } from '../../loopAPI/types.js';
import { type AgentClient, waitForCondition } from '../../orchestration/agentClient.js';
import type { AgentOrchestrationClient } from '../../orchestration/client.js';

export function stopUnconfirmed(cause?: unknown) {
  return Object.assign(new Error('background_stop_unconfirmed', { cause }), { code: 'background_stop_unconfirmed' });
}

/** Confirmation must outlive the cancelled work signal. Never interpret expiry as a stop receipt. */
export async function confirmBackgroundStop(confirm: (signal: AbortSignal) => Promise<boolean>): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, 10_000);
  try {
    if (await waitForAbortable(confirm(controller.signal), controller.signal)) return;
  } catch (cause) {
    throw stopUnconfirmed(cause);
  } finally {
    clearTimeout(timer);
  }
  throw stopUnconfirmed();
}

export async function supportsAgentWorkload(client: AgentOrchestrationClient, signal?: AbortSignal): Promise<boolean> {
  try {
    const caps = await waitForAbortable(client.getCapabilities({ signal }), signal);
    signal?.throwIfAborted();
    return caps.operations.includes('apply') && caps.operations.includes('get') &&
      caps.resourceKinds.includes('AgentWorkload') && caps.resourceKinds.includes('AgentRun');
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

export async function waitForChildRun(agents: AgentClient, runName: string, signal?: AbortSignal) {
  let completed: Awaited<ReturnType<AgentClient['getRun']>> | undefined;
  await waitForCondition(
    async () => {
      const run = await waitForAbortable(agents.getRun(runName, undefined, signal), signal);
      const phase = run?.status?.phase;
      if (phase !== 'Completed' && phase !== 'Failed' && phase !== 'Cancelled') return null;
      completed = run;
      return { ...run, status: { conditions: [{ type: 'Terminal', status: 'True' as const }] } };
    },
    { type: 'Terminal', status: 'True' },
    { timeout: Infinity, signal },
  );
  signal?.throwIfAborted();
  if (!completed) throw new Error('Child run did not complete');
  return completed;
}

/** Drain a child-agent stream while retaining cancellation and iterator ownership. */
export async function collectAgentLoopText(
  source: AsyncIterable<AgentLoopStep>,
  signal?: AbortSignal,
  onStep?: (step: AgentLoopStep) => void,
  background = false,
): Promise<string> {
  const chunks: string[] = [];
  const iterator = source[Symbol.asyncIterator]();
  let completed = false;
  let completeMessage = false;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const item = await waitForAbortable(iterator.next(), signal);
      signal?.throwIfAborted();
      if (item.done) {
        completed = true;
        break;
      }
      const { type, data } = item.value;
      onStep?.(item.value);
      if (type === 'tool' || (type === 'thinking' && data && typeof data === 'object' && 'status' in data && data.status === 'calling-llm')) {
        chunks.length = 0;
      }
      const text = messageStepText(item.value);
      if (text !== undefined) {
        // Standalone script messages are complete replies; only stream deltas accumulate.
        if (completeMessage) chunks.length = 0;
        completeMessage = !(data && typeof data === 'object' && 'type' in data && data.type === 'text-delta');
        chunks.push(text);
      }
    }
  } finally {
    if (!completed) {
      // A foreground caller can stop waiting. A background handoff must also see iterator shutdown.
      const close = async () => iterator.return?.();
      if (signal?.aborted && background) await confirmBackgroundStop(async () => (await close())?.done === true);
      else if (signal?.aborted) void close().catch(() => undefined);
      else await close();
    }
  }
  return chunks.join('').trim() || '(no text output)';
}

function messageStepText(step: AgentLoopStep): string | undefined {
  if (step.type !== 'message') return undefined;
  if (typeof step.data === 'string') return step.data;
  if (!step.data || typeof step.data !== 'object') return undefined;
  if ((step.data as { type?: unknown }).type === 'text-delta') {
    const text = (step.data as { text?: unknown }).text;
    return typeof text === 'string' ? text : undefined;
  }
  if ('content' in step.data) {
    const content = (step.data as { content?: unknown }).content;
    return typeof content === 'string' ? content : undefined;
  }
  return undefined;
}

function waitForAbortable<T>(operation: PromiseLike<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return Promise.resolve(operation);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(abortReason(signal));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(operation).then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error('Agent loop output failed'));
      },
    );
  });
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException('Operation aborted', 'AbortError');
}
