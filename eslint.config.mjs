import tidgiConfig from 'eslint-config-tidgi';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export default [
  {
    ignores: ['**/dist/**', '**/scripts/*.mjs', '**/src/loops/**/*.mjs', '**/src/modelCatalog/embeddedCatalog.generated.ts', '**/features/**'],
  },
  ...tidgiConfig,
  {
    // SDK v1's wildcard types target adds ".d.ts" even to explicit ".js" imports.
    // Resolve the Node adapter against the same ESM targets that Node actually loads.
    files: ['packages/memeloop-mcp/src/node.ts'],
    settings: {
      'import/resolver': { typescript: { conditionNames: ['import', 'node', 'default'] } },
    },
  },
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ['*.js', '*.mjs', '*.*.js', '*.*.ts', '*.*.mjs', 'packages/*/*.config.ts', 'packages/*/.storybook/*.ts', 'packages/*/.storybook/*.tsx'],
          defaultProject: 'tsconfig.base.json',
        },
        tsconfigRootDir: __dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-unnecessary-condition': 'off',
      '@typescript-eslint/require-await': 'off',
      '@typescript-eslint/no-dynamic-delete': 'off',
      '@typescript-eslint/no-explicit-any': 'warn',
    },
  },
  {
    files: ['**/*.test.ts', '**/*.test.tsx', '**/*.spec.ts', '**/*.spec.tsx', '*.env.d.ts'],
    rules: {
      '@typescript-eslint/unbound-method': 'off',
      'unicorn/prevent-abbreviations': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
];
