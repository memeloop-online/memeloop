import { fileURLToPath } from 'node:url';
import { defineConfig } from 'tsup';

const mobileModuleImporter = fileURLToPath(
  new URL('./src/loopAPI/mobileAgentLoopModuleImporter.ts', import.meta.url),
);

/**
 * Build React Native entries separately so their reachable graph substitutes
 * the Node variable-import adapter with a fail-closed portable adapter. A
 * shared multi-entry build could otherwise place the Node implementation in a
 * chunk that Metro must parse even though a Mobile runtime never calls it.
 */
export default defineConfig({
  entry: {
    mobile: 'src/mobile.ts',
  },
  format: ['cjs', 'esm'],
  clean: false,
  dts: false,
  sourcemap: true,
  // Keep exported and diagnostic names intact while avoiding shipping source
  // formatting and generated section comments to resource-constrained hosts.
  minifyWhitespace: true,
  esbuildPlugins: [{
    name: 'memeloop-mobile-script-module-importer',
    setup(build) {
      build.onResolve(
        { filter: /nodeAgentLoopModuleImporter\.js$/ },
        (arguments_) =>
          arguments_.path === './nodeAgentLoopModuleImporter.js'
            ? { path: mobileModuleImporter }
            : undefined,
      );
    },
  }],
  outExtension({ format }) {
    if (format === 'cjs') return { js: '.cjs' };
    return {};
  },
});
