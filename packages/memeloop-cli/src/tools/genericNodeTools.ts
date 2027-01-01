import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

import { z } from 'zod';

import { fetchBoundedText } from './boundedResponseText.js';
import { disposeOwnedToolRegistrations, type OwnedToolRegistry } from './ownedToolRegistry.js';

const execFileAsync = promisify(execFile);

const gitSubcommands = [
  'status',
  'diff',
  'log',
  'branch',
  'add',
  'commit',
  'checkout',
  'clone',
  'pull',
  'push',
  'show',
  'stash',
  'merge',
  'rebase',
  'reset',
  'remote',
  'tag',
] as const;

export const gitSchema = z.object({
  subcommand: z.enum(gitSubcommands).optional(),
  args: z.array(z.string()).optional(),
  cwd: z.string().optional(),
  timeoutMs: z.number().int().positive().max(2_147_483_647).optional(),
}).strict().describe('Run a supported Git subcommand in a working directory.');

export const webFetchSchema = z.object({
  url: z.url(),
  format: z.enum(['text', 'markdown', 'html']).optional(),
  timeoutMs: z.number().int().min(100).max(120_000).optional(),
}).strict().describe('Fetch a web page as text, Markdown, or HTML.');

export function registerGenericNodeTools(registry: OwnedToolRegistry, resolveFolder?: (conversationId?: string) => Promise<string>): () => void {
  const cleanups: Array<() => boolean> = [];
  try {
    cleanups.push(registry.registerOwnedTool(
      'git-run',
      async (arguments_, invocation) => gitImpl(arguments_, invocation?.signal, await resolveFolder?.(invocation?.conversationId)),
      gitSchema,
      'execute',
    ));
    cleanups.push(registry.registerOwnedTool(
      'web-fetch',
      (arguments_: Record<string, unknown>, invocation?: { signal?: AbortSignal }) => webFetchImpl(arguments_, invocation?.signal),
      webFetchSchema,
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

// ─── Git (moved from memeloop core — needs git CLI) ───────────────────────────

const MAX_OUTPUT_LENGTH = 30_000;
const DEFAULT_TIMEOUT = 30_000;

const GIT_READONLY = new Set(['status', 'diff', 'log', 'branch', 'show', 'remote', 'tag']);

function checkGitSafety(subcommand: string, arguments_: string[]): string | null {
  if (subcommand === 'push' && arguments_.some((a) => a === '--force' || a === '-f')) {
    return 'git push --force is blocked for safety.';
  }
  if (subcommand === 'reset' && arguments_.some((a) => a === '--hard')) {
    return 'git reset --hard is blocked for safety.';
  }
  if (subcommand === 'clean' && arguments_.some((a) => a === '-f' || a === '--force')) {
    return 'git clean -f is blocked for safety.';
  }
  return null;
}

function truncateOutput(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return text.slice(0, half) + '\n\n... [truncated] ...\n\n' + text.slice(-half);
}

async function gitImpl(arguments_: Record<string, unknown>, signal?: AbortSignal, folder = process.cwd()): Promise<unknown> {
  signal?.throwIfAborted();
  const parsed = gitSchema.safeParse(arguments_);
  if (!parsed.success) {
    return { error: parsed.error.issues.some(issue => issue.path[0] === 'subcommand') ? 'Unsupported subcommand' : `Invalid git-run arguments: ${parsed.error.message}` };
  }
  const { subcommand = 'status', args: extraArguments = [], timeoutMs = DEFAULT_TIMEOUT } = parsed.data;
  const cwd = path.resolve(folder, parsed.data.cwd ?? '.');

  const safety = checkGitSafety(subcommand, extraArguments);
  if (safety) {
    return { error: safety, blocked: true };
  }

  try {
    const { stdout, stderr } = await execFileAsync(
      'git',
      [subcommand, ...extraArguments],
      { cwd, timeout: timeoutMs, signal, maxBuffer: 10 * 1024 * 1024, env: { ...process.env, GIT_PAGER: 'cat', PAGER: 'cat' } },
    );
    const parts: string[] = [];
    if (stdout) parts.push(truncateOutput(stdout.trimEnd(), MAX_OUTPUT_LENGTH));
    if (stderr) parts.push(`[stderr]\n${truncateOutput(stderr.trimEnd(), MAX_OUTPUT_LENGTH)}`);
    return {
      output: parts.join('\n') || '(no output)',
      isReadOnly: GIT_READONLY.has(subcommand),
      subcommand,
    };
  } catch (error: unknown) {
    signal?.throwIfAborted();
    const execError = error as { stdout?: string; stderr?: string; code?: number };
    const parts: string[] = [];
    if (execError.stdout) parts.push(truncateOutput(execError.stdout.trimEnd(), MAX_OUTPUT_LENGTH));
    if (execError.stderr) parts.push(`[stderr]\n${truncateOutput(execError.stderr.trimEnd(), MAX_OUTPUT_LENGTH)}`);
    if (execError.code) parts.push(`[exit code: ${execError.code}]`);
    return {
      output: parts.join('\n') || '(error)',
      exitCode: execError.code ?? 1,
      subcommand,
      isError: true,
    };
  }
}

// ─── WebFetch (moved from memeloop core) ──────────────────────────────────────

function htmlToText(html: string): string {
  return html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/\n{3,}/g, '\n\n').trim();
}

function htmlToMarkdown(html: string): string {
  return html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, '# $1\n')
    .replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, '## $1\n')
    .replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, '### $1\n')
    .replace(/<h4[^>]*>([\s\S]*?)<\/h4>/gi, '#### $1\n')
    .replace(/<h5[^>]*>([\s\S]*?)<\/h5>/gi, '##### $1\n')
    .replace(/<h6[^>]*>([\s\S]*?)<\/h6>/gi, '###### $1\n')
    .replace(/<strong[^>]*>([\s\S]*?)<\/strong>/gi, '**$1**')
    .replace(/<b[^>]*>([\s\S]*?)<\/b>/gi, '**$1**')
    .replace(/<em[^>]*>([\s\S]*?)<\/em>/gi, '*$1*')
    .replace(/<i[^>]*>([\s\S]*?)<\/i>/gi, '*$1*')
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, '`$1`')
    .replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, '```\n$1\n```\n')
    .replace(/<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, '[$2]($1)')
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, '- $1\n')
    .replace(/<p[^>]*>/g, '\n').replace(/<\/p>/g, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/\n{3,}/g, '\n\n').trim();
}

async function webFetchImpl(arguments_: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  signal?.throwIfAborted();
  if (!arguments_.url) return { error: "Missing 'url'" };
  const parsed = webFetchSchema.safeParse(arguments_);
  if (!parsed.success) return { error: `Invalid web-fetch arguments: ${parsed.error.message}` };
  const { url, format = 'text', timeoutMs = DEFAULT_TIMEOUT } = parsed.data;

  try {
    const { response, text: html } = await fetchBoundedText(url, {
      signal,
      headers: { 'User-Agent': 'MemeLoop/1.0 (WebFetch)' },
      redirect: 'follow',
    }, {
      maximumBytes: 2 * 1_024 * 1_024,
      timeoutMs,
    });

    const contentType = response.headers.get('content-type') ?? '';

    let content: string;
    if (format === 'html') {
      content = html;
    } else if (format === 'markdown') {
      content = htmlToMarkdown(html);
    } else {
      content = htmlToText(html);
    }

    const MAX_LENGTH = 100_000;
    const truncated = content.length > MAX_LENGTH
      ? content.slice(0, MAX_LENGTH) + `\n\n[... truncated at ${MAX_LENGTH}, total was ${content.length}]`
      : content;

    return {
      ok: response.ok,
      status: response.status,
      contentType,
      text: `Fetched: ${url}\nStatus: ${response.status}\nContent-Type: ${contentType}\n\n${truncated}`,
    };
  } catch (error) {
    signal?.throwIfAborted();
    const message = error instanceof Error ? error.message : String(error);
    if ((error as Error).name === 'AbortError') {
      return { error: `Web fetch timed out for ${url}` };
    }
    return { error: `Web fetch failed for ${url}: ${message}` };
  }
}
