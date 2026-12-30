#!/usr/bin/env node
import { MEMELOOP_CLI_VERSION } from './version.js';

// SSH bootstrap probes only the installed version. Do not initialize the daemon,
// renderer, database or network until a command actually needs them.
if (process.argv.length === 3 && (process.argv[2] === '--version' || process.argv[2] === '-V')) {
  process.stdout.write(`${MEMELOOP_CLI_VERSION}\n`);
} else if (process.argv[2] === 'acp') {
  // Avoid loading runtime, provider or renderer code before ACP owns stdio.
  try {
    const { Command } = await import('commander');
    const { registerAcp } = await import('./acp/command.js');
    const program = new Command().name('memeloop');
    registerAcp(program);
    await program.parseAsync();
  } catch (error) {
    process.stderr.write('ACP: ' + (error instanceof Error ? error.message : String(error)) + '\n');
    process.exitCode = 1;
  }
} else {
  await import('./cli.js');
}
