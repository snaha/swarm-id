// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * What `dev-rail.ts` becomes in a build: a shipped app has no local chain, and
 * ignores one it is told about. Nothing here may import anything at runtime.
 */
import type { Chain } from 'viem'

import type { PaymentEndpoints, PaymentRail } from './payment/payment-rail'

export function resolveLocalRail(_endpoints: PaymentEndpoints): Promise<PaymentRail | undefined> {
  return Promise.resolve(undefined)
}

export function devWalletChains(_endpoints: PaymentEndpoints): Chain[] {
  return []
}
