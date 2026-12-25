import { type AgentLoopScriptResult, createScriptStepEmitter, yieldScriptResult } from '../scriptRuntime.js';
import type { AgentLoopGenerator, AgentLoopStep } from '../types.js';

/** Forward synchronous progress (especially permission requests) while the
 * workflow is awaiting a tool, including inside an async generator's next(). */
export function createWorkflowSteps(onEmit?: (step: AgentLoopStep) => void) {
  const emitted: AgentLoopStep[] = [];
  let wake: (() => void) | undefined;
  const emit = createScriptStepEmitter(emitted, step => {
    wake?.();
    onEmit?.(step);
  });

  async function* stream(result: AgentLoopScriptResult | Promise<AgentLoopScriptResult>, streamProgress = true): AgentLoopGenerator {
    if (!streamProgress) {
      yield* yieldScriptResult(await result, emitted);
      return;
    }
    async function* output() {
      yield* yieldScriptResult(await result, []);
    }
    const iterator = output();
    let pending = false;
    const settled = () => {
      pending = false;
      wake?.();
    };
    try {
      for (;;) {
        pending = true;
        const next = iterator.next();
        void next.then(settled, settled);
        while (pending || emitted.length) {
          const step = emitted.shift();
          if (step) yield step;
          else {
            await new Promise<void>(resolve => {
              wake = resolve;
            });
          }
        }
        const item = await next;
        if (item.done) return;
        yield item.value;
      }
    } finally {
      wake = undefined;
      // return() queues behind next(). An abandoned workflow may itself
      // be waiting for a decision from the consumer that just disconnected.
      const closing = iterator.return(undefined);
      if (pending) void closing.catch(() => undefined);
      else await closing;
    }
  }

  return { emit, stream };
}
