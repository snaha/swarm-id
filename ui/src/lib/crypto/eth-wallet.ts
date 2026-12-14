// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * Ethereum wallet access method. The user signs a fixed message; the
 * seed-encryption key is derived from that signature, so re-signing the same
 * message with the same wallet unlocks the seed. Only the wallet holder can
 * produce the signature — the stored salt and address alone reveal nothing.
 *
 * The wallet is connected and asked to sign in the wallet app, on an origin of
 * its own (`wallet/src/sign-access.ts`, docs/Wallet-Origin-Isolation.md). This
 * side checks the signature it returns and derives the key, which never leaves.
 */
import { hexToUint8Array } from '@snaha/swarm-id'
import { deriveKeyFromSignature } from '@snaha/swarm-id/internal'
import { getAddress } from 'viem'

import { verifiedSignature } from '$lib/crypto/signature'
import type { SignAccessRequest } from '$lib/wallet-app/protocol'
import { signAccessInWalletApp } from '$lib/wallet-app/wallet-task'

/** Part of the on-disk format: a vault opens only with the signature of these bytes. */
const SIGNING_MESSAGE =
  'Swarm ID\n\nSign this message to encrypt your recovery phrase on this device.\n\nv1'

export interface WalletKeySource {
  walletAddress: string
  /** Canonical-serialized signature of SIGNING_MESSAGE — the secret key material. */
  signature: string
}

async function walletKeySource(
  mode: SignAccessRequest['mode'],
  signal: AbortSignal | undefined,
): Promise<WalletKeySource> {
  const { walletAddress, signature } = await signAccessInWalletApp(
    { type: 'sign-access', mode, message: SIGNING_MESSAGE },
    signal,
  )
  return {
    walletAddress: getAddress(walletAddress),
    signature: await verifiedSignature(SIGNING_MESSAGE, signature, walletAddress),
  }
}

/**
 * Connect a wallet to secure an account with. The wallet may be asked to sign
 * twice, to rule out one whose signature cannot be reproduced.
 */
export function enrollWalletKeySource(signal?: AbortSignal): Promise<WalletKeySource> {
  return walletKeySource('enroll', signal)
}

/** Connect the wallet an account is secured with and sign once to re-derive its key. */
export function unlockWalletKeySource(signal?: AbortSignal): Promise<WalletKeySource> {
  return walletKeySource('unlock', signal)
}

/** Derive the seed-encryption key for a wallet key source. */
export function deriveWalletKey(source: WalletKeySource, salt: Uint8Array): Promise<CryptoKey> {
  return deriveKeyFromSignature(hexToUint8Array(source.signature), salt)
}
