// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * The dev-only rail behind ONE import, so a build can drop it whole:
 * `vite.config.ts` swaps this module for `dev-rail.production.ts` in
 * `vite build`. An `import.meta.env.DEV` branch alone would not, since the
 * imports are static; CI greps the built assets for what must not be there.
 *
 * Keep the two files' exports identical.
 */
import type { Chain } from 'viem'

import { localSourceChain } from './dev/local-payment-rail'
import type { PaymentEndpoints } from './payment/payment-rail'

export { resolveLocalRail } from './dev/local-payment-rail'

/** The local source chain, for the wallet picker and a WalletConnect session. */
export function devWalletChains({ devSourceRpcUrl }: PaymentEndpoints): Chain[] {
  return devSourceRpcUrl ? [localSourceChain(devSourceRpcUrl)] : []
}
