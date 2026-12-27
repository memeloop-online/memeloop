#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertPackedCliDependencies, assertPackedTargets, assertWikiEntries } from './lib/check-packed-package.mjs';

const execFileAsync = promisify(execFile);
const root = path.resolve(import.meta.dirname, '..');
const packageDirectories = [
  'packages/memeloop',
  'packages/memeloop-tiddlywiki',
  'packages/memeloop-libp2p',
  'packages/memeloop-cli',
  'packages/memeloop-protocol',
  'packages/memeloop-react-ui',
];

function containsWorkspaceProtocol(value) {
  if (typeof value === 'string') return value.startsWith('workspace:');
  if (Array.isArray(value)) return value.some(containsWorkspaceProtocol);
  if (value && typeof value === 'object') {
    return Object.values(value).some(containsWorkspaceProtocol);
  }
  return false;
}

async function verifyPackedWiki(archive, cwd, destination) {
  const unpacked = await mkdtemp(path.join(destination, 'wiki-'));
  await execFileAsync('tar', ['-xzf', archive, '-C', unpacked]);
  const extracted = path.join(unpacked, 'package');
  // Node self-references resolve through the tarball's own exports map. Only
  // dependencies are reused from the workspace, not the built entry points.
  await symlink(path.join(cwd, 'node_modules'), path.join(extracted, 'node_modules'), 'junction');
  // Require first in a fresh CommonJS process, like Desktop's tsx/cjs worker.
  // Node 24 can require synchronous ESM, but not a graph with top-level await.
  await execFileAsync(process.execPath, ['--input-type=commonjs', '--eval', `
    const assert = require('node:assert/strict');
    const wiki = require('@memeloop/tiddlywiki');
    const node = require('@memeloop/tiddlywiki/node');
    assert.equal(typeof wiki.createWikiHost, 'function');
    assert.equal(typeof wiki.createWikiDirectory, 'function');
    assert.equal(typeof node.bootWiki, 'function');
    assert.ok(!('bootWiki' in wiki), 'Keep Node-only wiki boot out of the portable root');
    Promise.all([import('@memeloop/tiddlywiki'), import('@memeloop/tiddlywiki/node')])
      .then(([root, host]) => {
        assert.equal(root.createWikiHost, wiki.createWikiHost);
        assert.equal(root.createWikiDirectory, wiki.createWikiDirectory);
        assert.equal(host.bootWiki, node.bootWiki);
      }).catch(error => { console.error(error); process.exitCode = 1; });
  `], { cwd: extracted, timeout: 30_000, windowsHide: true });
}

async function inspectPackedPackage(packageDirectory, destination, manifests) {
  const cwd = path.join(root, packageDirectory);
  // Windows execFile cannot execute pnpm.cmd. Reuse the pnpm JS entry that
  // launched this script so nested packs use the same version without a shell.
  const cli = process.env.npm_execpath;
  const useNode = cli && path.isAbsolute(cli) && /[/\\]pnpm\.[cm]?js$/i.test(cli);
  const args = ['pack', '--pack-destination', destination];
  const { stdout } = await execFileAsync(
    useNode ? process.execPath : 'pnpm',
    useNode ? [cli, ...args] : args,
    { cwd, maxBuffer: 16 * 1024 * 1024 },
  );
  const archiveLine = stdout.trim().split(/\r?\n/).at(-1);
  if (!archiveLine?.endsWith('.tgz')) {
    throw new Error(`${packageDirectory}: pnpm pack did not report a tarball`);
  }
  const archive = path.resolve(cwd, archiveLine);
  const { stdout: manifestJson } = await execFileAsync(
    'tar',
    ['-xOzf', archive, 'package/package.json'],
    { maxBuffer: 4 * 1024 * 1024 },
  );
  const manifest = JSON.parse(manifestJson);
  if (containsWorkspaceProtocol(manifest)) {
    throw new Error(`${manifest.name}: packed manifest contains an unpublishable workspace protocol`);
  }

  const { stdout: tarListing } = await execFileAsync(
    'tar',
    ['-tzf', archive],
    { maxBuffer: 16 * 1024 * 1024 },
  );
  const packedFiles = new Set(
    tarListing
      .trim()
      .split(/\r?\n/)
      .map((entry) => entry.replace(/^package\//, '')),
  );
  const archiveStats = await stat(archive);
  const forbiddenPackedFile = [...packedFiles].find(
    (file) => file.startsWith('src/') || file.includes('/__tests__/'),
  );
  if (forbiddenPackedFile) {
    throw new Error(`${manifest.name}: packed source/test file '${forbiddenPackedFile}' must not ship`);
  }
  assertPackedTargets(manifest, packedFiles);
  if (packageDirectory === 'packages/memeloop-tiddlywiki') {
    assertWikiEntries(manifest);
    await verifyPackedWiki(archive, cwd, destination);
  }
  manifests.set(manifest.name, manifest);
  if (manifest.name === 'memeloop') {
    await execFileAsync(process.execPath, [path.join(cwd, 'scripts/check-packed-model-exports.mjs'), archive], {
      cwd,
      maxBuffer: 4 * 1024 * 1024,
    });
  }
  return {
    name: manifest.name,
    version: manifest.version,
    files: packedFiles.size,
    archiveBytes: archiveStats.size,
  };
}

async function verifyBuiltExports() {
  const [core, cli] = await Promise.all([
    import(new URL('../packages/memeloop/dist/index.js', import.meta.url)),
    import(new URL('../packages/memeloop-cli/dist/index.js', import.meta.url)),
  ]);
  for (
    const name of [
      'createNamespacedOrchestrationClient',
      'createDeviceOrchestrationTransport',
      'createRemoteOrchestrationClient',
    ]
  ) {
    if (typeof core[name] !== 'function') throw new Error(`memeloop: missing built export '${name}'`);
  }
  for (
    const name of [
      'createNodeRuntime',
      'createOrdinaryPeerOrchestrationHandler',
      'ordinaryPeerNamespace',
    ]
  ) {
    if (typeof cli[name] !== 'function') throw new Error(`memeloop-cli: missing built export '${name}'`);
  }
}

const destination = await mkdtemp(path.join(process.env.MEMELOOP_PACK_TMPDIR || tmpdir(), 'memeloop-packed-packages-'));
try {
  const inspected = [];
  const manifests = new Map();
  for (const packageDirectory of packageDirectories) {
    inspected.push(await inspectPackedPackage(packageDirectory, destination, manifests));
  }
  assertPackedCliDependencies(manifests);
  await verifyBuiltExports();
  console.log(JSON.stringify({ ok: true, packages: inspected }, null, 2));
} finally {
  await rm(destination, { recursive: true, force: true });
}
