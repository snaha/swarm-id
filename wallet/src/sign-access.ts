// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * The `sign-access` task: connect a wallet and have it sign the message an
 * account's seed-encryption key is derived from.
 *
 * Relies on deterministic ECDSA (RFC 6979, standard in wallets): the same
 * message and key must always produce the same signature. Smart-contract
 * wallets (ERC-1271) don't return a recoverable ECDSA signature and are
 * rejected up front. A wallet that signs with a random nonce is caught at
 * enrollment, which asks any wallet not known to be deterministic for the
 * signature twice and requires the same bytes.
 */
import { getAddress } from 'viem'

import { verifiedSignature } from '$ui/crypto/signature'
import type { SignAccessRequest, SignedAccess } from '$ui/wallet-app/protocol'

import { connectAccessWallet } from './onboard'

interface EthereumProvider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>
}

/**
 * Onboard labels of wallets confirmed to sign byte-identically every time
 * (#200), which enrollment trusts after one signature. The label is what the
 * wallet reports about itself, so one posing as these skips the second
 * signature; the address check still applies to it.
 */
const DETERMINISTIC_WALLETS: ReadonlySet<string> = new Set(['MetaMask', 'Coinbase Wallet'])

export async function signAccess({ mode, message }: SignAccessRequest): Promise<SignedAccess> {
  const [wallet] = await connectAccessWallet()
  if (!wallet) {
    throw new Error('No Ethereum wallet connected. Select a wallet and try again.')
  }
  const address = wallet.accounts[0]?.address
  if (!address) {
    throw new Error('No wallet account available.')
  }
  const provider = wallet.provider as unknown as EthereumProvider
  const sign = async () => {
    const signature = await provider.request({
      method: 'personal_sign',
      params: [message, address],
    })
    return verifiedSignature(message, signature as string, address)
  }

  const signature = await sign()
  if (mode === 'enroll' && !DETERMINISTIC_WALLETS.has(wallet.label)) {
    if ((await sign()) !== signature) {
      throw new Error(
        'This wallet signs the same message differently each time, so it can’t be used to secure an account.',
      )
    }
  }
  return { walletAddress: getAddress(address), signature }
}
