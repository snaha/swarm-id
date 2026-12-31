// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import type { KnipConfig } from 'knip'

const SVELTE_KIT_PATHS = {
  '$app/*': ['node_modules/@sveltejs/kit/src/runtime/app/*'],
  '$lib/*': ['src/lib/*'],
}

/**
 * For two checks, each over its own packages (`package.json`):
 * - `pnpm knip`: `ui/` and `demo/` have no unused file, export or dependency.
 * - `pnpm check:dependencies`: what the shipped code of the packages others
 *   load imports is in their `dependencies`, and nothing else is.
 */
const config: KnipConfig = {
  workspaces: {
    '.': { entry: [], project: [] },
    lib: {
      entry: ['src/index.ts!', 'src/internal.ts!', 'src/proxy/stamp-worker.ts!'],
      project: ['src/**/*.ts!'],
      // Private, and inlined into the bundle: as a dependency it would make
      // the published package impossible to install.
      ignoreDependencies: ['@swarm-id/signaling'],
    },
    multichain: {
      entry: ['src/index.ts!', 'src/dev.ts!', 'src/local-solver.ts!'],
      project: ['src/**/*.ts!'],
    },
    signaling: {
      entry: ['src/server.ts!', 'src/protocol.ts!', 'src/main.ts!'],
      project: ['src/**/*.ts!'],
    },
    'eslint-rules': {
      entry: ['src/library.ts!', 'src/svelte.ts!'],
      project: ['src/**/*.ts!'],
    },
    ui: {
      entry: ['src/app.html', 'src/env.ts', 'src/routes/**/*', 'src/**/*.{test,spec}.ts'],
      paths: SVELTE_KIT_PATHS,
    },
    demo: {
      entry: ['src/app.html', 'src/env.ts', 'src/routes/**/*'],
      paths: SVELTE_KIT_PATHS,
      ignore: ['src/lib/components/ui/**'],
    },
  },
  ignoreWorkspaces: ['docs-site'],
  ignoreExportsUsedInFile: true,
}

export default config
