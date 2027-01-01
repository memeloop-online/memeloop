import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { assertAdapterDependencies, assertAdapterEntries, assertBuiltExports, assertCoreArtifact } from '../check-packed-packages.mjs';
import { coreVendorEdges } from '../check-portable-boundaries.mjs';

function workspace(dir) {
  return JSON.parse(readFileSync(new URL('../../packages/' + dir + '/package.json', import.meta.url), 'utf8'));
}

test('built host checks cover the local runtime, storage, registry and portable device APIs', () => {
  const core = {
    createMemeLoopRuntime() {},
    createNamespacedOrchestrationClient() {},
    createDeviceOrchestrationTransport() {},
    createRemoteOrchestrationClient() {},
  };
  const cli = {
    createNodeRuntime() {},
    createCliDeviceNetworkService() {},
    ToolRegistry: class {},
    SQLiteControlStore: class {},
  };
  assertBuiltExports(core, cli);
  for (const name of Object.keys(core)) {
    assert.throws(() => assertBuiltExports({ ...core, [name]: null }, cli), new RegExp(`memeloop: missing built export '${name}'`));
  }
  for (const name of Object.keys(cli)) {
    assert.throws(() => assertBuiltExports(core, { ...cli, [name]: null }), new RegExp(`memeloop-cli: missing built export '${name}'`));
  }
});

test('ACP and MCP entries are ESM; SDK ships both formats', () => {
  for (const dir of ['memeloop-mcp', 'memeloop-acp', 'memeloop-ai-sdk']) {
    const manifest = workspace(dir);
    assertAdapterEntries(manifest);
    for (const key of Object.keys(manifest.exports)) {
      for (const condition of ['types', 'import', ...(dir !== 'memeloop-ai-sdk' ? [] : ['require'])]) {
        const copy = structuredClone(manifest);
        delete copy.exports[key][condition];
        assert.throws(() => assertAdapterEntries(copy), /targets/);
      }
    }
  }
});

test('CLI runtime and SDK peer ranges follow packed versions, not local links', () => {
  const packages = ['memeloop', 'memeloop-cli', 'memeloop-acp', 'memeloop-ai-sdk'].map(workspace);
  const manifests = new Map(packages.map(m => [m.name, m]));
  const [core, cli, acp, sdk] = packages;
  for (const [deps, target] of [[cli.dependencies, acp], [cli.dependencies, sdk], [sdk.peerDependencies, core]]) {
    assert.equal(deps[target.name], 'workspace:^');
    deps[target.name] = '^' + target.version;
  }
  assertAdapterDependencies(manifests);
  for (const [deps, name] of [[cli.dependencies, acp.name], [cli.dependencies, sdk.name], [sdk.peerDependencies, core.name]]) {
    const valid = deps[name];
    for (const bad of [undefined, 'workspace:^', 'file:../local', '^0.0.0']) {
      deps[name] = bad;
      assert.throws(() => assertAdapterDependencies(manifests));
    }
    deps[name] = valid;
  }
});

test('core rejects optional, peer, alias and bundled host adapters', () => {
  for (const manifest of [
    { dependencies: { '@memeloop/mcp': '*' } },
    { dependencies: { '@modelcontextprotocol/sdk': '*' } },
    { optionalDependencies: { '@memeloop/acp': '*' } },
    { peerDependencies: { '@memeloop/ai-sdk': '*' } },
    { dependencies: { adapter: 'npm:ai@7' } },
    { bundledDependencies: ['@agentclientprotocol/sdk'] },
  ]) assert.equal(coreVendorEdges(manifest).length, 1);
  assert.deepEqual(coreVendorEdges({ dependencies: { airtable: '*' } }), []);
});

test('core checks chunks, declarations and source maps without banning catalog text', () => {
  for (const code of [
    'import("@memeloop/mcp/node")', 'require("@modelcontextprotocol/sdk/client")',
    'export * from "@memeloop/acp/client"', 'import("@ai-sdk/openai")',
    'require("@memeloop/ai-sdk/provider")', 'type Model = import("ai").LanguageModel',
    '// ../../node_modules/ollama-ai-provider-v2/dist/index.js',
  ]) assert.throws(() => assertCoreArtifact('chunk.cjs', code), /vendor/);
  assert.throws(() => assertCoreArtifact('chunk.js.map', JSON.stringify({ sources: ['../node_modules/ai/dist/index.js'] })), /vendor/);
  assertCoreArtifact('catalog.js', 'const npm = "@ai-sdk/openai"');
  assertCoreArtifact('mobile.js', 'import { parse } from "zod"');
});
