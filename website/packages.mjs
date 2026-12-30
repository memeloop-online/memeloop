import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const site = import.meta.dirname;
export const repo = 'https://github.com/memeloop-online/memeloop';

// Explicit public packages only. Keep the two original TypeDoc routes stable.
export const packages = [
  ['memeloop', 'api', '核心 SDK', 'Core SDK'],
  ['memeloop-cli', 'cli-api', '命令行与运行时', 'CLI and runtime'],
  ['memeloop-tiddlywiki', 'wiki-api', 'Wiki 集成', 'Wiki integration'],
  ['memeloop-protocol', 'protocol-api', '远程协议', 'Remote protocol'],
  ['memeloop-libp2p', 'libp2p-api', '设备网络', 'Device network'],
  ['memeloop-react-ui', 'react-ui-api', '界面组件', 'UI components'],
  ['memeloop-ai-sdk', 'ai-sdk-api', 'AI SDK 适配器', 'AI SDK adapters'],
  ['memeloop-mcp', 'mcp-api', 'MCP 集成', 'MCP integration'],
  ['memeloop-acp', 'acp-api', 'ACP 集成', 'ACP integration'],
].map(([directory, output, zh, en]) => {
  const root = resolve(site, '../packages', directory);
  const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
  if (manifest.private) throw new Error('Refusing to publish private package: ' + directory);
  return { ...manifest, directory, output, zh, en, root };
});

// Collect conditional entries too (e.g. browser, react-native and node).
function declarations(value) {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) =>
    key === 'types' && typeof child === 'string' ? [child] : declarations(child));
}

export function sources(pkg) {
  const entries = new Set();
  for (const [key, value] of Object.entries(pkg.exports ?? { '.': { types: pkg.types } })) {
    if (key === './package.json') continue;
    const files = declarations(value);
    if (!files.length) throw new Error('Missing declaration mapping: ' + pkg.name + ' ' + key);
    for (const file of files) {
      const stem = file.match(/^(?:\.\/)?dist\/([\w/-]+)\.d\.ts$/)?.[1];
      if (!stem || /(?:^|\/)(?:__tests__|tests?|internal|generated)(?:\/|$)/i.test(stem)) {
        throw new Error('Unexpected declaration: ' + file);
      }
      // These two SDK bundles use wrapper files, not the underlying directories.
      const base = pkg.name === 'memeloop' && ['./tools', './device-network'].includes(key)
        ? key.slice(2) + '-entry' : stem;
      const source = ['.ts', '.tsx', '/index.ts', '/index.tsx']
        .map(ext => resolve(pkg.root, 'src', base + ext)).find(path => existsSync(path));
      if (!source) throw new Error('Missing public source: ' + pkg.name + ' ' + file);
      entries.add(source.replaceAll('\\', '/'));
    }
  }
  return [...entries];
}
