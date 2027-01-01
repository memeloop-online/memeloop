import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertPackedCliDependencies,
  assertPackedTargets,
  assertWikiEntries,
  collectLocalTargets,
} from '../lib/check-packed-package.mjs';

test('packed target verification includes nested type export targets', () => {
  const manifest = {
    name: 'fixture-package',
    types: './dist/index.d.ts',
    exports: {
      './tools': {
        types: './dist/tools/index.d.ts',
        import: './dist/tools.js',
      },
    },
  };
  const targets = collectLocalTargets({
    types: manifest.types,
    exports: manifest.exports,
  });
  assert.deepEqual(targets, [
    'dist/index.d.ts',
    'dist/tools/index.d.ts',
    'dist/tools.js',
  ]);
  assertPackedTargets(manifest, new Set(targets));
});

test('packed target verification rejects a missing declaration target', () => {
  assert.throws(
    () => assertPackedTargets(
      { name: 'fixture-package', types: './dist/missing.d.ts' },
      new Set(['dist/index.js']),
    ),
    /fixture-package: packed entry target 'dist\/missing\.d\.ts' is missing/,
  );
});

const wiki = {
  name: '@memeloop/tiddlywiki',
  version: '0.1.0',
  publishConfig: { access: 'public' },
  exports: {
    '.': { types: './dist/index.d.ts', import: './dist/index.js', require: './dist/index.js' },
    './node': { types: './dist/node.d.ts', import: './dist/node.js', require: './dist/node.js' },
    './web': { types: './dist/web.d.ts', import: './dist/web.js', require: './dist/web.js' },
  },
};

test('TiddlyWiki requires separate public root, web and Node runtimes and declarations', () => {
  assertWikiEntries(wiki);
  assert.throws(() => assertWikiEntries({ ...wiki, private: true }), /public/);
  assert.throws(() => assertWikiEntries({ ...wiki, publishConfig: {} }), /public/);
  const files = collectLocalTargets(wiki.exports);
  for (const subpath of ['.', './node', './web']) {
    const missing = structuredClone(wiki);
    delete missing.exports[subpath];
    assert.throws(() => assertWikiEntries(missing), /needs local/);
    for (const condition of ['import', 'types']) {
      const broken = structuredClone(wiki);
      const file = broken.exports[subpath][condition].slice(2);
      assert.throws(() => assertPackedTargets(wiki, new Set(files.filter((f) => f !== file))), /missing/);
      delete broken.exports[subpath][condition];
      assert.throws(() => assertWikiEntries(broken), /needs local/);
    }
  }
  for (const condition of ['import', 'types']) {
    const aliased = structuredClone(wiki);
    aliased.exports['./node'][condition] = aliased.exports['.'][condition];
    aliased.exports['./node'].require = aliased.exports['./node'].import;
    assert.throws(() => assertWikiEntries(aliased), /distinct/);
  }
});

test('wiki require conditions must point to their corresponding ESM file for Node 24', () => {
  for (const subpath of ['.', './node', './web']) {
    for (const target of [undefined, './dist/other.cjs']) {
      const broken = structuredClone(wiki);
      broken.exports[subpath].require = target;
      assert.throws(() => assertWikiEntries(broken), /require must point to the same ESM file/);
    }
  }
});

test('packed CLI resolves workspace:^ to the actual Core, libp2p and wiki versions', () => {
  const dependencies = { memeloop: '^0.7.1', '@memeloop/libp2p': '^0.6.0', [wiki.name]: '^0.1.0' };
  const manifests = new Map([
    ['memeloop', { version: '0.7.1' }],
    ['@memeloop/libp2p', { version: '0.6.0' }],
    [wiki.name, wiki],
    ['memeloop-cli', { dependencies }],
  ]);
  assertPackedCliDependencies(manifests);
  for (const name of Object.keys(dependencies)) {
    for (const invalid of [undefined, 'workspace:^', 'file:../local', '^0.0.1']) {
      const broken = structuredClone(manifests);
      broken.get('memeloop-cli').dependencies[name] = invalid;
      assert.throws(() => assertPackedCliDependencies(broken), /runtime dependency/);
    }
  }
});
