// @ts-check
import eslint from '@eslint/js';
import prettier from 'eslint-config-prettier/flat';
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  globalIgnores([
    '**/node_modules/',
    '**/dist/',
    '**/build/',
    '**/coverage/',
    '**/.next/',
    '**/.turbo/',
    // Prisma client, generated from the schema.
    '**/src/generated/',
  ]),

  eslint.configs.recommended,

  // Type-aware rules catch the bug classes that matter here: floating promises
  // (a lost await around a claim or finalize), unsafe `any` flowing out of
  // untrusted input, and unnecessary conditions that hide logic errors.
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // NestJS modules are empty classes whose meaning lives in the decorator.
      '@typescript-eslint/no-extraneous-class': ['error', { allowWithDecorator: true }],
    },
  },

  // Plain JS config files have no tsconfig, so type-aware rules cannot run on them.
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [tseslint.configs.disableTypeChecked],
  },

  // Last: turn off stylistic rules that Prettier owns.
  prettier,
);
