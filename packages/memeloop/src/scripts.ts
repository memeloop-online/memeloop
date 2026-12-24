import { describeScriptTool, findScriptTool, scriptToolSummary } from './tools/toolScript/discovery.js';
import { createScriptWorker, type ScriptMessage, scriptProgram, type ScriptWorker, type ScriptWorkerFactory } from './tools/toolScript/scriptWorker.js';

export type { ScriptMessage, ScriptWorker, ScriptWorkerFactory } from './tools/toolScript/scriptWorker.js';

export interface ScriptToolSummary {
  name: string;
  description?: string;
}

export interface ScriptToolDefinition extends ScriptToolSummary {
  /** Full JSON Schema for the tool arguments, when supplied by the host. */
  parameters?: unknown;
}

/** Host-side capabilities. Only expose tools authorized for this invocation. */
export interface ScriptTools {
  list(): readonly ScriptToolDefinition[];
  /** Optional exact lookup in the same authorized view as list(). Return undefined for unavailable tools. */
  get?(name: string): ScriptToolDefinition | undefined;
  /** Optional asynchronous schema lookup for authorized names. Never needed to call a tool. */
  describe?(name: string, signal: AbortSignal): Promise<ScriptToolDefinition | undefined>;
  /** Recheck argument-specific permissions and pass signal to the underlying operation. */
  call(name: string, arguments_: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
}

export interface ScriptContext<Input> {
  input: Input;
  signal: AbortSignal;
  tools: {
    /** Names and short descriptions only. */
    list(): Promise<readonly ScriptToolSummary[]>;
    /** Case-insensitive substring search over names and descriptions. */
    search(query: string): Promise<readonly ScriptToolSummary[]>;
    /** Full description and argument schema for one available tool. */
    describe(name: string): Promise<ScriptToolDefinition>;
    /** Known tools can be called directly without a discovery step. */
    call(name: string, arguments_?: Record<string, unknown>): Promise<unknown>;
  };
}

export type ScriptOptions<Input, Output> = {
  /** Self-contained MJS source with a default export, or an imported function. */
  script: string | ((context: ScriptContext<Input>) => Output | Promise<Output>);
  /** Optional authorized host operations for discovery and execution. */
  tools?: ScriptTools;
  /** Aborting terminates the source worker and signals active host operations. */
  signal?: AbortSignal;
  /** Native worker adapter for hosts such as React Native. */
  createWorker?: ScriptWorkerFactory;
} & (undefined extends Input ? { input?: Input } : { input: Input });

/** Keep the catalog on the host. Never treat a previous discovery result as a grant. */
function createScriptToolApi(host: ScriptTools | undefined, signal: AbortSignal): ScriptContext<unknown>['tools'] {
  function lookup(name: string) {
    signal.throwIfAborted();
    if (typeof name !== 'string') throw new TypeError('Tool name must be a string');
    const tool = host && findScriptTool(host, name);
    if (!host || !tool) throw new Error(`Unknown script tool: ${name}`);
    return { host, tool };
  }
  return {
    async list() {
      signal.throwIfAborted();
      return host?.list().map(scriptToolSummary) ?? [];
    },
    async search(query) {
      signal.throwIfAborted();
      if (typeof query !== 'string') throw new TypeError('Tool search query must be a string');
      const term = query.trim().toLowerCase();
      return host?.list().filter(({ name, description }) => name.toLowerCase().includes(term) || description?.toLowerCase().includes(term)).map(scriptToolSummary) ?? [];
    },
    async describe(name) {
      const { host: authorized, tool } = lookup(name);
      return describeScriptTool(authorized, tool, signal);
    },
    async call(name, arguments_ = {}) {
      const { host: authorized } = lookup(name);
      if (!arguments_ || typeof arguments_ !== 'object' || Array.isArray(arguments_)) throw new TypeError('Tool arguments must be an object');
      return authorized.call(name, arguments_, signal);
    },
  };
}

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
  const api = createScriptToolApi(tools, controller.signal);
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
        void Promise.resolve(script({ input: options.input as Input, signal: controller.signal, tools: api })).then(resolve, reject);
        return;
      }
      const pending = new Set<Promise<void>>();
      const dispatch = (message: Extract<ScriptMessage, { id: number }>) => {
        switch (message.type) {
          case 'list':
            return api.list();
          case 'search':
            return api.search(message.query);
          case 'describe':
            return api.describe(message.name);
          case 'call':
            return api.call(message.name, message.args);
          default:
            return Promise.reject(new Error('Unknown script request'));
        }
      };
      const receive = (message: ScriptMessage) => {
        if (controller.signal.aborted) return;
        if (!message || typeof message !== 'object') {
          reject(new TypeError('Invalid script message'));
          return;
        }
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
        const { id } = message;
        const reply = (data: { value: unknown } | { error: string }) => {
          if (!controller.signal.aborted) worker?.postMessage({ type: 'reply', id, ...data });
        };
        const task = dispatch(message).then(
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
      worker.postMessage({ type: 'start', input: options.input });
    });
  } finally {
    signal?.removeEventListener('abort', cancel);
    controller.abort();
    worker?.terminate();
  }
}
