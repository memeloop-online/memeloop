#!/usr/bin/env node
import { MEMELOOP_CLI_VERSION } from './version.js';

// SSH bootstrap probes only the installed version. Do not initialize the daemon,
// renderer, database or network until a command actually needs them.
if (process.argv.length === 3 && (process.argv[2] === '--version' || process.argv[2] === '-V')) {
  process.stdout.write(`${MEMELOOP_CLI_VERSION}\n`);
} else {
  await import('./cli.js');
}
