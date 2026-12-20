// @ts-check
import eslint from '@eslint/js';
import importPlugin from 'eslint-plugin-import';
import perfectionist from 'eslint-plugin-perfectionist';
import eslintPluginPrettierRecommended from 'eslint-plugin-prettier/recommended';
import pluginPromise from 'eslint-plugin-promise';
import sonarjs from 'eslint-plugin-sonarjs';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['eslint.config.mjs'],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  sonarjs.configs.recommended,
  importPlugin.flatConfigs.recommended,
  importPlugin.flatConfigs.typescript,
  pluginPromise.configs['flat/recommended'],
  eslintPluginPrettierRecommended,
  {
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.jest,
      },
      sourceType: 'commonjs',
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: { perfectionist },
    settings: {
      'import/resolver': {
        typescript: { project: './tsconfig.json' },
      },
      perfectionist: { type: 'natural' },
    },
  },
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-floating-promises': 'warn',
      '@typescript-eslint/no-unsafe-argument': 'warn',
      'prettier/prettier': 'error',
      // TODOs are tracked on purpose; don't fail the build on them.
      'sonarjs/todo-tag': 'off',

      // eslint-plugin-import: module correctness. Rules that tsc already
      // checks are off (typescript-eslint's advice: they're slow and redundant).
      'import/default': 'off',
      'import/named': 'off',
      'import/namespace': 'off',
      'import/no-named-as-default-member': 'off',
      'import/no-unresolved': 'off',
      'import/first': 'error',
      'import/newline-after-import': 'error',
      'import/no-cycle': 'error',
      'import/no-self-import': 'error',
      'import/no-useless-path-segments': 'error',
      'import/no-extraneous-dependencies': [
        'error',
        { devDependencies: ['**/*.spec.ts', 'test/**', 'local/**'] },
      ],

      // eslint-plugin-perfectionist: ordering of imports/exports only. Import
      // order is perfectionist's job, so import/order stays off.
      'import/order': 'off',
      'perfectionist/sort-imports': 'error',
      'perfectionist/sort-named-imports': 'error',
      'perfectionist/sort-exports': 'error',
      'perfectionist/sort-named-exports': 'error',

      // eslint-plugin-promise. The code handles rejections with the two-arg
      // `.then(onFulfilled, onRejected)` (e.g. the SDK's reconnect), so that
      // counts as handled, and a final `.then` callback needn't return.
      'promise/catch-or-return': ['error', { allowThen: true }],
      'promise/always-return': ['error', { ignoreLastCallback: true }],
    },
  },
);
