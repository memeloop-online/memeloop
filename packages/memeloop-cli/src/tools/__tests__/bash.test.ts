import { mkdtempSync, realpathSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BASH_TOOL_ID, bashSchema, bashTool } from '../bash.js';

describe('bashTool', () => {
  it('executes a simple echo command', async () => {
    const result = await bashTool.execute({ command: 'echo hello' });
    expect(result.output).toContain('hello');
    expect(result.metadata?.exitCode).toBe(0);
  });

  it('captures stderr', async () => {
    const result = await bashTool.execute({ command: 'echo err >&2' });
    expect(result.output).toContain('[stderr]');
    expect(result.output).toContain('err');
  });

  it('reports non-zero exit codes', async () => {
    const result = await bashTool.execute({ command: 'exit 42' });
    expect(result.metadata?.exitCode).toBe(42);
    expect(result.output).toContain('[exit code: 42]');
  });

  it('handles empty output', async () => {
    const result = await bashTool.execute({ command: 'true' });
    expect(result.output).toBe('(no output)');
  });

  it('truncates very long output', async () => {
    const result = await bashTool.execute({ command: "printf '%040000d' 0" });
    expect(result.metadata.exitCode).toBe(0);
    expect(result.output).toContain('truncated');
  });

  it('respects timeout', async () => {
    const result = await bashTool.execute({ command: 'sleep 10', timeout: 500 });
    expect(result.metadata?.timedOut).toBe(true);
    expect(result.output).toContain('timed out');
  }, 10000);

  it('propagates cancellation after starting Bash', async () => {
    const controller = new AbortController();
    const reason = new Error('turn cancelled');
    const pending = bashTool.execute({ command: 'read -t 10 value' }, controller.signal);
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });

  it('respects cwd option', async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'memeloop bash '));
    try {
      // MSYS pwd -W prints a native drive path instead of /d/...
      const result = await bashTool.execute({ command: process.platform === 'win32' ? 'pwd -W' : 'pwd', cwd });
      expect(result.metadata.exitCode).toBe(0);
      expect(realpathSync(result.output.trim())).toBe(realpathSync(cwd));
    } finally {
      rmdirSync(cwd);
    }
  });

  it('reports execution time', async () => {
    const result = await bashTool.execute({ command: 'sleep 0.1' });
    expect(result.metadata?.elapsed).toBeGreaterThan(50);
  });

  it('has correct tool ID', () => {
    expect(BASH_TOOL_ID).toBe('bash');
  });
});

describe('bashSchema', () => {
  it('validates required command', () => {
    expect(() => bashSchema.parse({})).toThrow();
  });

  it('accepts valid args', () => {
    const result = bashSchema.parse({ command: 'echo hello' });
    expect(result.command).toBe('echo hello');
  });

  it('accepts optional timeout and cwd', () => {
    const result = bashSchema.parse({ command: 'ls', timeout: 5000, cwd: '/tmp' });
    expect(result.timeout).toBe(5000);
    expect(result.cwd).toBe('/tmp');
  });

  it('rejects negative timeout', () => {
    expect(() => bashSchema.parse({ command: 'ls', timeout: -1 })).toThrow();
  });

  it('rejects timeout over 600s', () => {
    expect(() => bashSchema.parse({ command: 'ls', timeout: 700000 })).toThrow();
  });
});
