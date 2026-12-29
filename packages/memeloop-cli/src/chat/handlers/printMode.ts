import { mkdirSync } from 'node:fs';
import { createNodeRuntime } from '../../runtime/nodeRuntime.js';
import { assistantText } from '../assistantText.js';
import type { ChatHooks } from '../hooks.js';
import { createCliAgentRunner } from '../types.js';
import type { ChatLaunchContext } from '../types.js';
import { chatRuntimeOptions } from './runtimeInit.js';

export function registerPrintModeHandler(hooks: ChatHooks) {
  hooks.runPrintMode.tapAsync('default', (context, callback) => {
    void runPrintMode(context).then(() => {
      callback();
    }, callback);
  });
}

async function runPrintMode(context: ChatLaunchContext): Promise<void> {
  let prompt = context.options.prompt;
  if (!prompt) {
    prompt = await readStdin();
  }
  if (!prompt) {
    process.stderr.write('Error: --print requires --prompt or piped stdin\n');
    process.exitCode = 1;
    return;
  }

  mkdirSync(context.dataDir, { recursive: true });
  const runtime = await createNodeRuntime(chatRuntimeOptions(context));

  try {
    const conversationId = `cli-print-${Date.now().toString(36)}`;
    const runAgent = await createCliAgentRunner(runtime, conversationId);
    if (!runAgent) {
      process.stderr.write('Error: Agent loop runner not configured.\n');
      process.exitCode = 1;
      return;
    }

    const gen = runAgent({ conversationId, message: prompt });

    for await (const step of gen) {
      const text = assistantText(step);
      if (text) process.stdout.write(text);
    }

    process.stdout.write('\n');
  } finally {
    await runtime.stop();
  }
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      data += chunk;
    });
    process.stdin.on('end', () => {
      resolve(data.trim());
    });
    if (process.stdin.readableEnded) {
      resolve(data.trim());
    }
  });
}
