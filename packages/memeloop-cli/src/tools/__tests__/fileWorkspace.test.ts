import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { canonicalizeToolResult, type ToolInvocationContext } from 'memeloop';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ToolRegistry } from '../../runtime/toolRegistry.js';
import { registerNodeEnvironmentTools } from '../registerNodeEnvironmentTools.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dispose of cleanup.reverse()) dispose();
  cleanup.length = 0;
});

function directory() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memeloop-workspace-'));
  cleanup.push(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function environment(root = directory()) {
  const registry = new ToolRegistry();
  cleanup.push(registerNodeEnvironmentTools(registry, { nodeId: 'test-node', fileBaseDir: root, includeVscodeCli: false }));
  function call(tool: string, parameters: Record<string, unknown>, conversationId = 'one', signal?: AbortSignal) {
    const execute = registry.getTool(tool) as (data: Record<string, unknown>, invocation: ToolInvocationContext) => Promise<Record<string, unknown>>;
    return execute(parameters, { conversationId, signal });
  }
  return { registry, root, call };
}

describe('workspace file contract', () => {
  it('resolves the same relative name against the configured workspace and surfaces text in the model result', async () => {
    const { registry, root, call } = environment();
    expect(registry.listTools()).toEqual(expect.arrayContaining(['file-read', 'file-write', 'file-edit', 'file-list', 'file-search', 'file-tail', 'file-find']));
    for (const legacy of ['read_file', 'write_file', 'edit_file', 'file.read', 'file.write', 'file.edit', 'file.search', 'file.list', 'file.tail', 'grep', 'glob']) {
      expect(registry.hasTool(legacy)).toBe(false);
    }
    fs.writeFileSync(path.join(root, 'package.json'), 'workspace fixture');
    const read = await call('file-read', { path: './sub/../package.json' });
    expect(read).toMatchObject({ path: 'package.json', content: 'workspace fixture', version: expect.stringMatching(/^sha256:/) });
    const result = canonicalizeToolResult(read);
    expect(result.summary).toContain('workspace fixture');
    expect(result.summary).toContain(read.version);
    expect(result.detailRef).toEqual({
      type: 'file',
      nodeId: 'test-node',
      fileUri: 'memeloop://node/test-node/file/package.json',
      resourceVersion: read.version,
    });
  });

  it('requires a content read by this registry and conversation, even when a version is known', async () => {
    const { call, root } = environment();
    const file = { path: 'dir/note.txt' };
    const created = await call('file-write', { ...file, content: 'old' });
    expect(created).toMatchObject({ ok: true, path: file.path });
    const edit = { ...file, oldString: 'old', newString: 'new', expectedVersion: created.version };
    const reference = await call('file-read', { ...file, mode: 'reference' });
    expect(reference).not.toHaveProperty('content');
    expect(reference).not.toHaveProperty('version');
    expect(await call('file-edit', edit)).toHaveProperty('error');
    const read = await call('file-read', { path: './dir/../dir/note.txt' });
    expect(read.version).toBe(created.version);
    expect(await call('file-edit', edit, 'two')).toHaveProperty('error');
    expect(await environment(root).call('file-edit', edit)).toHaveProperty('error');
    expect(await call('file-edit', { ...edit, expectedVersion: undefined })).toHaveProperty('error');
    expect(await call('file-edit', { ...edit, expectedVersion: 'stale' })).toHaveProperty('error');
    const updated = await call('file-edit', edit);
    expect(updated).toMatchObject({ ok: true, path: file.path });
    expect(fs.readFileSync(path.join(root, file.path), 'utf8')).toBe('new');
    expect(await call('file-edit', { ...edit, oldString: 'new', newString: 'again', expectedVersion: updated.version })).toHaveProperty('error');
  });

  it('rejects changed bytes outside the read window, even for an equal size and restored mtime', async () => {
    const { root, call } = environment();
    const file = { path: 'note.txt' };
    const target = path.join(root, file.path);
    fs.writeFileSync(target, 'one\ntwo');
    const stat = fs.statSync(target);
    const read = await call('file-read', { ...file, limit: 1 });
    expect(read).toMatchObject({ content: 'one\n', nextByteOffset: 4, truncated: true });
    fs.writeFileSync(target, 'one\nTWO');
    fs.utimesSync(target, stat.atime, stat.mtime);
    const stale = { ...file, expectedVersion: read.version };
    expect(await call('file-read', { ...stale, byteOffset: 4 })).toHaveProperty('error');
    expect(await call('file-edit', { ...stale, oldString: 'one', newString: '1' })).toHaveProperty('error');
    expect(await call('file-write', { ...stale, overwrite: true, content: '1' })).toHaveProperty('error');
    expect(fs.readFileSync(target, 'utf8')).toBe('one\nTWO');
  });

  it('uses exclusive creation, explicit versioned replacement and a single winner for racing updates', async () => {
    const { call, root } = environment();
    const file = { path: 'new/target.txt' };
    const write = { ...file, content: 'new' };
    expect(await call('file-write', { ...write, overwrite: true })).toHaveProperty('error');
    const creations = await Promise.all([call('file-write', write), call('file-write', write)]);
    expect(creations.filter(result => result.ok)).toHaveLength(1);
    const { version } = await call('file-read', file);
    for (const options of [{}, { expectedVersion: version }, { overwrite: true }, { overwrite: 'true', expectedVersion: version }]) {
      expect(await call('file-write', { ...file, content: 'wrong', ...options })).toHaveProperty('error');
    }
    expect(fs.readFileSync(path.join(root, file.path), 'utf8')).toBe('new');
    const replace = (content: string) => call('file-write', { ...file, content, expectedVersion: version, overwrite: true });
    const results = await Promise.all([replace('a'), replace('b')]);
    expect(results.filter(result => result.ok)).toHaveLength(1);
    expect(fs.readFileSync(path.join(root, file.path), 'utf8')).toBe(results[0].ok ? 'a' : 'b');
    expect(fs.readdirSync(path.join(root, 'new'))).toEqual(['target.txt']);
  });

  it('preserves BOM, CRLF and literal replacement syntax; refuses ambiguous edits', async () => {
    const { root, call } = environment();
    const file = { path: '..notes.txt' };
    const target = path.join(root, file.path);
    fs.writeFileSync(target, '\uFEFFone\r\none\r\n');
    const read = await call('file-read', file);
    const edit = { ...file, expectedVersion: read.version, oldString: 'one', newString: '$&$$' };
    expect(await call('file-edit', edit)).toHaveProperty('error');
    expect(await call('file-edit', { ...edit, oldString: 'absent' })).toHaveProperty('error');
    expect(await call('file-edit', { ...edit, replaceAll: true })).toMatchObject({ ok: true });
    expect(fs.readFileSync(target, 'utf8')).toBe('\uFEFF$&$$\r\n$&$$\r\n');
  });

  it('keeps the original and removes staged bytes after a failed commit, including through an internal alias', async () => {
    const { root, call } = environment();
    const folder = path.join(root, 'actual');
    fs.mkdirSync(folder);
    fs.symlinkSync(folder, path.join(root, 'alias'), 'junction');
    const target = path.join(folder, 'note.txt');
    fs.writeFileSync(target, 'original');
    const read = await call('file-read', { path: 'alias/note.txt' });
    expect(read.path).toBe('actual/note.txt');
    const update = { path: 'actual/note.txt', overwrite: true, content: 'changed', expectedVersion: read.version };
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('simulated commit failure');
    });
    expect(await call('file-write', update)).toMatchObject({ error: expect.stringContaining('simulated commit failure') });
    expect(fs.readdirSync(folder)).toEqual(['note.txt']);
    expect(fs.readFileSync(target, 'utf8')).toBe('original');
    expect(await call('file-write', update)).toMatchObject({ ok: true, path: 'actual/note.txt' });
  });

  it('pages through a long UTF-8 line without splitting characters or hiding text from the tool loop', async () => {
    const { root, call } = environment();
    const file = { path: '大 文件.txt' };
    const line = '😀中'.repeat(1_000) + '\n';
    const prefix = 'x'.repeat(600_000) + '\n';
    fs.writeFileSync(path.join(root, file.path), prefix + line + 'end');
    const first = await call('file-read', { ...file, offset: 1, limit: 1 });
    expect(first).toMatchObject({ byteOffset: prefix.length, truncated: true, editable: true });
    const expectedVersion = first.version;
    let page = first;
    let text = '';
    for (let index = 0; index < 10; index++) {
      const { summary, detailRef: reference } = canonicalizeToolResult(page);
      expect(summary).toContain(page.content);
      expect(summary).toContain(expectedVersion);
      expect(reference?.fileUri).toBe('memeloop://node/test-node/file/%E5%A4%A7%20%E6%96%87%E4%BB%B6.txt');
      text += String(page.content);
      if (!page.truncated) break;
      expect(summary).toContain(`nextByteOffset=${String(page.nextByteOffset)}`);
      expect(page.nextByteOffset).toBe(prefix.length + Buffer.byteLength(text));
      page = await call('file-read', { ...file, byteOffset: page.nextByteOffset, expectedVersion });
    }
    expect(text).toBe(line + 'end');
    expect(await call('file-read', { ...file, byteOffset: prefix.length + 1 })).toHaveProperty('error');
    for (const options of [{ offset: -1 }, { offset: 1.5 }, { offset: 0, byteOffset: 0 }, { limit: 0 }, { mode: 'reference', limit: 1 }]) {
      expect(await call('file-read', { ...file, ...options })).toHaveProperty('error');
    }
  });

  it('seeks into a file beyond the write limit and never loads a complete file for a reference', async () => {
    const { root, call } = environment();
    const file = { path: 'large.log' };
    const target = path.join(root, file.path);
    const byteOffset = 20 * 1024 * 1024;
    fs.writeFileSync(target, '');
    fs.truncateSync(target, byteOffset);
    fs.appendFileSync(target, 'tail');
    const open = vi.spyOn(fs.promises, 'open');
    expect(await call('file-read', { ...file, mode: 'reference' })).toMatchObject({ byteLength: byteOffset + 4 });
    expect(open).not.toHaveBeenCalled();
    const page = await call('file-read', { ...file, byteOffset });
    expect(page).toMatchObject({ content: 'tail', truncated: false, editable: false });
    expect(await call('file-write', { ...file, content: 'no', overwrite: true, expectedVersion: page.version })).toHaveProperty('error');
    expect(fs.statSync(target).size).toBe(byteOffset + 4);
  });

  it('confines tools and new parent creation to the workspace, even across junctions', async () => {
    const { root, call } = environment();
    const outside = directory();
    fs.writeFileSync(path.join(outside, 'private.txt'), 'outside');
    fs.symlinkSync(outside, path.join(root, 'linked'), 'junction');
    for (const target of ['linked', path.relative(root, outside), outside]) {
      for (const tool of ['file-list', 'file-search', 'file-find']) {
        expect(await call(tool, { path: target, pattern: 'outside' }), tool).toHaveProperty('error');
      }
      for (const tool of ['file-read', 'file-edit', 'file-write', 'file-tail']) {
        expect(await call(tool, { path: `${target}/private.txt`, content: 'wrong' }), tool).toHaveProperty('error');
      }
      expect(await call('file-write', { path: `${target}/new/file`, content: 'wrong' })).toHaveProperty('error');
    }
    expect(fs.readdirSync(outside)).toEqual(['private.txt']);
    expect(fs.readFileSync(path.join(outside, 'private.txt'), 'utf8')).toBe('outside');
  });

  it('combines include globs, regex and bounded match-only output without treating a leading dash as an option', async () => {
    const { root, call } = environment();
    fs.writeFileSync(path.join(root, 'fixture.ts'), '--help workspace\n--help workspace');
    fs.writeFileSync(path.join(root, 'fixture.log'), '--help unrelated');
    const filtered = await call('file-search', { pattern: '--h.lp', include: '*.ts' });
    expect(filtered).toMatchObject({ pattern: '--h.lp', path: '.', count: 2, matches: [expect.stringContaining('workspace'), expect.stringContaining('workspace')] });
    expect(await call('file-search', { path: 'fixture.log', pattern: '--help', onlyMatching: true })).toMatchObject({ matches: ['1:--help'] });
    expect(await call('file-search', { path: 'fixture.log', pattern: '--help', include: '*.ts' })).toMatchObject({ matches: [], count: 0 });
    expect(await call('file-search', { pattern: '^--h.lp', include: '*.ts', onlyMatching: true, maxMatches: 1 })).toMatchObject({
      count: 1,
      matches: [expect.stringMatching(/fixture\.ts:1:--help$/u)],
    });
    expect(await call('file-search', { pattern: 'x', include: 3 })).toHaveProperty('error');
  });

  it('falls back to system grep for filtered regexes when rg is unavailable', async context => {
    const { root, call } = environment();
    const windows = process.platform === 'win32';
    const grep = windows ? path.join(process.env.ProgramFiles ?? '', 'Git/usr/bin/grep.exe') : '/usr/bin/grep';
    if (!fs.existsSync(grep)) context.skip();
    const bin = directory();
    if (!windows) fs.symlinkSync(grep, path.join(bin, 'grep'));
    vi.stubEnv('PATH', windows ? path.dirname(grep) : bin);
    fs.writeFileSync(path.join(root, 'sample.ts'), '--help\n--held\n');
    fs.writeFileSync(path.join(root, 'ignore.log'), '--help\n');
    const response = await call('file-search', { pattern: '--hel[dp]', include: '*.ts', maxResults: 1 });
    expect(response).toMatchObject({ count: 1, matches: [expect.stringContaining('sample.ts:1:--help')] });
  });

  it('preserves default and explicit row limits, empty results and the script payload', async () => {
    const { root, call } = environment();
    fs.writeFileSync(path.join(root, 'many.txt'), 'hit\n'.repeat(260));
    const search = (options = {}) => call('file-search', { pattern: '^hit', path: 'many.txt', ...options });
    expect(await search()).toMatchObject({ count: 50, result: expect.stringContaining('Found 50 matches') });
    expect(await search({ maxMatches: 220 })).toMatchObject({ count: 220 });
    const page = await search({ format: 'json', maxResults: 2 });
    expect(canonicalizeToolResult(page).payload).toEqual({ path: 'many.txt', pattern: '^hit', count: 2, matches: ['1:hit', '2:hit'] });
    expect(await search({ pattern: 'absent' })).toMatchObject({ count: 0, matches: [], result: 'No matches found for "absent"' });
    for (const options of [{ maxResults: 0 }, { maxResults: 201 }, { maxMatches: 1, maxResults: 2 }, { format: 'unknown' }]) {
      expect(await search(options)).toHaveProperty('error');
    }
  });

  it('matches complete paths, including zero or more ** segments, without traversing links or vendor directories', async () => {
    const { root, call } = environment();
    for (const name of ['src/index.ts', 'src/lib/item1.ts', 'src/lib/item2.js', 'other/index.ts', 'src/node_modules/hidden.ts', 'src/.hidden/private.ts']) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), 'content');
    }
    const outside = directory();
    fs.writeFileSync(path.join(outside, 'secret.ts'), 'secret');
    fs.symlinkSync(outside, path.join(root, 'src/link'), 'junction');
    const find = async (pattern: string, base = '.') => {
      const { result } = await call('file-find', { pattern, path: base });
      return String(result).split('\n').slice(1).sort();
    };
    expect(await find('src/**/*.ts')).toEqual(['src/index.ts', 'src/lib/item1.ts']);
    expect(await find('src/*.ts')).toEqual(['src/index.ts']);
    expect(await find('src\\lib\\item?.{ts,js}')).toEqual(['src/lib/item1.ts', 'src/lib/item2.js']);
    expect(await find('lib/item1.ts', 'src')).toEqual(['lib/item1.ts']);
    expect(await find('*.ts')).toEqual([]);
    expect(await call('file-find', { pattern: '../**' })).toHaveProperty('error');
    expect(await call('file-search', { pattern: 'content', include: 'src/**/*.ts', maxMatches: 1 })).toMatchObject({ count: 1 });
  });
});
