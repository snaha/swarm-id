// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import type { KnipConfig } from 'knip'

const config: KnipConfig = {
  entry: [
    'src/app.html',
    'src/env.ts',
    'src/routes/**/*',
    'src/**/*.{test,spec}.ts',
    // What the wallet app (`wallet/`), outside the workspace, imports as `$ui`.
    'src/lib/attempt.ts',
    'src/lib/components/swarm-mark.ts',
    'src/lib/components/ui/{button,dialog,select}/index.ts',
    'src/lib/crypto/signature.ts',
    'src/lib/payment/{chain-client,display-amount,funding-quote}.ts',
    'src/lib/wallet-app/protocol.ts',
  ],
  paths: {
    '$app/*': ['node_modules/@sveltejs/kit/src/runtime/app/*'],
    '$lib/*': ['src/lib/*'],
  },
  // Knip cannot resolve the workspace package through its exports map, so it
  // would misreport the dependency as unused.
  ignoreDependencies: [
    '@snaha/swarm-id',
    '@swarm-id/eslint-rules',
    '@swarm-id/multichain',
    '@swarm-id/signaling',
  ],
  ignoreExportsUsedInFile: true,
}

export default config
