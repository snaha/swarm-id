// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import typescriptEslint from 'typescript-eslint'
import license from './index.ts'

/** The lint config of the plain TypeScript packages. */
export default typescriptEslint.config({
  files: ['**/*.ts'],
  ignores: ['build/**', 'dist/**', 'node_modules/**'],
  languageOptions: {
    parser: typescriptEslint.parser,
    parserOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
    },
  },
  plugins: {
    '@typescript-eslint': typescriptEslint.plugin,
    license,
  },
  rules: {
    semi: ['error', 'never'],
    'no-extra-semi': 'off', // Allow semicolons before expressions that could cause ASI issues
    'no-duplicate-imports': ['error', { allowSeparateTypeImports: true }],
    'no-restricted-syntax': [
      'error',
      {
        selector: 'ImportExpression',
        message:
          'Use a static import at the top of the file (CLAUDE.md). Exception: inside a vi.mock factory, which is hoisted above static imports — disable the rule inline there.',
      },
    ],
    '@typescript-eslint/no-explicit-any': 'warn',
    '@typescript-eslint/no-unused-vars': [
      'warn',
      {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
      },
    ],
    'license/header': 'error',
  },
})
