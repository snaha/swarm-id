// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte'
import tailwindcss from '@tailwindcss/vite'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Plugin } from 'vite'
import { defineConfig } from 'vitest/config'

const DEV_PORT = 5530

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url))

/** Build without the local payment rail: `src/dev-rail.ts` says why this is a swap. */
function stubDevRail(): Plugin {
  const seam = path('./src/dev-rail')
  return {
    name: 'swarm-id:stub-dev-rail',
    enforce: 'pre',
    apply: 'build',
    resolveId(source, importer) {
      return importer && source.startsWith('.') && resolve(dirname(importer), source) === seam
        ? path('./src/dev-rail.production.ts')
        : undefined
    },
  }
}

export default defineConfig({
  base: process.env.BASE_PATH ? `${process.env.BASE_PATH}/` : '/',
  envPrefix: 'PUBLIC_',
  // Named, or the files from `ui/` pick up its config, which only its own install resolves.
  tsconfig: './tsconfig.json',
  plugins: [
    tailwindcss(),
    svelte({ configFile: false, preprocess: vitePreprocess() }),
    stubDevRail(),
  ],
  resolve: {
    // What both apps need has one definition, in the identity UI and the packages
    // beside it. Their own imports resolve here, so this app installs without them.
    alias: [
      { find: '$ui', replacement: path('../ui/src/lib') },
      { find: '$lib', replacement: path('../ui/src/lib') },
      { find: '@snaha/swarm-id', replacement: path('./src/swarm-id.ts') },
      { find: '@swarm-id/multichain/dev', replacement: path('../multichain/src/dev.ts') },
      { find: '@swarm-id/multichain', replacement: path('../multichain/src/index.ts') },
    ],
    dedupe: [
      '@internationalized/date',
      '@lucide/svelte',
      'bits-ui',
      'cafe-utility',
      'clsx',
      'svelte',
      'tailwind-merge',
      'tailwind-variants',
      'viem',
      'zod',
    ],
  },
  server: { port: DEV_PORT, strictPort: true, fs: { allow: ['..'] } },
  preview: { port: DEV_PORT, strictPort: true },
  test: {
    include: ['src/**/*.test.ts'],
    // Talks to a hosted service: `vitest.live.config.ts`.
    exclude: ['src/**/*.live.test.ts'],
  },
})
