// @ts-check

// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { defineConfig } from 'astro/config'
import starlight from '@astrojs/starlight'

export default defineConfig({
  site: 'https://swarm.snaha.net/docs',
  // Deployments pass their own base on the command line — `--base /docs/` for
  // a release, `--base /docs/pr-N/` for a preview (deploy-main-pages.yml,
  // deploy-preview.yml). This default is the one `pnpm dev:docs` runs on.
  //
  // Links between pages must stay relative (`../architecture/`), never
  // root-absolute: Astro does not rewrite a `/architecture` href for the base,
  // so one would 404 everywhere but local dev.
  base: '/',
  // The old page's address; relative, so it survives the deployment base —
  // and up one, since the redirect page is served at `…/scratch-drives/`.
  redirects: { '/scratch-drives/': '../drives-and-permissions/' },
  integrations: [
    starlight({
      title: 'Swarm ID',
      description: 'Cross-browser identity management for Swarm apps',
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/snaha/swarm-id',
        },
      ],
      sidebar: [
        {
          label: 'Getting Started',
          items: [
            { label: 'Introduction', slug: '' },
            { label: 'Quick Start', slug: 'getting-started' },
            { label: 'Architecture', slug: 'architecture' },
            { label: 'Key Derivation', slug: 'key-derivation' },
            { label: 'Security Trade-offs', slug: 'security-trade-offs' },
            { label: 'Storage Layout', slug: 'storage-layout' },
            { label: 'Subsidised Gateway', slug: 'subsidised-gateway' },
            { label: 'Drives & Permissions', slug: 'drives-and-permissions' },
            { label: 'The Public Gateway', slug: 'public-gateway' },
            { label: 'Self-Hosting the Identity Site', slug: 'self-hosting' },
            { label: 'Using Your Own Bee Node', slug: 'own-bee-node' },
            { label: 'Local Development', slug: 'local-development' },
            { label: 'Troubleshooting', slug: 'troubleshooting' },
          ],
        },
        {
          label: 'Multi-Device',
          items: [
            { label: 'Account Bus', slug: 'account-bus' },
            {
              label: 'Postage Batch Sharing',
              slug: 'multi-device-postage-batches',
            },
          ],
        },
        {
          label: 'API Reference',
          items: [{ autogenerate: { directory: 'api' } }],
        },
      ],
      customCss: ['./src/styles/screenshots.css'],
    }),
  ],
})
