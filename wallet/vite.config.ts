// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const DEV_PORT = 5530

export default defineConfig({
  base: process.env.BASE_PATH ? `${process.env.BASE_PATH}/` : '/',
  envPrefix: 'PUBLIC_',
  // Named, or the files from `ui/` pick up its config, which only its own install resolves.
  tsconfig: './tsconfig.json',
  resolve: {
    // The protocol and the signature format have one definition, in the identity
    // UI. Their own imports resolve here, so this app installs without it.
    alias: { $ui: fileURLToPath(new URL('../ui/src/lib', import.meta.url)) },
    dedupe: ['viem', 'zod'],
  },
  server: { port: DEV_PORT, strictPort: true, fs: { allow: ['..'] } },
  preview: { port: DEV_PORT, strictPort: true },
  test: { include: ['src/**/*.test.ts'] },
})
