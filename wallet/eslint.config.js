// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import typescriptEslint from 'typescript-eslint'

import swarmIdRules from '../eslint-rules/src/index.ts'

export default typescriptEslint.config(
  { ignores: ['dist', 'node_modules'] },
  ...typescriptEslint.configs.recommended,
  {
    plugins: { license: swarmIdRules },
    rules: {
      'license/header': 'error',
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
