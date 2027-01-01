import { parse } from 'acorn';
import type { ScriptToolPage } from '../../scripts.js';

export interface ScriptWorker {
  postMessage(message: unknown): void;
  terminate(): void;
}

export type ScriptWorkerFactory = (
  program: string,
  receive: (message: ScriptMessage) => void,
  fail: (error: Error) => void,
) => ScriptWorker;

type ToolRequest =
  | { type: 'tree'; id: number; root?: string; page?: ScriptToolPage }
  | { type: 'search'; id: number; query: string; page?: ScriptToolPage }
  | { type: 'describe'; id: number; name: string }
  | { type: 'call'; id: number; name: string; args: Record<string, unknown> };

export type ScriptMessage =
  | (ToolRequest & { nodeId?: string })
  | { type: 'devices'; id: number }
  | { type: 'result'; value: unknown }
  | { type: 'error'; message: string };

// A self-contained module can keep helpers before and after its default export.
// Parsing the export avoids rewriting strings, comments or template literals.
function moduleBody(source: string) {
  let body;
  try {
    ({ body } = parse(source, { sourceType: 'module', ecmaVersion: 'latest', preserveParens: true }));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // Acorn columns are zero-based. Its messages may include source identifiers.
    const { loc } = error as SyntaxError & { loc?: { line: number; column: number } };
    const where = loc ? ` at line ${loc.line}, column ${loc.column + 1}` : '';
    const reason = /^(Unexpected token|Unterminated string constant|Unterminated template|Unterminated comment)\b/.exec(error.message)?.[1] ?? 'Invalid JavaScript';
    const hint = source.includes('`')
      ? 'Use quoted strings for Markdown backticks; use String.raw for nested node -e escapes.'
      : 'Check quotes and brackets; double backslashes for nested node -e escapes.';
    throw new SyntaxError(`Tool script syntax error${where}: ${reason}. ${hint}`);
  }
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
function request(message) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    postMessage({...message, id});
    pending.set(id, {resolve, reject});
  });
}
globalThis.onmessage = async ({data}) => {
  if (data.type === 'reply') {
    const operation = pending.get(data.id);
    if (!operation) return;
    pending.delete(data.id);
    if (data.error !== undefined) operation.reject(new Error(data.error));
    else operation.resolve(data.value);
    return;
  }
  try {
    const run = await (async () => { ${moduleBody(source)}\n })();
    const target = route => ({
      tree: (root, page) => request({...route, type: 'tree', root, page}),
      search: (query, page) => request({...route, type: 'search', query, page}),
      describe: name => request({...route, type: 'describe', name}),
      call: (name, args = {}) => request({...route, type: 'call', name, args})
    });
    const tools = {...target({}), devices: () => request({type:'devices'}), on: nodeId => target({nodeId})};
    const value = await run({input: data.input, tools});
    postMessage({type: 'result', value});
  } catch (error) {
    postMessage({type: 'error', message: String(error?.message ?? error)});
  }
};`;
}

function hasWebWorker(): boolean {
  return typeof Worker !== 'undefined' && typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function';
}

/** Compiling or previewing a request must never start a worker. */
export function hasScriptWorker(factory?: ScriptWorkerFactory): boolean {
  return typeof factory === 'function' || hasWebWorker() ||
    (typeof process !== 'undefined' && Boolean(process.getBuiltinModule?.('worker_threads')));
}

export const createScriptWorker: ScriptWorkerFactory = (program, receive, fail) => {
  if (hasWebWorker()) {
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
