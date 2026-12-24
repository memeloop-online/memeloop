import type { AgentLoopStep } from '../../loopAPI/types.js';
import { type AgentClient, waitForCondition } from '../../orchestration/agentClient.js';
import type { AgentOrchestrationClient } from '../../orchestration/client.js';
import type { BuiltinToolContext } from './types.js';

/** Hosts can supply their own local runner; otherwise use the runtime's profile runner. */
export function localAgentRunner(context: BuiltinToolContext, profileId: string): BuiltinToolContext['runLocalAgent'] {
  if (context.runLocalAgent) return context.runLocalAgent.bind(context);
  const run = context.runChildAgent;
  if (!run) return undefined;
  return ({ conversationId, message, signal }) => run({ profileId, conversationId, prompt: message, signal });
}

export async function supportsAgentWorkload(client: AgentOrchestrationClient, signal?: AbortSignal): Promise<boolean> {
  try {
    const caps = await waitForAbortable(client.getCapabilities({ signal }), signal);
    signal?.throwIfAborted();
    return caps.operations.includes('apply') && caps.resourceKinds.includes('AgentWorkload');
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

export async function waitForChildRun(agents: AgentClient, runName: string, signal?: AbortSignal) {
  return waitForCondition(
    async () => {
      const run = await waitForAbortable(agents.getRun(runName, undefined, signal), signal);
      const phase = run?.status?.phase;
      if (phase === 'Failed' || phase === 'Cancelled') throw new Error(run?.status?.summary || `Sub-agent ${phase}`);
      if (phase !== 'Completed') return run;
      return { ...run, status: { conditions: [{ type: 'Completed', status: 'True' as const }] } };
    },
    { type: 'Completed', status: 'True' },
    { timeout: Infinity, signal },
  );
}

/** Drain a child-agent stream while retaining cancellation and iterator ownership. */
export async function collectAgentLoopText(
  source: AsyncIterable<AgentLoopStep>,
  signal?: AbortSignal,
): Promise<string> {
  const chunks: string[] = [];
  const iterator = source[Symbol.asyncIterator]();
  let completed = false;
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
      if (type === 'tool' || (type === 'thinking' && data && typeof data === 'object' && 'status' in data && data.status === 'calling-llm')) {
        chunks.length = 0;
      }
      const text = messageStepText(item.value);
      if (text !== undefined) chunks.push(text);
    }
  } finally {
    if (!completed) {
      // An async generator queues return() behind a pending next(). Never
      // make parent cancellation depend on a non-cooperative child.
      const close = async () => iterator.return?.();
      if (signal?.aborted) void close().catch(() => undefined);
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
