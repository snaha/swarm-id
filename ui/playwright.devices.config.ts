// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { defineConfig, devices } from '@playwright/test'

import { PARTITIONED_ENV } from './tests/webkit-partitioned'

/**
 * The device scenarios: three browser contexts of one account sharing two
 * write partitions (`tests/three-devices.test.ts`), and two of them writing
 * two drives (`tests/two-drives.test.ts`, #882), driven through the demo the
 * way a person drives it; and the synced deletions
 * (`tests/delete-account.test.ts`), which need the same warm cluster. Minutes per run by construction — the
 * suite waits out the protocol's own timings (8 s for a partition nobody
 * answers for, the server's 2 s ticks) — so it is not part of `pnpm test:e2e`. It runs on its own
 * workflow (`.github/workflows/three-devices.yml`): on a PR that touches the
 * lease seams, nightly on main, before every npm publish, and on demand.
 * The streaming transfers use the same rig on one device and run through
 * `playwright.streaming.config.ts`, which takes this config with its own
 * `testMatch`.
 * Locally:
 *
 *   pnpm dev:local                      # cluster + chain + solver + apps
 *   pnpm test:devices                   # chromium
 *   DEVICE_BROWSERS=chromium,firefox,webkit pnpm test:devices
 *   DEVICE_BROWSERS=webkit-partitioned pnpm test:devices   # as Safari partitions
 *
 * CI runs `chromium` on every occasion, `webkit-partitioned` and `firefox`
 * nightly and on the release PR.
 * `tests/webkit-partitioned.test.ts` checks that the project is partitioned at
 * all, and runs in no other one.
 *
 * One worker: every test in a file shares the same devices.
 */
const BROWSERS = (process.env.DEVICE_BROWSERS ?? 'chromium').split(',')

/** Has a subject only where the two stores are apart. */
const PARTITION_CHECK = '**/webkit-partitioned.test.ts'

/** The whole cycle, with the protocol's waits inside it. */
const TEST_TIMEOUT_MS = 6 * 60 * 1000

/** Playwright's WebKit on Linux at times crashes its network process in a run this long. */
const WEBKIT_CI_RETRIES = 1

export default defineConfig({
  testDir: './tests',
  testMatch: [
    '**/three-devices.test.ts',
    '**/two-drives.test.ts',
    '**/delete-account.test.ts',
    '**/drive-dilute-upload.test.ts',
    '**/drive-usage.test.ts',
    PARTITION_CHECK,
  ],
  fullyParallel: false,
  workers: 1,
  globalSetup: './tests/global-setup-devices.ts',
  // The list is what the job log shows, verdicts and skip reasons alike; the
  // HTML report is what gets uploaded when something fails.
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  timeout: TEST_TIMEOUT_MS,
  expect: { timeout: 15_000 },
  use: {
    baseURL: 'http://localhost:5500',
    trace: 'retain-on-failure',
    actionTimeout: 10_000,
    navigationTimeout: 15_000,
  },
  projects: BROWSERS.map((name) => ({
    name,
    testIgnore: name === 'webkit-partitioned' ? [] : [PARTITION_CHECK],
    retries: process.env.CI && name.startsWith('webkit') ? WEBKIT_CI_RETRIES : 0,
    use: {
      // Recording slows a long WebKit run on macOS to a second per action.
      ...(name.startsWith('webkit') && !process.env.CI ? { trace: 'off' as const } : {}),
      ...devices[
        name === 'firefox'
          ? 'Desktop Firefox'
          : name.startsWith('webkit')
            ? 'Desktop Safari'
            : 'Desktop Chrome'
      ],
      ...(name === 'chromium'
        ? { launchOptions: { args: ['--disable-popup-blocking', '--no-sandbox', '--disable-gpu'] } }
        : {}),
      // WebKit with each iframe's storage apart from its origin's own pages,
      // as in Safari (`tests/webkit-partitioned.ts`).
      ...(name === 'webkit-partitioned'
        ? { launchOptions: { env: { ...process.env, [PARTITIONED_ENV]: '1' } } }
        : {}),
    },
  })),
  webServer: [
    {
      command: 'pnpm dev',
      port: 5500,
      reuseExistingServer: true,
      timeout: 30000,
    },
    {
      command: 'pnpm -C .. dev:demo',
      port: 3500,
      reuseExistingServer: true,
      timeout: 30000,
    },
    {
      command: 'pnpm -C .. dev:signaling',
      url: 'http://localhost:5520/healthz',
      reuseExistingServer: true,
      timeout: 30000,
    },
  ],
})
