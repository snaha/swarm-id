// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import type { KnipConfig } from 'knip'

const config: KnipConfig = {
  entry: [
    'src/app.html',
    'src/env.ts',
    'src/routes/**/*',
    'src/**/*.{test,spec}.ts',
    // The wallet app (`wallet/`), outside the workspace, imports it too.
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
