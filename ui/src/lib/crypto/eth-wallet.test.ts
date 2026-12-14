// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { privateKeyToAccount } from 'viem/accounts'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { signAccessInWalletApp } from '$lib/wallet-app/wallet-task'

import { enrollWalletKeySource, unlockWalletKeySource } from './eth-wallet'

vi.mock('$lib/wallet-app/wallet-task', () => ({ signAccessInWalletApp: vi.fn() }))

/** anvil's account #0 — a throwaway key. */
const PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
const account = privateKeyToAccount(PRIVATE_KEY)
const OTHER_ADDRESS = '0x000000000000000000000000000000000000dEaD'
/**
 * That account's signature over the fixed message, written out: vaults on
 * people's devices open only with the key derived from these bytes
 * (`signature.test.ts`).
 */
const STORED_SIGNATURE =
  '0x4db6c144936ca45c38f374e1dcaec9be0d1a967239951a0737c4d25e6cbfd21e30bb83ab191df2d457cd78d76f5b284a575ab790a6998e8e23f67c9ebfe0c73b1c'

const signs = (message: string, walletAddress: string = account.address) =>
  vi.mocked(signAccessInWalletApp).mockImplementation(async (request) => ({
    walletAddress,
    signature: await account.signMessage({ message: message || request.message }),
  }))

beforeEach(() => {
  vi.mocked(signAccessInWalletApp).mockReset()
})

describe.each([
  ['enroll', enrollWalletKeySource],
  ['unlock', unlockWalletKeySource],
] as const)('%s', (mode, keySource) => {
  it('asks the wallet app for the fixed message, and no other', async () => {
    signs('')
    const { signal } = new AbortController()

    await expect(keySource(signal)).resolves.toEqual({
      walletAddress: account.address,
      signature: STORED_SIGNATURE,
    })
    expect(signAccessInWalletApp).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: 'sign-access', mode }),
      signal,
    )
  })

  it('refuses a signature that is not by the address the app names', async () => {
    signs('', OTHER_ADDRESS)

    await expect(keySource()).rejects.toThrow(/not supported/)
  })

  it('refuses a signature over another message', async () => {
    signs('something else')

    await expect(keySource()).rejects.toThrow(/not supported/)
  })

  it('refuses what is no signature at all', async () => {
    vi.mocked(signAccessInWalletApp).mockResolvedValue({
      walletAddress: account.address,
      signature: 'nonsense',
    })

    await expect(keySource()).rejects.toThrow(/not supported/)
  })
})
