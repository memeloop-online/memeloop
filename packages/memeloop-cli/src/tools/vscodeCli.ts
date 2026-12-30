/**
 * VS Code CLI tools. Arguments belong to `code`, not the editor's command palette.
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { disposeOwnedToolRegistrations, type OwnedToolRegistry } from './ownedToolRegistry.js';

const VSCODE_OPEN_ID = 'vscode-open';
const VSCODE_RUN_CLI_ID = 'vscode-run-cli';
const VSCODE_LIST_EXT_ID = 'vscode-list-extensions';

const vscodePathSchema = {
  description: 'Open a file or folder in VS Code.',
  type: 'object',
  properties: {
    path: { type: 'string', minLength: 1, description: 'File or folder to open in the existing VS Code window' },
  },
  required: ['path'],
  additionalProperties: false,
} as const;

export const vscodeToolSchemas = {
  [VSCODE_OPEN_ID]: vscodePathSchema,
  [VSCODE_RUN_CLI_ID]: {
    description: 'Run the VS Code CLI with literal arguments.',
    type: 'object',
    properties: {
      args: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: 100,
        description: 'Literal code CLI arguments, e.g. ["--status"], ["--version"] or ["--diff","a.ts","b.ts"]. Not editor command IDs.',
      },
    },
    required: ['args'],
    additionalProperties: false,
  },
  [VSCODE_LIST_EXT_ID]: {
    description: 'List installed VS Code extensions.',
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
} as const;

// Node cannot execute code.cmd directly. Use the same Electron CLI entry
// (including versioned installations) without passing user input to cmd.exe.
function codeLauncher(arguments_: string[]) {
  if (process.platform === 'win32') {
    for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
      if (!directory) continue;
      const bin = directory.replace(/^"|"$/gu, '');
      const executable = path.join(bin, 'code.exe');
      if (existsSync(executable)) return { executable, args: arguments_ };
      const wrapper = path.join(bin, 'code.cmd');
      if (!existsSync(wrapper)) continue;
      const version = /%~dp0\.\.\\(?:([a-f0-9]+)\\)?resources\\app\\out\\cli\.js/iu.exec(readFileSync(wrapper, 'utf8'));
      const electron = path.resolve(bin, '..', 'Code.exe');
      const entry = path.resolve(bin, '..', version?.[1] ?? '', 'resources/app/out/cli.js');
      if (existsSync(electron) && existsSync(entry)) {
        return { executable: electron, args: [entry, ...arguments_], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', VSCODE_DEV: '' } };
      }
    }
  }
  return { executable: 'code', args: arguments_ };
}

async function runCode(arguments_: string[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  const launcher = codeLauncher(arguments_);
  const result = await new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve) => {
    execFile(launcher.executable, launcher.args, {
      env: launcher.env,
      shell: false,
      windowsHide: true,
      signal,
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      const code = !error ? 0 : error.killed ? null : typeof error.code === 'number' ? error.code : -1;
      resolve({ stdout, stderr: stderr || error?.message || '', code });
    }).stdin?.end();
  });
  signal?.throwIfAborted();
  return result;
}

export function registerVscodeTools(registry: OwnedToolRegistry): () => void {
  const cleanups: Array<() => boolean> = [];
  try {
    cleanups.push(registry.registerOwnedTool(
      VSCODE_OPEN_ID,
      async ({ path: target }, invocation) => {
        if (typeof target !== 'string' || !target.trim() || target.includes('\0')) {
          return { error: "Missing 'path'. Example: { path: 'src/index.ts' }" };
        }
        const result = await runCode(['--reuse-window', path.resolve(target)], invocation?.signal);
        return { path: target, ...result };
      },
      vscodeToolSchemas[VSCODE_OPEN_ID],
      'execute',
    ));
    cleanups.push(registry.registerOwnedTool(
      VSCODE_RUN_CLI_ID,
      async (input, invocation) => {
        const { args } = input;
        if (
          Object.keys(input).length !== 1 || !Array.isArray(args) || !args.length || args.length > 100 ||
          !args.every((argument): argument is string => typeof argument === 'string' && !argument.includes('\0')) ||
          !/^--?[a-z]/iu.test(args[0]) || args.includes('--cli')
        ) {
          return { error: 'Expected code CLI args, e.g. { "args": ["--status"] }. Editor command IDs are not supported.' };
        }
        return { args, ...await runCode(args, invocation?.signal) };
      },
      vscodeToolSchemas[VSCODE_RUN_CLI_ID],
      'execute',
    ));
    cleanups.push(registry.registerOwnedTool(
      VSCODE_LIST_EXT_ID,
      async (_input, invocation) => {
        const result = await runCode(['--list-extensions'], invocation?.signal);
        const list = result.stdout.trim() ? result.stdout.trim().split(/\r?\n/) : [];
        return { extensions: list, ...result };
      },
      vscodeToolSchemas[VSCODE_LIST_EXT_ID],
      'read',
    ));
  } catch (error) {
    disposeOwnedToolRegistrations(cleanups);
    throw error;
  }
  return () => {
    disposeOwnedToolRegistrations(cleanups);
  };
}
