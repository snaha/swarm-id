// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from 'vitest/config'

import viteConfig from './vite.config'

/**
 * The suites that talk to a real hosted service — today, Relay's quote API.
 *
 * Separate from `pnpm test` because it needs the internet, and `check:all` must
 * stay runnable offline. The suites skip themselves when the service cannot be
 * reached, so a green run offline means "not checked", not "checked and fine".
 *
 * The app's own config with a different `test` block, so `$ui` and the rest
 * resolve as they do in the app.
 */
export default defineConfig({
  ...viteConfig,
  test: {
    include: ['src/**/*.live.test.ts'],
    testTimeout: 60_000,
    // The Relay suite quotes every picker pair sequentially in `beforeAll`,
    // which is a dozen round-trips to a hosted API before the first assertion.
    // That sweep bounds itself — first pass plus retries — well inside this, so
    // a Relay short on inventory reports the routes it refused by name instead
    // of timing this out with nothing named. See `SWEEP_BUDGET_MS` there.
    hookTimeout: 300_000,
  },
})
