import { copyFile, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { lowerInterpreterLabels } from './lower-interpreter-labels.mjs';

// Hermes and browsers run the same pure JS engine. Its published Emscripten loader
// also targets Node, whose optional `module` import Metro otherwise tries to resolve.
const variant = import.meta.resolve('@jitl/quickjs-asmjs-mjs-release-sync');
await build({
  entryPoints: [fileURLToPath(variant)],
  outfile: 'dist/tool-script-interpreter.mjs',
  bundle: true,
  minify: true,
  format: 'esm',
  platform: 'browser',
  define: { process: 'undefined' },
  alias: { module: 'data:text/javascript,export{}' },
  plugins: [{
    name: 'hermes-interpreter-labels',
    setup(builder) {
      builder.onLoad({ filter: /\.mjs$/ }, async ({ path }) => {
        if (path !== fileURLToPath(variant)) return undefined;
        const lowered = lowerInterpreterLabels(await readFile(path, 'utf8'));
        console.log(`Interpreter: lowered ${lowered.loweredChains} label chain(s), maximum depth ${lowered.maximumLoweredDepth}`);
        return { contents: lowered.code, loader: 'js' };
      });
    },
  }],
});
await copyFile(new URL('../LICENSE', variant), 'dist/tool-script-interpreter.LICENSE');
