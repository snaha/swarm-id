// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { defineConfig, devices } from '@playwright/test'

/**
 * Wallets on the production builds, as deployed: the identity UI's built bundle
 * on one origin and the wallet app's Docker image, headers included, on
 * another, in three browsers. What the dev servers cannot show: a build has
 * the dev rail stubbed out and pays through Relay. Relay and the wallet are
 * stand-ins, so it costs nothing (`tests/production-payment.test.ts`).
 *
 * Needs Docker, the built lib and the local chain:
 *
 *   pnpm --filter @snaha/swarm-id build && pnpm dev:chain:detach
 *   pnpm --filter @swarm-id/ui exec playwright install chromium firefox webkit
 *   pnpm --filter @swarm-id/ui test:production
 */
const IDENTITY_PORT = 5600
const WALLET_PORT = 5630
const IDENTITY_ORIGIN = `http://localhost:${IDENTITY_PORT}`
const WALLET_APP_ORIGIN = `http://localhost:${WALLET_PORT}`
const WALLET_IMAGE = 'swarm-id-wallet-e2e'

const BUILD_TIMEOUT_MS = 5 * 60 * 1000
const STOP_TIMEOUT_MS = 10_000
const GLOBAL_TIMEOUT_MS = 20 * 60 * 1000

// The workers load this file too, and the specs read these.
Object.assign(process.env, { IDENTITY_ORIGIN, WALLET_APP_ORIGIN, PRODUCTION_BUILDS: 'true' })

export default defineConfig({
  testDir: './tests',
  testMatch: ['**/production-payment.test.ts', '**/wallet-access.test.ts'],
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  // Two purchases in one block can leave the second short of gas: its limit was
  // estimated before the first one landed.
  workers: 1,
  globalTimeout: process.env.CI ? GLOBAL_TIMEOUT_MS : undefined,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: IDENTITY_ORIGIN,
    trace: 'on-first-retry',
    actionTimeout: 10_000,
  },
  projects: [
    { name: 'chromium', use: devices['Desktop Chrome'] },
    { name: 'firefox', use: devices['Desktop Firefox'] },
    { name: 'webkit', use: devices['Desktop Safari'] },
  ],
  webServer: [
    {
      command: `pnpm build && pnpm exec vite preview --port ${IDENTITY_PORT} --strictPort`,
      url: IDENTITY_ORIGIN,
      // No signaling server: a purchase needs none, and the tests answer for its
      // quote endpoint.
      env: {
        PUBLIC_WALLET_APP_URL: `${WALLET_APP_ORIGIN}/`,
        PUBLIC_BUS_SIGNALING_URL: 'ws://localhost:5620',
      },
      reuseExistingServer: false,
      timeout: BUILD_TIMEOUT_MS,
    },
    {
      command:
        `docker build -f wallet/Dockerfile --build-arg PUBLIC_IDENTITY_ORIGINS=${IDENTITY_ORIGIN} -t ${WALLET_IMAGE} . && ` +
        `exec docker run --rm --init -p ${WALLET_PORT}:8080 ${WALLET_IMAGE}`,
      cwd: '..',
      url: WALLET_APP_ORIGIN,
      reuseExistingServer: false,
      timeout: BUILD_TIMEOUT_MS,
      // Killed outright, `docker run` leaves its container behind.
      gracefulShutdown: { signal: 'SIGTERM', timeout: STOP_TIMEOUT_MS },
    },
  ],
})
