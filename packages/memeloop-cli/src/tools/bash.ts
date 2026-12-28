import { existsSync } from 'node:fs';
import path from 'node:path';

// Preserve the old Bash guardrails; this is not a substitute for host permission checks.
const DANGEROUS_PATTERNS = [
  /\brm\s+(-[a-zA-Z]*f|\/)/,
  /\bmkfs\b/,
  /\bdd\s+/,
  /:\s*\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
  /\bchmod\s+(-R\s+)?777\b/,
  />\s*\/dev\/sd[a-z]/,
  /\bshutdown\b/,
  /\breboot\b/,
  /\binit\s+0\b/,
];

function resolveBash(): string | undefined {
  if (process.platform !== 'win32') return existsSync('/bin/bash') ? '/bin/bash' : undefined;

  // Use Git for Windows' MSYS shell, not the WSL launcher or a relative PATH entry.
  const candidates: string[] = [];
  for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
    const directory = entry.replace(/^"|"$/g, '');
    if (!path.isAbsolute(directory)) continue;
    const name = path.basename(directory).toLowerCase();
    if ((name === 'cmd' || name === 'bin') && existsSync(path.join(directory, 'git.exe'))) {
      candidates.push(path.resolve(directory, '../usr/bin/bash.exe'));
    }
    if (name === 'bin') candidates.push(path.join(directory, 'bash.exe'));
  }
  const roots = [
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'),
  ];
  for (const root of roots) {
    if (root && path.isAbsolute(root)) candidates.push(path.join(root, 'Git', 'usr', 'bin', 'bash.exe'));
  }
  return candidates.find(candidate => existsSync(candidate));
}

/** Resolve shell text to argv only. Lifecycle, timeouts and storage belong to terminal-start. */
export function bashCommand(text: string, environment_?: Record<string, string>) {
  if (DANGEROUS_PATTERNS.some(pattern => pattern.test(text))) return { error: 'Blocked dangerous Bash command' } as const;
  const command = resolveBash();
  if (!command) return { error: 'Bash not found. Install Bash or Git for Windows.' } as const;
  const environment = { TERM: 'dumb', ...environment_ };
  if (process.platform === 'win32') {
    Object.assign(environment, { PATH: `${path.dirname(command)};${environment_?.PATH ?? process.env.PATH ?? ''}` });
  }
  return { command, args: ['-c', text], env: environment };
}
