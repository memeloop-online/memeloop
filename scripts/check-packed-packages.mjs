#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { bundledVendor, coreVendorEdges, coreVendorImport } from './check-portable-boundaries.mjs';
import { mkdir, readFile, readdir, mkdtemp, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertPackedCliDependencies, assertPackedTargets, assertWikiEntries } from './lib/check-packed-package.mjs';

const execFileAsync = promisify(execFile);
const root = path.resolve(import.meta.dirname, '..');
const packageDirectories = [
  'packages/memeloop',
  'packages/memeloop-mcp',
  'packages/memeloop-acp',
  'packages/memeloop-ai-sdk',
  'packages/memeloop-tiddlywiki',
  'packages/memeloop-libp2p',
  'packages/memeloop-cli',
  'packages/memeloop-protocol',
  'packages/memeloop-react-ui',
];

const adapters = {
  '@memeloop/mcp': {
    '.': ['createMcpToolSource', 'McpToolError'],
    './node': ['connectStdio'],
  },
  '@memeloop/acp': {
    './client': ['connectAgent', 'codexAgent'],
    './agent': ['serveAgent'],
  },
  '@memeloop/ai-sdk': {
    '.': ['createLLMProviderFromAccount', 'createLLMProviderFromAccountRoute'],
    './provider': ['createAiSdkProvider'],
  },
};

export function assertAdapterEntries(manifest) {
  const { name, exports } = manifest;
  if (manifest.private || !adapters[name]) throw new Error('Expected distributable adapter: ' + name);
  const paths = Object.keys(adapters[name]);
  for (const condition of ['types', 'import', 'require']) {
    const targets = paths.map(key => exports?.[key]?.[condition]);
    if (condition === 'require' && ['@memeloop/acp', '@memeloop/mcp'].includes(name) && targets.every(t => !t)) continue;
    const pattern = condition === 'types' ? /^\.\/dist\/.+\.d\.m?ts$/ :
      condition === 'require' ? /^\.\/dist\/.+\.[cm]?js$/ : /^\.\/dist\/.+\.m?js$/;
    if (!targets.every(t => pattern.test(t)) || new Set(targets).size !== paths.length) {
      throw new Error(name + ': expected distinct local ' + condition + ' targets');
    }
  }
}

export function assertAdapterDependencies(manifests) {
  const cli = manifests.get('memeloop-cli');
  for (const name of ['@memeloop/acp', '@memeloop/ai-sdk']) {
    const version = manifests.get(name)?.version;
    if (!version || cli?.dependencies?.[name] !== '^' + version) {
      throw new Error('memeloop-cli: expected runtime dependency on packed ' + name);
    }
  }
  const core = manifests.get('memeloop');
  const sdk = manifests.get('@memeloop/ai-sdk');
  if (!core?.version || sdk.peerDependencies?.memeloop !== '^' + core.version || sdk.peerDependenciesMeta?.memeloop?.optional) {
    throw new Error('@memeloop/ai-sdk: expected peer on packed memeloop');
  }
  const edges = coreVendorEdges(core);
  if (edges.length) throw new Error('memeloop: forbidden vendor ' + edges.join(', '));
}

export function assertCoreArtifact(file, text) {
  if (file.endsWith('.map')) {
    const source = JSON.parse(text).sources?.find(bundledVendor);
    if (source) throw new Error(file + ': bundled vendor ' + source);
    return;
  }
  const spec = coreVendorImport(text);
  if (spec || /\b(?:createAiSdkProvider|createLLMProviderFromAccount(?:Route)?)\b/.test(text) ||
      [...text.matchAll(/node_modules\/[^\s'"()]+/g)].some(([source]) => bundledVendor(source))) {
    throw new Error(file + ': vendor code in core: ' + (spec ?? 'bundled adapter'));
  }
}

// Reuse only declared runtime dependencies, not the workspace node_modules tree.
// Optional hosts (notably codex-acp) must not be needed to load the public API.
async function stagePackage(archive, cwd, destination, manifest) {
  const extracted = path.join(destination, 'consumer', 'node_modules', manifest.name);
  await mkdir(extracted, { recursive: true });
  await execFileAsync('tar', ['-xzf', archive, '--strip-components=1', '-C', extracted]);
  if (manifest.name === 'memeloop') {
    for (const file of await readdir(extracted, { recursive: true })) {
      if (/\.(?:[cm]?js|d\.[cm]?ts)(?:\.map)?$/.test(file)) {
        assertCoreArtifact(file, await readFile(path.join(extracted, file), 'utf8'));
      }
    }
  }
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    const source = [cwd, root].map(base => path.join(base, 'node_modules', name)).find(p => existsSync(p));
    if (!source) throw new Error(manifest.name + ': missing installed dependency ' + name);
    const target = path.join(extracted, 'node_modules', name);
    await mkdir(path.dirname(target), { recursive: true });
    await symlink(source, target, 'junction');
  }
}

async function verifyAdapters(destination, manifests) {
  const cwd = path.join(destination, 'consumer');
  for (const condition of ['require', 'import']) {
    const checks = [];
    for (const [name, entries] of Object.entries(adapters)) {
      for (const [key, functions] of Object.entries(entries)) {
        if (!manifests.get(name).exports[key][condition]) continue;
        checks.push([name + key.slice(1), functions]);
      }
    }
    const code = 'const checks = ' + JSON.stringify(checks) + ';' +
      'for (const [spec, names] of checks) {' +
      'const api = ' + (condition === 'import' ? 'await import(spec)' : 'require(spec)') + ';' +
      'for (const key of names) if (typeof api[key] !== "function") throw Error(spec + ": missing " + key); }';
    await execFileAsync(process.execPath, ['--input-type=' + (condition === 'import' ? 'module' : 'commonjs'), '-e', code],
      { cwd, timeout: 30_000, windowsHide: true });
  }
}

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
  // Bundle the published portable graph without Node polyfills or workspace dependencies.
  await build({ entryPoints: [path.join(extracted, 'dist/web.js')], bundle: true, platform: 'browser', write: false });
  // Node self-references resolve through the tarball's own exports map. Only
  // dependencies are reused from the workspace, not the built entry points.
  await symlink(path.join(cwd, 'node_modules'), path.join(extracted, 'node_modules'), 'junction');
  // Require first in a fresh CommonJS process, like Desktop's tsx/cjs worker.
  // Node 24 can require synchronous ESM, but not a graph with top-level await.
  await execFileAsync(process.execPath, ['--input-type=commonjs', '--eval', `
    const assert = require('node:assert/strict');
    const wiki = require('@memeloop/tiddlywiki');
    const node = require('@memeloop/tiddlywiki/node');
    const web = require('@memeloop/tiddlywiki/web');
    assert.deepEqual(Object.keys(web), ['wikiWebRpc']);
    assert.equal(web.wikiWebRpc, node.wikiWebRpc);
    assert.equal(web.wikiWebRpc.method, 'memeloop.wiki.request');
    for (const name of ['serveWikiRequest', 'packWikiResponse', 'unpackWikiResponse']) assert.equal(typeof node[name], 'function');
    assert.equal(typeof wiki.createWikiHost, 'function');
    assert.equal(typeof wiki.createWikiDirectory, 'function');
    assert.equal(typeof node.bootWiki, 'function');
    assert.ok(!('bootWiki' in wiki), 'Keep Node-only wiki boot out of the portable root');
    Promise.all([import('@memeloop/tiddlywiki'), import('@memeloop/tiddlywiki/node'), import('@memeloop/tiddlywiki/web')])
      .then(([root, host, portable]) => {
        assert.equal(portable.wikiWebRpc, host.wikiWebRpc);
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
  const source = JSON.parse(await readFile(path.join(cwd, 'package.json'), 'utf8'));
  if (manifest.name !== source.name || manifest.version !== source.version) {
    throw new Error(packageDirectory + ': packed identity differs from workspace');
  }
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
  if (adapters[manifest.name]) assertAdapterEntries(manifest);
  if (manifest.name === 'memeloop' || adapters[manifest.name]) {
    await stagePackage(archive, cwd, destination, manifest);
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

export function assertBuiltExports(core, cli) {
  for (
    const name of [
      'createMemeLoopRuntime',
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
      'createCliDeviceNetworkService',
      'ToolRegistry',
      'SQLiteControlStore',
    ]
  ) {
    if (typeof cli[name] !== 'function') throw new Error(`memeloop-cli: missing built export '${name}'`);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const destination = await mkdtemp(path.join(process.env.MEMELOOP_PACK_TMPDIR || tmpdir(), 'memeloop-packed-packages-'));
  try {
    const inspected = [];
    const manifests = new Map();
    for (const packageDirectory of packageDirectories) {
      inspected.push(await inspectPackedPackage(packageDirectory, destination, manifests));
    }
    assertPackedCliDependencies(manifests);
    assertAdapterDependencies(manifests);
    const coreVersion = manifests.get('memeloop').version;
    for (const name of ['@memeloop/tiddlywiki', '@memeloop/react-ui']) {
      if (manifests.get(name).peerDependencies?.memeloop !== '^' + coreVersion) throw new Error(`${name}: wrong Core peer`);
    }
    if (manifests.get('@memeloop/protocol').dependencies?.memeloop !== coreVersion) throw new Error('Protocol needs the matching Core');
    const minor = coreVersion.split('.').slice(0, 2).join('.');
    if (!manifests.get('@memeloop/libp2p').peerDependencies.memeloop.split(' || ').includes(`^${minor}.0`)) {
      throw new Error('libp2p peer range does not include this Core minor');
    }
    await verifyAdapters(destination, manifests);
    const [core, cli] = await Promise.all([
      import('../packages/memeloop/dist/index.js'),
      import('../packages/memeloop-cli/dist/index.js'),
    ]);
    assertBuiltExports(core, cli);
    const mobile = await import('../packages/memeloop/dist/mobile.js');
    for (const api of [core, mobile]) {
      if (api.conversationGetTool?.toolId !== 'conversation-get' || api.conversationUpdateTool?.toolId !== 'conversation-update') {
        throw new Error('Desktop and mobile must share conversation tool contracts');
      }
    }
    for (const api of [await import('../packages/memeloop/dist/device-network.js'), await import('../packages/memeloop/dist/device-network-portable.js')]) {
      if (typeof api.createPairedScriptDevices !== 'function' || typeof api.createScriptToolsRpcHandler !== 'function') {
        throw new Error('Both device network entries must expose paired script tools');
      }
    }
    console.log(JSON.stringify({ ok: true, packages: inspected }, null, 2));
  } finally {
    await rm(destination, { recursive: true, force: true });
  }
}
