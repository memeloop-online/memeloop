import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';

import { afterEach, describe, expect, it } from 'vitest';

import { runFileListRpc, runFileReadRpc, runFileSearchRpc, runFileTailRpc, runFileWriteRpc } from '../fileSystem.js';

describe('fileSystem tools', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
  });

  function mkRoot(): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'memeloop-fs-'));
    dirs.push(d);
    return d;
  }

  it('writes and reads a file with structured ref', async () => {
    const root = mkRoot();
    const write = (await runFileWriteRpc({ path: 'a.txt', content: 'hello' }, root)) as { ok?: boolean };
    expect(write.ok).toBe(true);

    const read = (await runFileReadRpc({ path: 'a.txt' }, root, 'test-node')) as Record<string, unknown>;
    expect(read.path).toBe('a.txt');
    expect(typeof read.byteLength).toBe('number');
    const structured = Object.values(read).find(
      (v) => v && typeof v === 'object' && 'detailRef' in (v as Record<string, unknown>),
    ) as { detailRef?: { type?: string } } | undefined;
    expect(structured?.detailRef?.type).toBe('file');
  });

  it('rejects a missing stable node identity for cross-device file references', () => {
    const root = mkRoot();
    expect(() => runFileReadRpc({ path: 'a.txt' }, root, '   ')).toThrow(
      'requires a stable nodeId',
    );
  });

  it('uses the same create-only default and version check in standalone RPC calls', async () => {
    const root = mkRoot();
    const file = { path: 'new.txt' };
    expect(await runFileWriteRpc({ ...file, content: '' }, root)).toMatchObject({ ok: true });
    const write = { ...file, content: 'updated' };
    expect(await runFileWriteRpc(write, root)).toMatchObject({ error: expect.stringContaining('already exists') });
    const read = await runFileReadRpc(file, root, 'test-node') as { version: string; content: string };
    expect(read.content).toBe('');
    const update = { ...write, overwrite: true, expectedVersion: read.version };
    expect(await runFileWriteRpc(update, root)).toMatchObject({ ok: true });
    expect(await runFileWriteRpc(update, root)).toHaveProperty('error');
    expect(fs.readFileSync(path.join(root, file.path), 'utf8')).toBe('updated');
  });

  it('lists directory recursively', async () => {
    const root = mkRoot();
    fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(root, 'sub', 'x.ts'), 'export const x = 1;\n', 'utf8');

    const listed = (await runFileListRpc({ path: '.', recursive: true }, root)) as {
      entries?: Array<{ name: string; type: string }>;
    };
    expect(listed.entries?.some((e) => e.name.includes('sub/x.ts'))).toBe(true);
  });

  it('tails last lines', async () => {
    const root = mkRoot();
    fs.writeFileSync(path.join(root, 'log.txt'), '1\n2\n3\n4\n', 'utf8');
    const tail = (await runFileTailRpc({ path: 'log.txt', lines: 2 }, root)) as {
      lines?: string[];
      totalLines?: number;
    };
    expect(tail.lines).toEqual(['4', '']);
    expect(tail.totalLines).toBe(5);
  });

  it('returns error when reading escaped path', async () => {
    const root = mkRoot();
    const read = (await runFileReadRpc({ path: '../etc/passwd' }, root, 'test-node')) as { error?: string };
    expect(read.error).toContain('Path escapes base directory');
  });

  it('searches text with rg', async () => {
    const root = mkRoot();
    fs.writeFileSync(path.join(root, 'x.ts'), 'function hello() {}\n', 'utf8');
    const res = (await runFileSearchRpc({ pattern: 'hello', path: '.' }, root)) as {
      count?: number;
      error?: string;
    };
    expect(res.error).toBeUndefined();
    expect((res.count ?? 0) >= 1).toBe(true);
  });

  it.each(['events.log', 'events.log.zst'])('searches one %s with Unicode previews and literal option-like patterns', async name => {
    const root = mkRoot();
    const text = Buffer.from(`前一行\n--help 中文测试很长一行\n中文${'汉字'.repeat(40_000)}😀\n`);
    fs.writeFileSync(path.join(root, name), name.endsWith('.zst') ? zstdCompressSync(text) : text);
    const search = (pattern: string, options = {}) => runFileSearchRpc({ path: name, pattern, ...options }, root);
    expect(await search('--help', { onlyMatching: true })).toMatchObject({ count: 1, matches: ['2:--help'] });
    expect(await search('^中文', { maxColumns: 3 })).toMatchObject({ matches: [expect.stringMatching(/^3:中文汉 .*omitted/u)] });
    expect(await search('^中文')).toMatchObject({ matches: [`3:中文${'汉字'.repeat(40_000)}😀`] });
    expect(await search('unknown')).toMatchObject({ count: 0, matches: [] });
  });

  it('limits matching fragments across a large compressed stream and the entire directory', async () => {
    const root = mkRoot();
    const text = '匹配 匹配 匹配\n';
    fs.writeFileSync(path.join(root, 'large.zst'), zstdCompressSync(text.repeat(300_000)));
    fs.writeFileSync(path.join(root, 'one.txt'), text);
    fs.writeFileSync(path.join(root, 'two.txt'), text);
    expect(await runFileSearchRpc({ path: 'large.zst', pattern: '匹配', onlyMatching: true, maxMatches: 2 }, root))
      .toMatchObject({ count: 2, matches: ['1:匹配', '1:匹配'] });
    expect(await runFileSearchRpc({ pattern: '匹配', maxMatches: 1 }, root)).toMatchObject({ count: 1 });
    expect(await runFileSearchRpc({ path: 'large.zst', pattern: '匹配' }, root)).toMatchObject({ error: expect.stringContaining('match count exceeds') });
  });

  it('keeps the byte budget even for a single compressed match and offers a bounded preview', async () => {
    const root = mkRoot();
    fs.writeFileSync(path.join(root, 'huge.zst'), zstdCompressSync('大'.repeat(750_000)));
    const query = { path: 'huge.zst', pattern: '^大', maxMatches: 1 };
    expect(await runFileSearchRpc(query, root)).toMatchObject({ error: expect.stringContaining('byte limit') });
    expect(await runFileSearchRpc({ ...query, maxColumns: 2 }, root)).toMatchObject({ matches: [expect.stringMatching(/^1:大大 .*omitted/u)] });
  });

  it('rejects escaped directory links, external files via linked parents, and corrupt compressed streams', async () => {
    const root = mkRoot();
    const outside = mkRoot();
    fs.writeFileSync(path.join(outside, 'other.txt'), 'not in root');
    fs.symlinkSync(outside, path.join(root, 'linked'), 'junction');
    for (const target of ['linked', 'linked/other.txt']) {
      expect(await runFileSearchRpc({ path: target, pattern: '.' }, root)).toMatchObject({ error: expect.stringContaining('escapes base') });
    }
    expect(await runFileSearchRpc({ pattern: 'not in root' }, root)).toMatchObject({ count: 0 });
    fs.writeFileSync(path.join(root, 'invalid.zst'), 'bad data');
    expect(await runFileSearchRpc({ path: 'invalid.zst', pattern: '.' }, root)).toMatchObject({ error: expect.any(String) });
    for (const invalid of [{ maxMatches: 0 }, { maxMatches: 10_001 }, { maxColumns: 1.5 }, { onlyMatching: 'yes' }]) {
      expect(await runFileSearchRpc({ pattern: '.', ...invalid }, root)).toMatchObject({ error: expect.any(String) });
    }
  });

  it('validates required args and common error branches', async () => {
    const root = mkRoot();

    const missRead = (await runFileReadRpc({}, root, 'test-node')) as any;
    expect(missRead.error).toContain("Missing 'path'");

    const missWrite = (await runFileWriteRpc({ path: 'a.txt' }, root)) as any;
    expect(missWrite.error).toContain("invalid 'content'");

    const badList = (await runFileListRpc({ path: 'missing.txt' }, root)) as any;
    expect(badList.error).toBeTruthy();

    const missSearch = (await runFileSearchRpc({}, root)) as any;
    expect(missSearch.error).toContain("Missing 'pattern'");

    const missTail = (await runFileTailRpc({}, root)) as any;
    expect(missTail.error).toContain("Missing 'path'");
  });

  it('summarizes read as URI reference without inlining file bytes', async () => {
    const root = mkRoot();
    fs.writeFileSync(path.join(root, 'ref.txt'), 'not inline', 'utf8');
    const read = await runFileReadRpc({ path: 'ref.txt', mode: 'reference' }, root, 'test-node');
    expect(read).toMatchObject({
      byteLength: 10,
      __memeloopToolResult: {
        summary: expect.stringContaining('ref.txt (10 bytes). Full content: memeloop://'),
        detailRef: { type: 'file', nodeId: 'test-node', fileUri: 'memeloop://node/test-node/file/ref.txt' },
      },
    });
    expect(read).not.toHaveProperty('version');
    expect(JSON.stringify(read)).not.toContain('not inline');
  });

  it('search resolves on rg exit code 1 (no matches)', async () => {
    const root = mkRoot();
    fs.writeFileSync(path.join(root, 'x.ts'), 'function hello() {}\n', 'utf8');
    const res = (await runFileSearchRpc({ pattern: 'no_such_symbol', path: '.' }, root)) as any;
    expect(res.error).toBeUndefined();
    expect(res.count).toBe(0);
    expect(res.matches).toEqual([]);
  });

  it('search returns error+hint when rg fails (invalid regex)', async () => {
    const root = mkRoot();
    fs.writeFileSync(path.join(root, 'x.ts'), 'function hello() {}\n', 'utf8');
    const res = (await runFileSearchRpc({ pattern: '[', path: '.' }, root)) as any;
    expect(res.error).toBeTruthy();
    expect(res.hint).toContain('ripgrep');
  });

  it('lists returns Not a directory when path points to a file', async () => {
    const root = mkRoot();
    fs.writeFileSync(path.join(root, 'a.txt'), 'x', 'utf8');
    const res = (await runFileListRpc({ path: 'a.txt' }, root)) as any;
    expect(res.error).toContain('Not a directory');
    expect(res.path).toBeTruthy();
  });
});
