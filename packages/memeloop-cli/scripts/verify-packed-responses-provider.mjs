import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const corePackageDirectory = path.resolve(packageDirectory, '../memeloop');
const libp2pPackageDirectory = path.resolve(packageDirectory, '../memeloop-libp2p');
const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'memeloop-cli-packed-provider-'));
const corePackageVersion = JSON.parse(fs.readFileSync(path.join(corePackageDirectory, 'package.json'), 'utf8')).version;
const libp2pPackageVersion = JSON.parse(fs.readFileSync(path.join(libp2pPackageDirectory, 'package.json'), 'utf8')).version;
const cliPackageVersion = JSON.parse(fs.readFileSync(path.join(packageDirectory, 'package.json'), 'utf8')).version;

function run(command, arguments_, options = {}) {
  const result = spawnSync(command, arguments_, {
    cwd: options.cwd ?? packageDirectory,
    encoding: 'utf8',
    env: { ...process.env, PUPPETEER_SKIP_DOWNLOAD: 'true', ...options.env },
    maxBuffer: 8 * 1024 * 1024,
    timeout: options.timeout ?? 240_000,
  });
  if (result.error || result.status !== 0) {
    const reason = result.error?.message ?? `exit ${String(result.status)}`;
    throw new Error(`${command} ${arguments_.join(' ')} failed: ${reason}\n${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

try {
  let coreTarball = process.env.MEMELOOP_CORE_TARBALL;
  let libp2pTarball = process.env.MEMELOOP_LIBP2P_TARBALL;
  let cliTarball = process.env.MEMELOOP_CLI_TARBALL;
  if (coreTarball || libp2pTarball || cliTarball) {
    assert.ok(coreTarball && libp2pTarball && cliTarball, 'all three exact package archives must be supplied together');
    coreTarball = path.resolve(coreTarball);
    libp2pTarball = path.resolve(libp2pTarball);
    cliTarball = path.resolve(cliTarball);
    assert.ok(fs.statSync(coreTarball).isFile(), 'the supplied Core archive is not a file');
    assert.ok(fs.statSync(libp2pTarball).isFile(), 'the supplied libp2p archive is not a file');
    assert.ok(fs.statSync(cliTarball).isFile(), 'the supplied CLI archive is not a file');
  } else {
    run('pnpm', ['pack', '--pack-destination', temporaryDirectory], { cwd: corePackageDirectory });
    run('pnpm', ['pack', '--pack-destination', temporaryDirectory], { cwd: libp2pPackageDirectory });
    run('pnpm', ['pack', '--pack-destination', temporaryDirectory]);
    const tarballs = fs.readdirSync(temporaryDirectory).filter(file => file.endsWith('.tgz'));
    assert.equal(tarballs.length, 3, 'pnpm pack must create the Core, libp2p, and CLI archives');
    const coreArchive = tarballs.find(file => file === `memeloop-${corePackageVersion}.tgz`);
    const libp2pArchive = tarballs.find(file => file === `memeloop-libp2p-${libp2pPackageVersion}.tgz`);
    const cliArchive = tarballs.find(file => file === `memeloop-cli-${cliPackageVersion}.tgz`);
    assert.ok(coreArchive, `Core ${corePackageVersion} archive is missing`);
    assert.ok(libp2pArchive, `libp2p ${libp2pPackageVersion} archive is missing`);
    assert.ok(cliArchive, `CLI ${cliPackageVersion} archive is missing`);
    coreTarball = path.join(temporaryDirectory, coreArchive);
    libp2pTarball = path.join(temporaryDirectory, libp2pArchive);
    cliTarball = path.join(temporaryDirectory, cliArchive);
  }
  const adapterTarballs = ['ai-sdk', 'acp', 'tiddlywiki'].map(name => {
    const supplied = process.env['MEMELOOP_' + name.toUpperCase().replace('-', '_') + '_TARBALL'];
    if (supplied) return path.resolve(supplied);
    const cwd = path.resolve(packageDirectory, '../memeloop-' + name);
    const { version } = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
    run('pnpm', ['pack', '--pack-destination', temporaryDirectory], { cwd });
    return path.join(temporaryDirectory, 'memeloop-' + name + '-' + version + '.tgz');
  });
  const installDirectory = path.join(temporaryDirectory, 'install');
  fs.mkdirSync(installDirectory);
  fs.writeFileSync(
    path.join(installDirectory, 'package.json'),
    JSON.stringify({ name: 'memeloop-cli-packed-provider-check', private: true, type: 'module' }),
  );
  run(
    'npm',
    [
      'install',
      '--no-audit',
      '--no-fund',
      '--no-package-lock',
      coreTarball,
      libp2pTarball,
      ...adapterTarballs,
      cliTarball,
    ],
    { cwd: installDirectory },
  );

  fs.writeFileSync(
    path.join(installDirectory, 'consumer.mts'),
    [
      "import type { TiddlerFields } from 'memeloop-cli';",
      "import type { AgentDefinition } from 'memeloop';",
      "const fields: TiddlerFields = { title: 'Strict consumer', text: 'ok' };",
      'declare const definition: AgentDefinition;',
      'void fields;',
      'void definition;',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(installDirectory, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        noEmit: true,
        skipLibCheck: false,
        strict: true,
        target: 'ES2022',
        types: ['node'],
      },
      files: ['consumer.mts'],
    }),
  );
  run(process.execPath, [path.join(installDirectory, 'node_modules/typescript/bin/tsc')], {
    cwd: installDirectory,
  });

  const runner = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createNodeRuntime, loadConfig } from 'memeloop-cli';
import { createLLMProviderFromAccountRoute } from '@memeloop/ai-sdk';

const coreManifest = JSON.parse(fs.readFileSync(new URL('./node_modules/memeloop/package.json', import.meta.url), 'utf8'));
assert.equal(coreManifest.version, ${JSON.stringify(corePackageVersion)}, 'the clean install must use the packed Core archive');
const requests = [];
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  const bodyText = typeof init.body === 'string'
    ? init.body
    : new TextDecoder().decode(init.body);
  requests.push({ method: init.method, path: url.pathname, body: JSON.parse(bodyText) });
  return new Response(
    JSON.stringify({ error: { message: 'intercepted', type: 'invalid_request_error' } }),
    { status: 400, headers: { 'content-type': 'application/json' } },
  );
};

const account = {
  providerId: 'packed-compatible',
  providerType: 'openai-compatible',
  baseUrl: 'https://packed-provider.invalid/v1',
  models: [
    { modelId: 'reasoning', wireModelId: 'gpt-5.6-luna', apiMode: 'responses' },
    { modelId: 'chat', wireModelId: 'westlake/deepseek', apiMode: 'chat-completions' },
  ],
};
const responsesProvider = await createLLMProviderFromAccountRoute({
  account,
  route: account.models[0],
  apiKey: 'test-only',
});
const chatCompletionsProvider = await createLLMProviderFromAccountRoute({
  account,
  route: account.models[1],
  apiKey: 'test-only',
});
assert.equal(responsesProvider.model().provider, 'openai.responses');
assert.equal(responsesProvider.model().modelId, 'gpt-5.6-luna');
assert.equal(chatCompletionsProvider.model().provider, 'packed-compatible.chat');
assert.equal(chatCompletionsProvider.model().modelId, 'westlake/deepseek');

for (const [provider, logicalModelId, wireModelId, apiMode] of [
  [responsesProvider, 'reasoning', 'gpt-5.6-luna', 'responses'],
  [chatCompletionsProvider, 'chat', 'westlake/deepseek', 'chat-completions'],
]) {
  let interceptedError = false;
  try {
    const output = await provider.chat({
      providerId: provider.name,
      logicalModelId,
      wireModelId,
      apiMode,
      messages: [{ role: 'user', content: 'test' }],
      maxOutputTokens: 16,
      stream: true,
    });
    for await (const _chunk of output) {
      // The intercepted 400 response must fail before yielding text.
    }
  } catch {
    interceptedError = true;
  }
  assert.equal(interceptedError, true);
}
assert.deepEqual(
  requests.map(request => ({
    method: request.method,
    path: request.path,
    model: request.body.model,
  })),
  [
    { method: 'POST', path: '/v1/responses', model: 'gpt-5.6-luna' },
    { method: 'POST', path: '/v1/chat/completions', model: 'westlake/deepseek' },
  ],
);
requests.length = 0;

const runtimeDataDirectory = fs.mkdtempSync(path.join(process.cwd(), 'memeloop-packed-multi-model-'));
process.env.MEMELOOP_DATA_DIR = runtimeDataDirectory;
const secretRef = 'provider-config/packed-compatible/api-key';
fs.writeFileSync(path.join(runtimeDataDirectory, 'auth.yaml'), JSON.stringify({
  [secretRef]: { type: 'api', key: 'test-only' },
}), { mode: 0o600 });
const configPath = path.join(runtimeDataDirectory, 'memeloop-cli.yaml');
fs.writeFileSync(configPath, JSON.stringify({
  defaultModelConfig: { providerId: account.providerId, modelId: 'chat' },
  providers: [{
    ...account,
    secretRef,
    models: [
      { ...account.models[1], requestDefaults: { maxOutputTokens: 32768 } },
      { modelId: 'long-chat', wireModelId: 'kimi-k3-256k', apiMode: 'chat-completions', requestDefaults: { maxOutputTokens: 131072, topP: 0.95 } },
      { ...account.models[0], requestDefaults: { maxOutputTokens: 128000 } },
      { modelId: 'long-reasoning', wireModelId: 'gpt-5.6-sol', apiMode: 'responses', requestDefaults: { maxOutputTokens: 128000 } },
    ],
  }],
}));
const config = loadConfig(configPath);
const runtime = await createNodeRuntime({
  dataDir: runtimeDataDirectory,
  includeVscodeCli: false,
  localNodeId: 'packed-multi-model',
  config,
});
try {
  for (const modelId of ['chat', 'long-chat', 'reasoning', 'long-reasoning']) {
    const route = config.providers[0].models.find(model => model.modelId === modelId);
    assert.ok(route, 'expected an exact configured route for ' + modelId);
    let interceptedError = false;
    try {
      const output = runtime.context.llmProvider.chat({
        providerId: account.providerId,
        logicalModelId: route.modelId,
        wireModelId: route.wireModelId,
        apiMode: route.apiMode,
        messages: [{ role: 'user', content: 'test' }],
        stream: true,
      });
      for await (const _chunk of output) {
        // The intercepted 400 response must fail before yielding text.
      }
    } catch {
      interceptedError = true;
    }
    assert.equal(interceptedError, true);
  }
  assert.deepEqual(
    requests.map(request => ({ path: request.path, model: request.body.model })),
    [
      { path: '/v1/chat/completions', model: 'westlake/deepseek' },
      { path: '/v1/chat/completions', model: 'kimi-k3-256k' },
      { path: '/v1/responses', model: 'gpt-5.6-luna' },
      { path: '/v1/responses', model: 'gpt-5.6-sol' },
    ],
  );
  assert.equal(requests[0].body.max_tokens, 32768);
  assert.equal(requests[1].body.max_tokens, 131072);
  assert.equal(requests[1].body.top_p, 0.95);
  assert.equal(requests[2].body.max_output_tokens, 128000);
  assert.equal(requests[3].body.max_output_tokens, 128000);
} finally {
  await runtime.stop();
  fs.rmSync(runtimeDataDirectory, { recursive: true, force: true });
}
// The SDK may retain idle timers. This isolated runner has stopped the runtime
// and finished every assertion; exit only once the result has been flushed.
process.stdout.write(JSON.stringify({
  coreVersion: coreManifest.version,
  providers: ['openai.responses', 'packed-compatible.chat'],
  paths: requests.map(request => request.path),
  intercepted: true,
}), () => process.exit(0));
`;
  const runnerPath = path.join(installDirectory, 'verify.mjs');
  fs.writeFileSync(runnerPath, runner);
  const output = run(process.execPath, [runnerPath], { cwd: installDirectory });
  assert.deepEqual(JSON.parse(output), {
    coreVersion: corePackageVersion,
    providers: ['openai.responses', 'packed-compatible.chat'],
    paths: [
      '/v1/chat/completions',
      '/v1/chat/completions',
      '/v1/responses',
      '/v1/responses',
    ],
    intercepted: true,
  });
  process.stdout.write(`${output}\n`);
} finally {
  fs.rmSync(temporaryDirectory, { recursive: true, force: true });
}
