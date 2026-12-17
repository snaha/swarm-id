// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * What `dev-funding.ts` becomes in a production build — see that file for why.
 *
 * Nothing here imports anything at runtime: being importless is the whole
 * point, since it is what lets Rollup leave the dev tree out of the shipped
 * bundle.
 */

/** Mirrors `dev-funding.ts` — see there for why it is declared twice. */
export interface DevSourceChain {
  chainId: number
  defaultRpcUrl: string
  rpcUrl(): string
  saveRpcUrl(url: string): void
}

/**
 * No source chain in a shipped build, so no field for it and — the reason this
 * is a value and not a `import.meta.env.DEV` branch at the call site — no probe
 * of the developer-machine endpoint it would have lived at.
 */
export const devSourceChain: DevSourceChain | undefined = undefined
