#!/usr/bin/env node
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { isBuiltin } from 'node:module';
import { pathToFileURL } from 'node:url';

import ts from 'typescript';

const ROOT = resolve(import.meta.dirname, '..');
const SRC = join(ROOT, 'packages', 'memeloop', 'src');
const CORE_PACKAGE_JSON = join(ROOT, 'packages', 'memeloop', 'package.json');
const CLI_SRC = join(ROOT, 'packages', 'memeloop-cli', 'src');
const REACT_UI_SRC = join(ROOT, 'packages', 'memeloop-react-ui', 'src');

const NODE_BUILTINS = new Set([
  'fs', 'path', 'crypto', 'child_process', 'net', 'http', 'https',
  'os', 'tls', 'dgram', 'dns', 'readline', 'repl', 'stream',
  'timers', 'tty', 'url', 'util', 'v8', 'vm', 'worker_threads',
  'zlib', 'assert', 'buffer', 'events', 'querystring', 'string_decoder',
]);

const BANNED_IMPORTS = [
  { pattern: /^libp2p\b/, label: 'libp2p' },
  { pattern: /^@libp2p\//, label: '@libp2p/' },
  { pattern: /^@chainsafe\/libp2p/, label: '@chainsafe/libp2p' },
];

const PROCESS_ALLOWLIST = [/scripts\//, /check-portable-boundaries/];
const DYNAMIC_IMPORT_ALLOWLIST = [/nodeAgentLoopModuleImporter\.ts/];
// This generated module contains only a JSON string plus JSON.parse. Catalog
// model IDs are data and may legitimately contain text such as "global.foo".
const PORTABLE_DATA_ALLOWLIST = [/modelCatalog\/embeddedCatalog\.generated\.ts$/];

function scanDir(dir, allowedPatterns = []) {
  const results = [];
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const portablePath = full.replaceAll('\\', '/');
    if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
      results.push(...scanDir(full, allowedPatterns));
    } else if (entry.isFile() && /\.(ts|tsx|mjs)$/.test(entry.name)) {
      const skip = portablePath.includes('node_modules') || portablePath.includes('/dist/') || portablePath.includes('/__tests__/') ||
        allowedPatterns.some((p) => p.test(portablePath));
      if (!skip) results.push(scanFile(full));
    }
  }
  return results;
}

// Host adapters and their vendors cannot be dependencies of portable core,
// even via a peer, type-only reference or a lazily loaded subpath.
const vendor = /^(?:@memeloop\/(?:ai-sdk|acp|mcp)|@(?:ai-sdk|agentclientprotocol|modelcontextprotocol)\/[^/]+|ai|ollama-ai-provider[^/]*)(?:\/|$)/;

export function coreVendorEdges(manifest) {
  const edges = [];
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'bundleDependencies']) {
    const entries = manifest[field];
    for (const [name, range] of Object.entries(entries ?? {})) {
      const dependency = Array.isArray(entries) ? range : name;
      const alias = /^npm:(@?[^@]+)@?/.exec(range)?.[1];
      if (vendor.test(dependency) || vendor.test(alias)) edges.push(field + ': ' + dependency);
    }
  }
  return edges;
}

function isRequireCall(expr) {
  if (ts.isPropertyAccessExpression(expr)) {
    if (expr.name.text === 'require' || expr.name.text === '__require') return true;
    if (expr.name.text !== 'resolve') return false;
    expr = expr.expression;
  }
  return ts.isIdentifier(expr) && (expr.text === 'require' || expr.text === '__require');
}

function moduleReferences(text, file = 'source.ts') {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const refs = [];
  function visit(node) {
    let arg;
    let dynamic = false;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      arg = node.moduleSpecifier;
    } else if (ts.isExternalModuleReference(node)) {
      arg = node.expression;
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      arg = node.argument.literal;
    } else if (ts.isCallExpression(node)) {
      dynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      if (dynamic || isRequireCall(node.expression)) arg = node.arguments[0];
    }
    if (arg) {
      while (ts.isParenthesizedExpression(arg) || ts.isAsExpression(arg) || ts.isSatisfiesExpression(arg) || ts.isNonNullExpression(arg) || ts.isTypeAssertionExpression(arg)) {
        arg = arg.expression;
      }
      if (ts.isStringLiteralLike(arg)) refs.push({ spec: arg.text, line: arg.getText(source) });
      else if (dynamic) refs.push({ line: arg.getText(source) });
    }
    // Template text is data, but substitutions and nested arguments execute.
    ts.forEachChild(node, visit);
  }
  visit(source);
  return refs;
}

function isVendorImport(spec) {
  return vendor.test(spec) || /(?:^|\/)memeloop-(?:acp|ai-sdk|mcp)\//.test(spec);
}

export function coreVendorImport(text) {
  return moduleReferences(text).find(({ spec }) => spec && isVendorImport(spec))?.spec;
}

export function bundledVendor(source) {
  const normalized = source.replaceAll('\\', '/');
  return vendor.test(normalized.split('node_modules/').at(-1)) || /(?:^|\/)memeloop-(?:acp|ai-sdk|mcp)\//.test(normalized);
}

function scanFile(filePath) {
  const content = readFileSync(filePath, 'utf-8');
  const rel = relative(ROOT, filePath).replaceAll('\\', '/');
  return scanSource(content, rel, filePath.startsWith(SRC));
}

export function scanSource(content, rel = 'source.ts', core = true) {
  const violations = [];
  const allowDynamic = DYNAMIC_IMPORT_ALLOWLIST.some((p) => p.test(rel));
  for (const { spec, line } of moduleReferences(content, rel)) {
    if (spec === undefined) {
      if (!allowDynamic) violations.push({ file: rel, line, reason: 'Non-literal dynamic import() — defeats admission control: ' + line });
      continue;
    }
    if (core && isVendorImport(spec)) {
      violations.push({ file: rel, line, reason: 'Host adapter/vendor import: ' + spec });
    }
    const base = spec.startsWith('node:') ? spec.slice(5) : spec;
    if (isBuiltin(spec) || NODE_BUILTINS.has(base)) {
      violations.push({ file: rel, line, reason: 'Node builtin import: ' + spec });
    }
    for (const { pattern, label } of BANNED_IMPORTS) {
      if (pattern.test(spec)) {
        violations.push({ file: rel, line, reason: 'Banned platform import: ' + spec + ' (matches ' + label + ')' });
      }
    }
  }
  const lines = content.split('\n');
  const isProcessAllowed = PROCESS_ALLOWLIST.some((p) => p.test(rel));

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;

    // Detect raw process.env in portable core
    if (!isProcessAllowed && /\bprocess\.env\b/.test(trimmed)) {
      violations.push({ file: rel, line: trimmed, reason: 'Raw process.env access in portable core' });
    }

    // Detect raw global usage (not globalThis)
    // Match the legacy global object itself, but not an ordinary property such
    // as `budget.global.events`.
    if (!isProcessAllowed && /(^|[^\w$.])global\.\w/.test(trimmed) && !/\bglobalThis\b/.test(trimmed)) {
      violations.push({ file: rel, line: trimmed, reason: 'Raw global usage in portable core' });
    }

    if (/\bBuffer\b/.test(trimmed)) {
      violations.push({ file: rel, line: trimmed, reason: 'Node Buffer usage in portable core; use Uint8Array' });
    }
  }
  return violations;
}

function checkCorePackageDependencies() {
  const manifest = JSON.parse(readFileSync(CORE_PACKAGE_JSON, 'utf8'));
  const installed = {
    ...manifest.dependencies,
    ...manifest.optionalDependencies,
  };
  const forbidden = [
    /^@ai-sdk\//,
    /^@chainsafe\/libp2p/,
    /^@libp2p\//,
    /^@multiformats\/multiaddr$/,
    /^libp2p$/,
    /^etcd3$/,
    /^better-sqlite3$/,
    /^dockerode$/,
    /^@kubernetes\//,
    /^ollama-ai-provider/,
  ];
  const issues = Object.keys(installed)
    .filter((dependency) => forbidden.some((pattern) => pattern.test(dependency)))
    .map((dependency) => ({
      file: relative(ROOT, CORE_PACKAGE_JSON),
      line: dependency,
      reason: `Node transport/provider/backend dependency '${dependency}' must live in a host package or optional peer`,
    }));
  for (const edge of coreVendorEdges(manifest)) {
    issues.push({ file: relative(ROOT, CORE_PACKAGE_JSON), line: '', reason: 'Forbidden host adapter/vendor ' + edge });
  }
  return issues;
}

function checkReactUiScopeGuard() {
  const issues = [];
  if (!existsSync(SRC)) return issues;
  function collectFiles(dir) {
    const files = [];
    if (!existsSync(dir)) return files;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const portablePath = full.replaceAll('\\', '/');
      if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
        files.push(...collectFiles(full));
      } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
        if (!portablePath.includes('/dist/') && !portablePath.includes('/__tests__/')) {
          files.push(full);
        }
      }
    }
    return files;
  }
  const coreFiles = collectFiles(SRC);
  for (const file of coreFiles) {
    const content = readFileSync(file, 'utf-8');
    if (moduleReferences(content, file).some(({ spec }) => spec?.includes('memeloop-react-ui'))) {
      issues.push({ file: relative(ROOT, file), line: '', reason: 'Core imports memeloop-react-ui — violates scope guard' });
    }
  }
  return issues;
}

function main() {
  const packageViolations = checkCorePackageDependencies();
  const violations = [...scanDir(SRC, PORTABLE_DATA_ALLOWLIST).flat(), ...packageViolations];
  if (violations.length === 0) {
    console.log('No portable-boundary violations in memeloop core.');
  } else {
    console.log(violations.length + ' violation(s) in memeloop core:\n');
    for (const v of violations) console.log('  ' + v.file + '\n    ' + v.reason);
  }

  const cliViolations = scanDir(CLI_SRC).flat();
  if (cliViolations.length === 0) {
    console.log('No unexpected violations in memeloop-cli.');
  }

  const reactUiIssues = checkReactUiScopeGuard();
  if (reactUiIssues.length === 0) {
    console.log('memeloop-react-ui scope guard: no core->react-ui imports.');
  } else {
    console.log(reactUiIssues.length + ' react-ui scope violation(s):\n');
    for (const v of reactUiIssues) console.log('  ' + v.file + '\n    ' + v.reason);
  }

  const total = violations.length + reactUiIssues.length;
  if (total > 0 && process.argv.includes('--ci')) {
    console.log('\nCI check failed: ' + total + ' violation(s).');
    process.exit(1);
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
