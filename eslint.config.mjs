import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import i18next from 'eslint-plugin-i18next';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/coverage/**',
      '**/node_modules/**',
      'docs/spec/**',
      'packages/contracts/generated/**',
      'apps/*/.expo/**',
      'apps/*/.next/**',
      'apps/*/next-env.d.ts',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      globals: { ...globals.node },
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      'no-console': 'error',
    },
  },
  {
    // Tests read untyped HTTP response bodies; the unsafe-any rules add noise there, not safety.
    files: ['**/*.spec.ts', 'tests/**/*.ts', 'services/api/test/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
    },
  },
  {
    files: [
      'apps/customer-mobile/**/*.{ts,tsx}',
      'apps/agent-mobile/**/*.{ts,tsx}',
      'packages/ui/**/*.{ts,tsx}',
      'packages/security/**/*.{ts,tsx}',
    ],
    languageOptions: { globals: { ...globals.browser, ...globals.jest } },
  },
  {
    files: ['apps/business-web/**/*.{ts,tsx}', 'apps/operations-web/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    // UI text goes through i18n keys (CLAUDE.md): no literal text in screens and components.
    files: [
      'apps/customer-mobile/app/**/*.tsx',
      'apps/customer-mobile/src/ui/**/*.tsx',
      'apps/agent-mobile/app/**/*.tsx',
      'apps/agent-mobile/src/ui/**/*.tsx',
      'packages/ui/src/**/*.tsx',
      'apps/business-web/app/**/*.tsx',
      'apps/business-web/src/ui/**/*.tsx',
      'apps/operations-web/app/**/*.tsx',
      'apps/operations-web/src/ui/**/*.tsx',
    ],
    plugins: { i18next },
    rules: { 'i18next/no-literal-string': ['error', { mode: 'jsx-text-only' }] },
  },
  {
    files: [
      'apps/customer-mobile/src/test/**/*.{ts,tsx}',
      'apps/customer-mobile/**/*.test.{ts,tsx}',
      'apps/customer-mobile/jest.setup.tsx',
      'apps/agent-mobile/src/test/**/*.{ts,tsx}',
      'apps/agent-mobile/**/*.test.{ts,tsx}',
      'apps/agent-mobile/jest.setup.tsx',
      'apps/business-web/src/test/**/*.{ts,tsx}',
      'apps/operations-web/src/test/**/*.{ts,tsx}',
    ],
    rules: {
      '@typescript-eslint/unbound-method': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/require-await': 'off',
    },
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    ...tseslint.configs.disableTypeChecked,
  },
  prettier,
);
