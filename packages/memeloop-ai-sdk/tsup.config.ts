import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts', 'src/provider.ts'],
  format: ['esm', 'cjs'],
  clean: true,
  sourcemap: true,
  external: ['memeloop/llm-providers'],
});
