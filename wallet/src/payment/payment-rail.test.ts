// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { defineChain } from 'viem'
import { gnosis } from 'viem/chains'
import { describe, expect, it, vi } from 'vitest'

import { isUnrecognizedChainError, switchWalletChain } from './payment-rail'

/**
 * The switch-chain failure that deserves an add-network prompt, told apart
 * from every other one. Fixtures are literal, because the shapes are what real
 * providers really send — the point is the wrapping, not the reading.
 */
describe('isUnrecognizedChainError', () => {
  it('takes EIP-1193’s own code, where a browser extension puts it', () => {
    expect(isUnrecognizedChainError({ code: 4902, message: 'Unrecognized chain ID' })).toBe(true)
  })

  /**
   * MetaMask over WalletConnect: the relay reports its own generic "internal
   * error" and keeps the provider's answer a level down.
   */
  it('digs the code out of a relay’s internal-error wrapper', () => {
    expect(
      isUnrecognizedChainError({
        code: -32603,
        message: 'Internal JSON-RPC error.',
        data: { originalError: { code: 4902 } },
      }),
    ).toBe(true)
    expect(isUnrecognizedChainError({ code: -32603, data: { code: 4902 } })).toBe(true)
  })

  it('falls back to the message when the code was lost entirely', () => {
    expect(isUnrecognizedChainError(new Error('Unrecognized chain ID. Try adding it first.'))).toBe(
      true,
    )
  })

  /**
   * A user's own "no" is never an unrecognised chain, however it is wrapped.
   * Answering it with an add-network dialog would be the app arguing with a
   * decision they just made.
   */
  it('never reads a user’s rejection as a missing chain', () => {
    expect(isUnrecognizedChainError({ code: 4001, message: 'User rejected the request.' })).toBe(
      false,
    )
    expect(
      isUnrecognizedChainError({ code: -32603, data: { originalError: { code: 4001 } } }),
    ).toBe(false)
  })

  it('leaves an unrelated failure alone', () => {
    expect(isUnrecognizedChainError(new Error('Network request failed'))).toBe(false)
    expect(isUnrecognizedChainError({ code: -32000, message: 'insufficient funds' })).toBe(false)
    expect(isUnrecognizedChainError(undefined)).toBe(false)
  })

  /**
   * A bare `4902` and `not.*added` as the message fallback would
   * match those patterns anywhere in the string — a chain id like 49020, a
   * gas figure, an address fragment, or any unrelated "not ... added"
   * pairing. None of those are a wallet saying it doesn't know the chain, and
   * answering them with wallet_addEthereumChain is an unrequested prompt.
   */
  it('does not read "4902" inside an unrelated number as a missing chain', () => {
    expect(
      isUnrecognizedChainError({
        code: -32000,
        message: 'insufficient funds: chain 49020 gas too low',
      }),
    ).toBe(false)
  })

  it('does not read an unrelated "not ... added" as a missing chain', () => {
    expect(
      isUnrecognizedChainError({
        code: -32000,
        message: 'This feature has not been added to your plan.',
      }),
    ).toBe(false)
  })
})

/**
 * Getting the wallet onto the chain the payment will be signed on — which is
 * not the same as the wallet having heard of it.
 */
describe('switchWalletChain', () => {
  const GNOSIS_HEX = '0x64'

  /** A wallet that knows no chains until one is added, recording every call. */
  function wallet(knownChains: string[]) {
    const known = new Set(knownChains)
    const calls: string[] = []
    const provider = {
      request({ method, params = [] }: { method: string; params?: unknown[] }) {
        calls.push(method)
        const [argument] = params as [{ chainId: string }]
        if (method === 'wallet_switchEthereumChain' && !known.has(argument.chainId)) {
          return Promise.reject({ code: 4902, message: 'Unrecognized chain ID' })
        }
        if (method === 'wallet_addEthereumChain') {
          known.add(argument.chainId)
        }
        return Promise.resolve(undefined)
      },
    }
    return { provider, calls }
  }

  it('asks once when the wallet already knows the chain', async () => {
    const { provider, calls } = wallet([GNOSIS_HEX])
    await switchWalletChain(provider, gnosis.id, [gnosis])
    expect(calls).toEqual(['wallet_switchEthereumChain'])
  })

  /**
   * Adding a network is not being on it. Several wallets add without switching,
   * and the payment would then be signed on whatever chain was there before —
   * which the local and the real Gnosis both answer to as chain id 100.
   */
  it('switches again after adding the chain', async () => {
    const { provider, calls } = wallet([])
    await switchWalletChain(provider, gnosis.id, [gnosis])
    expect(calls).toEqual([
      'wallet_switchEthereumChain',
      'wallet_addEthereumChain',
      'wallet_switchEthereumChain',
    ])
  })

  it('fails the way a refused switch does when the second one is declined', async () => {
    const declined = { code: 4001, message: 'User rejected the request.' }
    const request = vi
      .fn()
      .mockRejectedValueOnce({ code: 4902, message: 'Unrecognized chain ID' })
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(declined)
    await expect(switchWalletChain({ request }, gnosis.id, [gnosis])).rejects.toBe(declined)
  })
})

/**
 * The switch's genesis verification. Two networks can share a chain id — the
 * real Gnosis and the local chain wearing its id on purpose — and the id is
 * all `wallet_switchEthereumChain` can name: a wallet with the other one
 * configured satisfies the switch without ever seeing our RPC. A chain
 * carrying an expected genesis is therefore checked through the wallet, and a
 * proven mismatch is repaired by offering the chain again — the one request
 * that makes a wallet adopt OUR endpoint for an id it already serves.
 */
describe('switchWalletChain — two networks, one chain id', () => {
  const OUR_GENESIS = '0x4f1dd23188aab3a76b463e4af801b52b1248ef073c648cbdc4c9333d3da79756'
  const OTHER_GENESIS = `0x${'ab'.repeat(32)}`

  const fakeGnosis = defineChain({
    id: 100,
    name: 'Gnosis Chain (fake)',
    nativeCurrency: { name: 'xDAI', symbol: 'xDAI', decimals: 18 },
    rpcUrls: { default: { http: ['http://localhost:9545'] } },
    custom: { genesisHash: OUR_GENESIS },
  })

  /** A wallet already serving chain 100, on the network `genesis` names. */
  function walletOn(behaviour: { genesis: string | undefined; adoptOnAdd?: boolean }) {
    const calls: string[] = []
    const provider = {
      request({ method }: { method: string; params?: unknown[] }) {
        calls.push(method)
        if (method === 'eth_getBlockByNumber') {
          return Promise.resolve(
            behaviour.genesis === undefined ? undefined : { hash: behaviour.genesis },
          )
        }
        if (method === 'wallet_addEthereumChain' && behaviour.adoptOnAdd) {
          behaviour.genesis = OUR_GENESIS
        }
        return Promise.resolve(undefined)
      },
    }
    return { provider, calls }
  }

  it('accepts a wallet whose genesis matches, without offering the chain', async () => {
    const { provider, calls } = walletOn({ genesis: OUR_GENESIS })
    await switchWalletChain(provider, fakeGnosis.id, [fakeGnosis])
    expect(calls).toEqual(['wallet_switchEthereumChain', 'eth_getBlockByNumber'])
  })

  it('repairs a wallet that landed on the other network wearing the id', async () => {
    const { provider, calls } = walletOn({ genesis: OTHER_GENESIS, adoptOnAdd: true })
    await switchWalletChain(provider, fakeGnosis.id, [fakeGnosis])
    expect(calls).toContain('wallet_addEthereumChain')
  })

  it('refuses in words when the wallet stays put after the offer', async () => {
    const { provider } = walletOn({ genesis: OTHER_GENESIS })
    await expect(switchWalletChain(provider, fakeGnosis.id, [fakeGnosis])).rejects.toThrow(
      /Remove that network/,
    )
  })

  /**
   * MetaMask does not adopt an RPC for an id it already serves — the offer
   * fails with "network already exists". That failure is part of the verdict,
   * not an error of ours: the user must hear what to do about it, not a
   * wallet's internals.
   */
  it('turns a refused offer into the same worded verdict', async () => {
    const { provider } = walletOn({ genesis: OTHER_GENESIS })
    const request = provider.request.bind(provider)
    provider.request = (args: { method: string; params?: unknown[] }) =>
      args.method === 'wallet_addEthereumChain'
        ? Promise.reject(new Error('May not specify a chain that already exists'))
        : request(args)
    await expect(switchWalletChain(provider, fakeGnosis.id, [fakeGnosis])).rejects.toThrow(
      /Remove that network/,
    )
  })

  it('leaves a silent wallet to the payer check rather than repairing blind', async () => {
    const { provider, calls } = walletOn({ genesis: undefined })
    await switchWalletChain(provider, fakeGnosis.id, [fakeGnosis])
    expect(calls).not.toContain('wallet_addEthereumChain')
  })

  it('never probes a chain that carries no expected genesis', async () => {
    const { provider, calls } = walletOn({ genesis: OTHER_GENESIS })
    await switchWalletChain(provider, gnosis.id, [gnosis])
    expect(calls).toEqual(['wallet_switchEthereumChain'])
  })
})
