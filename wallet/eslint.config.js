// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import svelte from 'eslint-plugin-svelte'
import typescriptEslint from 'typescript-eslint'

import swarmIdRules from '../eslint-rules/src/index.ts'

export default typescriptEslint.config(
  { ignores: ['dist', 'node_modules'] },
  ...typescriptEslint.configs.recommended,
  ...svelte.configs.recommended,
  {
    files: ['**/*.svelte', '**/*.svelte.ts'],
    languageOptions: { parserOptions: { parser: typescriptEslint.parser } },
  },
  {
    files: ['**/*.svelte'],
    plugins: { license: swarmIdRules },
    rules: { 'license/svelte-header': 'error' },
  },
  {
    files: ['**/*.{ts,js}'],
    plugins: { license: swarmIdRules },
    rules: { 'license/header': 'error' },
  },
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ImportExpression',
          message: 'Use a static import at the top of the file (AGENTS.md).',
        },
      ],
    },
  },
)
