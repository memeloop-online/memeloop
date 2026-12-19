import { createScriptWorker, type ScriptMessage, scriptProgram, type ScriptWorker, type ScriptWorkerFactory } from './tools/toolScript/scriptWorker.js';

export type { ScriptMessage, ScriptWorker, ScriptWorkerFactory } from './tools/toolScript/scriptWorker.js';

export interface ScriptTools {
  /** The tool catalog exposed to this invocation, captured once at startup. */
  list(): readonly { name: string; description?: string; parameters?: unknown }[];
  /** Pass signal to the underlying operation so it can stop when the script ends. */
  call(name: string, arguments_: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
}

export interface ScriptContext<Input> {
  input: Input;
  signal: AbortSignal;
  tools: {
    list: ScriptTools['list'];
    call(name: string, arguments_?: Record<string, unknown>): Promise<unknown>;
  };
}

export type ScriptOptions<Input, Output> = {
  /** Self-contained MJS source with a default export, or an imported function. */
  script: string | ((context: ScriptContext<Input>) => Output | Promise<Output>);
  /** Optional host operations exposed through tools.list() and tools.call(). */
  tools?: ScriptTools;
  /** Aborting terminates the source worker and signals active host operations. */
  signal?: AbortSignal;
  /** Native worker adapter for hosts such as React Native. */
  createWorker?: ScriptWorkerFactory;
} & (undefined extends Input ? { input?: Input } : { input: Input });

/**
 * Execute JavaScript independently of the model, storage and agent loop.
 * Source modules run in a disposable worker. Imported functions execute on the caller's
 * thread and must cooperate with cancellation through the supplied signal.
 *
 * @example
 * ```ts
 * const result = await runScript({ script: 'export default ({input}) => input * 2', input: 21 });
 * ```
 */
export async function runScript<Input = undefined, Output = unknown>(options: ScriptOptions<Input, Output>): Promise<Output> {
  const { script, tools, signal, createWorker = createScriptWorker } = options;
  signal?.throwIfAborted();
  const controller = new AbortController();
  const catalog = tools?.list() ?? [];
  signal?.throwIfAborted();
  const names = new Set(catalog.map(tool => tool.name));
  const call = async (name: string, arguments_: Record<string, unknown> = {}) => {
    controller.signal.throwIfAborted();
    if (!tools || !names.has(name)) throw new Error(`Unknown script tool: ${name}`);
    if (!arguments_ || typeof arguments_ !== 'object' || Array.isArray(arguments_)) throw new TypeError('Tool arguments must be an object');
    return tools.call(name, arguments_, controller.signal);
  };
  let worker: ScriptWorker | undefined;
  const cancel = () => {
    controller.abort(signal?.reason);
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    return await new Promise<Output>((resolve, reject) => {
      controller.signal.addEventListener('abort', () => {
        const reason: unknown = controller.signal.reason;
        reject(reason instanceof Error ? reason : new Error(String(reason)));
      }, { once: true });
      if (typeof script === 'function') {
        void Promise.resolve(script({ input: options.input as Input, signal: controller.signal, tools: { list: () => catalog, call } })).then(resolve, reject);
        return;
      }
      const pending = new Set<Promise<void>>();
      const receive = (message: ScriptMessage) => {
        if (controller.signal.aborted) return;
        if (message.type === 'error') {
          reject(new Error(message.message));
          return;
        }
        if (message.type === 'result') {
          void Promise.all(pending).then(() => {
            resolve(message.value as Output);
          }, reject);
          return;
        }
        const { name, args, id } = message;
        const reply = (data: { value: unknown } | { error: string }) => {
          if (!controller.signal.aborted) worker?.postMessage({ type: 'reply', id, ...data });
        };
        const task = call(name, args).then(
          value => {
            reply({ value });
          },
          (error: unknown) => {
            reply({ error: error instanceof Error ? error.message : String(error) });
          },
        ).catch(reject).finally(() => pending.delete(task));
        pending.add(task);
      };
      worker = createWorker(scriptProgram(script), receive, reject);
      worker.postMessage({ type: 'start', input: options.input, catalog });
    });
  } finally {
    signal?.removeEventListener('abort', cancel);
    controller.abort();
    worker?.terminate();
  }
}
