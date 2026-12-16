// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * The chain behind the configured Gnosis RPC: `chain-client.ts`, defaulting to
 * the endpoint in the network settings.
 */
import { EthAddress } from '@ethersphere/bee-js'
import type { MultichainClient } from '@swarm-id/multichain'

import * as chainClient from '$lib/payment/chain-client'
import { networkSettingsStore } from '$lib/stores/network-settings.svelte'

export { evictChainCaches, probeChainId } from '$lib/payment/chain-client'

export function chainIdentity(
  rpcUrl: string = networkSettingsStore.gnosisRpcUrl,
): Promise<chainClient.ChainIdentity> {
  return chainClient.chainIdentity(rpcUrl)
}

export function postageChain(
  rpcUrl: string = networkSettingsStore.gnosisRpcUrl,
): Promise<MultichainClient> {
  return chainClient.postageChain(rpcUrl)
}

export interface OwnerFunds {
  xdai: bigint
  bzz: bigint
}

/**
 * Current balances at the batch-owner address.
 *
 * The client is required rather than resolved here: a balance is only
 * meaningful together with the chain it was read from, so the caller — which
 * knows which endpoint it is reporting — supplies it.
 *
 * @throws when `address` is not one. Parsing it rather than prefixing a string
 *   is what makes that true: a bare `0x` in front of the wrong number of nibbles
 *   travels to the RPC and comes back as a balance of zero, which reads as a
 *   funded account that has spent everything.
 */
export async function ownerFunds(address: string, client: MultichainClient): Promise<OwnerFunds> {
  const owner = new EthAddress(address).toChecksum() as `0x${string}`
  const [xdai, bzz] = await Promise.all([
    client.getNativeBalance(owner),
    client.getBzzBalance(owner),
  ])
  return { xdai, bzz }
}
