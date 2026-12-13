import type { QuickJSDeferredPromise, QuickJSWASMModule } from 'quickjs-emscripten-core';

export interface ScriptTools {
  list(): readonly { name: string; description?: string; parameters?: unknown }[];
  call(name: string, arguments_: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
}

let interpreter: Promise<QuickJSWASMModule> | undefined;
function loadInterpreter() {
  return interpreter ??= Promise.all([
    import('quickjs-emscripten-core'),
    import('#tool-script-interpreter'),
  ]).then(([core, variant]) => core.newQuickJSWASMModuleFromVariant(variant.default));
}

// The guest exchanges JSON with the host. It imports exactly the module supplied by the model.
const entry = `(async () => {
  const { default: run } = await import('tool-script.mjs');
  const tools = {
    list: () => JSON.parse(toolList),
    call: async (name, args = {}) => JSON.parse(await invoke(name, JSON.stringify(args)))
  };
  return JSON.stringify((await run({ tools })) ?? null);
})()`;

export async function evaluateToolScript(source: string, tools: ScriptTools, signal?: AbortSignal): Promise<unknown> {
  const engine = await loadInterpreter();
  signal?.throwIfAborted();
  const runtime = engine.newRuntime();
  const vm = runtime.newContext();
  const scope = new AbortController();
  const pending = new Set<QuickJSDeferredPromise>();
  let wake: (() => void) | undefined;
  const abort = () => {
    scope.abort(signal?.reason);
    wake?.();
  };
  signal?.addEventListener('abort', abort, { once: true });
  // CPU time is measured per slice; time spent waiting for tools or user approval is free.
  let cpuRemainingMs = 1000;
  let sliceStart = performance.now();
  runtime.setInterruptHandler(() => scope.signal.aborted || performance.now() - sliceStart >= cpuRemainingMs);
  runtime.setMemoryLimit(32 * 1024 * 1024);
  runtime.setModuleLoader(name => {
    if (name === 'tool-script.mjs') return source;
    throw new Error(`Unknown script module: ${name}`);
  });
  try {
    const catalog = tools.list();
    const names = new Set(catalog.map(tool => tool.name));
    vm.newString(JSON.stringify(catalog)).consume(value => {
      vm.setProp(vm.global, 'toolList', value);
    });
    vm.newFunction('invoke', (tool, input) => {
      const name = vm.getString(tool);
      if (!names.has(name)) throw new Error(`Unknown conversation tool: ${name}`);
      const arguments_: unknown = JSON.parse(vm.getString(input));
      if (!arguments_ || typeof arguments_ !== 'object' || Array.isArray(arguments_)) throw new Error('Tool arguments must be an object');
      const result = vm.newPromise();
      pending.add(result);
      void Promise.resolve().then(() => {
        scope.signal.throwIfAborted();
        return tools.call(name, arguments_ as Record<string, unknown>, scope.signal);
      }).then(value => {
        if (scope.signal.aborted) return;
        vm.newString(JSON.stringify(value ?? null)).consume(result.resolve);
      }).catch((error: unknown) => {
        if (scope.signal.aborted) return;
        vm.newError(error instanceof Error ? error.message : String(error)).consume(result.reject);
      }).finally(() => {
        if (pending.delete(result)) result.dispose();
        wake?.();
      });
      return result.handle.dup();
    }).consume(handle => {
      vm.setProp(vm.global, 'invoke', handle);
    });
    const execution = vm.unwrapResult(vm.evalCode(entry, 'tool-entry.js', { type: 'global' }));
    try {
      while (true) {
        scope.signal.throwIfAborted();
        if (cpuRemainingMs <= 0) throw new Error('Tool script exceeded its CPU time');
        sliceStart = performance.now();
        vm.unwrapResult(runtime.executePendingJobs(32));
        cpuRemainingMs -= performance.now() - sliceStart;
        const state = vm.getPromiseState(execution);
        if (state.type === 'rejected') vm.unwrapResult(state);
        if (state.type === 'fulfilled') {
          const json = state.value.consume(value => vm.getString(value));
          if (pending.size === 0 && !runtime.hasPendingJob()) return JSON.parse(json) as unknown;
        }
        if (runtime.hasPendingJob()) await new Promise(resolve => setTimeout(resolve, 0));
        else if (pending.size) {
          await new Promise<void>(resolve => {
            wake = resolve;
          });
        } else throw new Error('Script is awaiting a promise with no pending tool calls');
      }
    } finally {
      execution.dispose();
    }
  } finally {
    scope.abort();
    signal?.removeEventListener('abort', abort);
    for (const deferred of pending) deferred.dispose();
    pending.clear();
    vm.dispose();
    runtime.dispose();
  }
}
