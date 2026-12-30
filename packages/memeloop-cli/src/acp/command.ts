import type { Command } from 'commander';

interface RunOptions {
  agent: string;
  arg?: string[];
  prompt: string;
  cwd?: string;
  resume?: string;
  json?: boolean;
}

async function run(options: RunOptions) {
  const { codexAgent, connectAgent } = await import('@memeloop/acp/client');
  if (!options.prompt.trim()) throw new Error('Empty prompt');
  const command = options.agent === 'codex' ? codexAgent() : { command: options.agent };
  const interrupt = new AbortController();
  const stop = () => {
    interrupt.abort();
  };
  const event = (data: unknown) => process.stdout.write(JSON.stringify(data) + '\n');
  process.once('SIGINT', stop);
  try {
    const agent = await connectAgent({
      command: command.command,
      args: [...(command.args ?? []), ...(options.arg ?? [])],
      cwd: options.cwd,
      onStderr: text => process.stderr.write(text),
      onUpdate(notification) {
        if (options.json) return void event(notification);
        const { update } = notification;
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
          process.stdout.write(update.content.text);
        } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
          process.stderr.write('Tool: ' + (update.title ?? update.toolCallId) + ' ' + (update.status ?? '') + '\n');
        } else if (update.sessionUpdate === 'usage_update') {
          process.stderr.write('Context: ' + String(update.used) + '/' + String(update.size) + '\n');
        }
      },
    });
    let result;
    try {
      interrupt.signal.throwIfAborted();
      const sessionId = options.resume ? await agent.resume(options.resume) : await agent.start();
      if (options.json) event({ sessionId });
      else process.stderr.write('Session: ' + sessionId + '\n');
      result = await agent.prompt(sessionId, options.prompt, interrupt.signal);
    } finally {
      // The adapter can still send session updates while draining stdout on EOF.
      await agent.close();
    }
    if (options.json) event(result);
    else process.stdout.write('\n');
    if (result.stopReason === 'cancelled') process.exitCode = 130;
    else if (result.stopReason !== 'end_turn') throw new Error('Agent stopped: ' + result.stopReason);
  } catch (error) {
    if (!interrupt.signal.aborted) throw error;
    process.exitCode = 130;
  } finally {
    process.off('SIGINT', stop);
  }
}

export function registerAcp(program: Command) {
  const acp = program.command('acp').description('Serve MemeLoop over ACP stdio or delegate to an external agent');
  acp.action(async () => {
    // Reserve stdout for the SDK, including during runtime initialization.
    console.log = console.info = console.debug = console.error;
    const { serve } = await import('./server.js');
    await serve();
  });
  acp.command('run').description('Prompt a trusted ACP executable (permission requests denied)')
    .option('--agent <executable>', 'codex (codex-acp) or an ACP executable', 'codex')
    .option('--arg <value>', 'adapter argument; repeat as needed', (value, values: string[]) => [...values, value], [] as string[])
    .option('--cwd <path>', 'agent workspace')
    .option('--resume <id>', 'resume an earlier session')
    .option('--json', 'stream all ACP updates as NDJSON')
    .requiredOption('--prompt <text>', 'text to send')
    .action(run);
}
