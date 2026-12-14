// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { dev } from '$app/env'
import { PUBLIC_WALLET_APP_URL } from '$app/env/public'

/** The local wallet app `pnpm dev` starts. */
const DEV_WALLET_APP_URL = 'http://localhost:5530/'

/**
 * Where the wallet app (`wallet/`) is served, or `undefined` where there is
 * none. Baked at build time: every deployment sets `PUBLIC_WALLET_APP_URL`, and
 * dev falls back to the local one. Its origin must differ from this page's, or
 * the wallet code shares the vault's storage again.
 */
export function walletAppUrl(): string | undefined {
  return PUBLIC_WALLET_APP_URL || (dev ? DEV_WALLET_APP_URL : undefined)
}
