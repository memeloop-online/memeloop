import assert from 'node:assert/strict';
import test from 'node:test';
import { coreVendorImport, scanSource } from '../check-portable-boundaries.mjs';

test('worker source, comments and plain strings are not module edges', () => {
  const code = [
    "const worker = String.raw`",
    "const fs = require('node:fs');",
    "const vm = require('node:vm');",
    "import(name); import('ai');`",
    "// import 'node:path'",
    "/* export * from 'libp2p' */",
    `const example = "require('ai')";`,
    "import { ok } from './portable';",
  ].join('\n');
  assert.deepEqual(scanSource(code), []);
  assert.equal(coreVendorImport(code), undefined);
});

test('all module forms, including multiline and multiple calls per line', () => {
  const code = [
    "import type { Stats } from\n 'fs';",
    "export type { URL } from\n 'node:url';",
    "import 'node:http'; import vm = require('vm');",
    "type T = import(\n 'node:net').Socket;",
    "import(\n `node:path`); require( /* comment */\n 'os');",
    "require.resolve('tls'); __require('node:crypto');",
  ].join('\n');
  assert.deepEqual(scanSource(code).map(v => v.reason),
    ['fs', 'node:url', 'node:http', 'vm', 'node:net', 'node:path', 'os', 'tls', 'node:crypto'].map(s => 'Node builtin import: ' + s));
});

test('template substitutions execute and computed dynamic imports remain blocked', () => {
  const code = "const s = `require('fs') ${require('node:vm')} ${import(\n name)}`; import(`./${name}`);";
  const issues = scanSource(code);
  assert.equal(issues.length, 3);
  assert.equal(issues[0].reason, 'Node builtin import: node:vm');
  for (const issue of issues.slice(1)) assert.match(issue.reason, /^Non-literal dynamic import/);
});

test('vendor and platform guards inspect real specifiers', () => {
  const code = "export * from\n '@libp2p/example'; __require.resolve(\n 'ai/subpath');";
  assert.equal(coreVendorImport(code), 'ai/subpath');
  const issues = scanSource(code);
  assert.match(issues[0].reason, /^Banned platform import/);
  assert.match(issues[1].reason, /^Host adapter\/vendor import/);
});
