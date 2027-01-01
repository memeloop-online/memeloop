/**
 * Pure package-manifest checks shared by the tarball verifier and its unit
 * tests. Keeping target collection separate makes it impossible for the
 * executable check to accidentally skip a nested `exports.*.types` target.
 */
export function collectLocalTargets(value, targets = []) {
  if (typeof value === 'string') {
    if (value.startsWith('./')) targets.push(value.slice(2));
    return targets;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectLocalTargets(entry, targets);
    return targets;
  }
  if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) collectLocalTargets(entry, targets);
  }
  return targets;
}

export function assertPackedTargets(manifest, packedFiles) {
  const localTargets = collectLocalTargets({
    main: manifest.main,
    module: manifest.module,
    types: manifest.types,
    bin: manifest.bin,
    exports: manifest.exports,
  });
  for (const target of localTargets) {
    if (!packedFiles.has(target)) {
      throw new Error(`${manifest.name}: packed entry target '${target}' is missing`);
    }
  }
  return localTargets;
}

// Checking only declared files would let a deleted subpath (or its types)
// silently pass. Both entry points must also be importable by ESM consumers.
export function assertWikiEntries(manifest) {
  if (manifest.name !== '@memeloop/tiddlywiki' || manifest.private || manifest.publishConfig?.access !== 'public') {
    throw new Error('Expected a public @memeloop/tiddlywiki package');
  }
  const paths = ['.', './node', './web'];
  for (const subpath of paths) {
    const entry = manifest.exports?.[subpath];
    if (!/^\.\/dist\/.+\.m?js$/.test(entry?.import) || !/^\.\/dist\/.+\.d\.m?ts$/.test(entry?.types)) {
      throw new Error(`${manifest.name}: ${subpath} needs local ESM and declaration targets`);
    }
    if (entry.require !== entry.import) {
      throw new Error(`${manifest.name}: ${subpath} require must point to the same ESM file as import`);
    }
  }
  for (const condition of ['import', 'types']) {
    if (new Set(paths.map(key => manifest.exports[key][condition])).size !== paths.length) {
      throw new Error(`${manifest.name}: root, ./node and ./web must have distinct ${condition} targets`);
    }
  }
}

export function assertPackedCliDependencies(manifests) {
  const cli = manifests.get('memeloop-cli');
  for (const name of ['memeloop', '@memeloop/libp2p', '@memeloop/tiddlywiki']) {
    const dependency = manifests.get(name);
    if (!dependency?.version || cli?.dependencies?.[name] !== `^${dependency.version}`) {
      throw new Error(`memeloop-cli: expected a runtime dependency on the packed ${name} using workspace:^`);
    }
  }
}
