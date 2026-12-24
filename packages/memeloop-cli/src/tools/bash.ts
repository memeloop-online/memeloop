/**
 * Bash/Shell execution tool — the most critical tool for a programming agent.
 * Supports timeout, working directory, and output truncation.
 *
 * Based on: Claude Code BashTool + OpenCode bash tool
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export const BASH_TOOL_ID = 'bash' as const;

// ─── Safety ───────────────────────────────────────────────────────────────────
const DANGEROUS_PATTERNS = [
  /\brm\s+(-[a-zA-Z]*f|\/)/, // rm -f or rm /
  /\bmkfs\b/, // format filesystem
  /\bdd\s+/, // dd command
  /\b:(){ :\|:& };:/, // fork bomb
  /\bchmod\s+(-R\s+)?777\b/, // chmod 777
  />\s*\/dev\/sd[a-z]/, // write to raw disk
  /\bshutdown\b/,
  /\breboot\b/,
  /\binit\s+0\b/,
];

const MAX_OUTPUT_LENGTH = 30_000; // characters — matches OpenCode
const DEFAULT_TIMEOUT = 120_000; // 2 minutes

// ─── Schema ───────────────────────────────────────────────────────────────────
export const bashSchema = z.object({
  command: z.string().describe('The bash command to execute'),
  timeout: z
    .number()
    .int()
    .positive()
    .max(600_000)
    .optional()
    .describe('Timeout in milliseconds (max 600s, default 120s)'),
  cwd: z.string().optional().describe('Working directory for the command'),
});

type BashArguments = z.infer<typeof bashSchema>;

// ─── Implementation ───────────────────────────────────────────────────────────
function checkDangerous(command: string): string | null {
  for (const pat of DANGEROUS_PATTERNS) {
    if (pat.test(command)) {
      return `Command matches dangerous pattern: ${pat.source}`;
    }
  }
  return null;
}

function truncateOutput(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return text.slice(0, half) + '\n\n... [truncated] ...\n\n' + text.slice(-half);
}

function resolveBash(): string | undefined {
  if (process.platform !== 'win32') return '/bin/bash';

  // Git for Windows typically adds only Git\cmd to PATH. Run the actual
  // MSYS shell, not the WSL launcher in System32 or a wrapper in Git\bin.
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
  const installRoots = [
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'),
  ];
  for (const root of installRoots) {
    if (root && path.isAbsolute(root)) candidates.push(path.join(root, 'Git', 'usr', 'bin', 'bash.exe'));
  }
  return candidates.find(candidate => existsSync(candidate));
}

async function execBash(
  command: string,
  timeout: number,
  cwd?: string,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut: boolean }> {
  const executable = resolveBash();
  if (!executable) {
    return {
      stdout: '',
      stderr: 'Bash not found. Install Git for Windows or add a Bash bin directory to PATH.',
      exitCode: 127,
      timedOut: false,
    };
  }
  return new Promise((resolve) => {
    execFile(
      executable,
      ['-c', command],
      {
        cwd: cwd ?? process.cwd(),
        signal,
        killSignal: 'SIGKILL',
        // Node also closes the output pipes on timeout, even if a utility
        // launched by Bash inherited them.
        timeout,
        maxBuffer: 10 * 1024 * 1024, // 10 MB
        env: {
          ...process.env,
          ...(process.platform === 'win32' ? { PATH: `${path.dirname(executable)};${process.env.PATH ?? ''}` } : {}),
          TERM: 'dumb',
        },
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        resolve({
          stdout: stdout ?? '',
          stderr: stderr || (typeof error?.code === 'string' ? error.message : ''),
          exitCode: typeof error?.code === 'number' ? error.code : (error ? 1 : 0),
          timedOut: error?.killed === true && error.signal === 'SIGKILL',
        });
      },
    );
  });
}

// ─── Tool Definition ──────────────────────────────────────────────────────────
export const bashTool = {
  id: BASH_TOOL_ID,
  name: 'Bash',
  description: 'Execute a bash command and return its output.',
  parameters: bashSchema,
  category: 'system',
  isReadOnly: () => false,

  async execute(arguments_: BashArguments, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const { command, timeout = DEFAULT_TIMEOUT, cwd } = arguments_;

    // Safety check
    const danger = checkDangerous(command);
    if (danger) {
      return {
        output: `⚠️  Blocked dangerous command: ${danger}\nCommand: ${command}`,
        metadata: { blocked: true, reason: danger },
      };
    }

    const startTime = Date.now();
    const result = await execBash(command, timeout, cwd, signal);
    signal?.throwIfAborted();
    const elapsed = Date.now() - startTime;

    const parts: string[] = [];

    if (result.stdout) {
      parts.push(truncateOutput(result.stdout.trimEnd(), MAX_OUTPUT_LENGTH));
    }
    if (result.stderr) {
      parts.push(`[stderr]\n${truncateOutput(result.stderr.trimEnd(), MAX_OUTPUT_LENGTH)}`);
    }
    if (result.timedOut) {
      parts.push(`\n⏱️ Command timed out after ${timeout}ms`);
    }
    if (result.exitCode !== 0 && !result.timedOut) {
      parts.push(`\n[exit code: ${result.exitCode}]`);
    }

    const output = parts.join('\n') || '(no output)';

    return {
      output,
      metadata: {
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        elapsed,
        cwd: cwd ?? process.cwd(),
      },
    };
  },
};
