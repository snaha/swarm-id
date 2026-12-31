// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import type { KnipConfig } from 'knip'

/**
 * For `pnpm check:dependencies`: what a package's shipped code imports is in
 * its `dependencies`, and nothing else is. `ui/` and `demo/` have a config of
 * their own for the rest of what knip finds.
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
  },
  // Built into static files: nothing resolves their dependencies at run time.
  ignoreWorkspaces: ['ui', 'demo', 'docs-site'],
}

export default config
