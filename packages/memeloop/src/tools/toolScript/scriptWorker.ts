import { parse } from 'acorn';

export interface ScriptWorker {
  postMessage(message: unknown): void;
  terminate(): void;
}

export type ScriptWorkerFactory = (
  program: string,
  receive: (message: ScriptMessage) => void,
  fail: (error: Error) => void,
) => ScriptWorker;

export type ScriptMessage =
  | { type: 'call'; id: number; name: string; args: Record<string, unknown> }
  | { type: 'result'; value: unknown }
  | { type: 'error'; message: string };

// A self-contained module can keep helpers before and after its default export.
// Parsing the export avoids rewriting strings, comments or template literals.
function moduleBody(source: string) {
  const { body } = parse(source, { sourceType: 'module', ecmaVersion: 'latest', preserveParens: true });
  const entry = body.find(node => node.type === 'ExportDefaultDeclaration');
  if (!entry) throw new SyntaxError('Expected a default script function');
  const function_ = entry.declaration;
  const declaration = function_.type === 'FunctionDeclaration' && function_.id;
  const name = declaration ? declaration.name : '__memeloopDefault';
  return `${source.slice(0, entry.start)}${declaration ? '' : `const ${name} = `}${source.slice(function_.start)}\n;return ${name};`;
}

/** Same worker protocol for browser, React Native hosts and Node. */
export function scriptProgram(source: string) {
  return `"use strict";
const pending = new Map();
let sequence = 0;
globalThis.onmessage = async ({data}) => {
  if (data.type === 'reply') {
    const request = pending.get(data.id);
    pending.delete(data.id);
    if (data.error !== undefined) request.reject(new Error(data.error));
    else request.resolve(data.value);
    return;
  }
  try {
    const run = await (async () => { ${moduleBody(source)}\n })();
    const tools = {
      list: () => data.catalog,
      call(name, args = {}) {
        const id = ++sequence;
        const promise = new Promise((resolve, reject) => {
          postMessage({type: 'call', id, name, args});
          pending.set(id, {resolve, reject});
        });
        return promise;
      }
    };
    const value = await run({input: data.input, tools});
    postMessage({type: 'result', value});
  } catch (error) {
    postMessage({type: 'error', message: String(error?.message ?? error)});
  }
};`;
}

export const createScriptWorker: ScriptWorkerFactory = (program, receive, fail) => {
  if (typeof Worker !== 'undefined') {
    const url = URL.createObjectURL(new Blob([program], { type: 'text/javascript' }));
    try {
      const worker = new Worker(url);
      worker.onmessage = (event: MessageEvent<ScriptMessage>) => {
        receive(event.data);
      };
      worker.onerror = event => {
        fail(new Error(event.message));
      };
      return worker;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  const threads = typeof process !== 'undefined' && process.getBuiltinModule?.('worker_threads');
  if (!threads) throw new Error('This host must supply createScriptWorker');
  const worker = new threads.Worker(
    `
    const {parentPort, workerData} = require('node:worker_threads');
    const scope = {postMessage: value => parentPort.postMessage(value), setTimeout, clearTimeout, setInterval, clearInterval};
    require('node:vm').runInNewContext(workerData, scope, {filename: 'tool-script.mjs'});
    parentPort.on('message', data => scope.onmessage({data}));
  `,
    { eval: true, workerData: program, execArgv: [] },
  );
  worker.on('message', receive);
  worker.on('error', fail);
  worker.on('exit', code => {
    fail(new Error(`Script worker exited: ${code}`));
  });
  return worker;
};
