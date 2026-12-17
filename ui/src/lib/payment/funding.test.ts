// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { TimeoutError } from '@snaha/swarm-id'
import type { MultichainClient } from '@swarm-id/multichain'
import { gnosisMainnetSettings } from '@swarm-id/multichain'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { planSettlement, settleFunding } from './funding'
import { GAS_BUDGET_XDAI_WEI, SWAP_GAS_XDAI_WEI } from './funding-quote'

const XDAI = 10n ** 18n
const PLUR = 10n ** 16n
const USDC = 10n ** 6n
const RESERVED = GAS_BUDGET_XDAI_WEI + SWAP_GAS_XDAI_WEI
const OWNER = `0x${'1'.repeat(40)}`
const SIGNER_HEX = 'b'.repeat(64)
/** Longer than the settlement waits for a payment to show. */
const PAST_ARRIVAL_MS = 120_000

/** What the owner address holds. */
const held = { xdai: 0n, bzz: 0n, wxdai: 0n, usdc: 0n }

const mocks = vi.hoisted(() => ({
  swapXdaiToBzz: vi.fn(() => Promise.resolve('0xswap')),
  swapTokenToBzz: vi.fn(() => Promise.resolve('0xswap')),
  waitForTransactionSuccess: vi.fn(() => Promise.resolve()),
  ownerFunds: vi.fn(),
  postageChain: vi.fn(),
}))

vi.mock('$lib/payment/chain', () => ({
  ownerFunds: mocks.ownerFunds,
  postageChain: mocks.postageChain,
}))
vi.mock('$lib/payment/purchase', () => ({
  derivePostageSigner: () =>
    Promise.resolve({ signerKey: { toHex: () => SIGNER_HEX }, destination: OWNER }),
}))

/** Every asset fills at one whole unit per BZZ. */
const client = {
  getTokenBalance: (token: string) =>
    Promise.resolve(token === gnosisMainnetSettings().addresses.usdc ? held.usdc : held.wxdai),
  quoteTokenInForBzzOut: (bzz: bigint, input: string) =>
    Promise.resolve((bzz * (input === 'usdc' ? USDC : XDAI)) / PLUR),
  swapXdaiToBzz: mocks.swapXdaiToBzz,
  swapTokenToBzz: mocks.swapTokenToBzz,
  waitForTransactionSuccess: mocks.waitForTransactionSuccess,
} as unknown as MultichainClient

const need = {
  destination: OWNER,
  bzz: 5n * PLUR,
  bzzNeeded: 5n * PLUR,
  xdaiNeeded: GAS_BUDGET_XDAI_WEI,
}

beforeEach(() => {
  Object.assign(held, { xdai: 0n, bzz: 0n, wxdai: 0n, usdc: 0n })
  mocks.ownerFunds.mockImplementation(() => Promise.resolve({ xdai: held.xdai, bzz: held.bzz }))
  mocks.postageChain.mockResolvedValue(client)
})

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})

/** The wallet app's report is a hint: what is swapped is what is there. */
describe('planSettlement', () => {
  it('spends the buffered price out of the xDAI above the gas it must leave', async () => {
    held.xdai = RESERVED + 6n * XDAI
    expect(await planSettlement(need, 'xdai', client)).toEqual({ input: 'xdai', amount: 6n * XDAI })
  })

  it('leaves xDAI that was there beyond the price alone', async () => {
    held.xdai = RESERVED + 100n * XDAI
    expect(await planSettlement(need, 'xdai', client)).toEqual({ input: 'xdai', amount: 6n * XDAI })
  })

  it('spends what arrived where the price has moved into the buffer', async () => {
    held.xdai = RESERVED
    held.usdc = 5_500_000n
    expect(await planSettlement(need, 'usdc', client)).toEqual({
      input: 'usdc',
      amount: 5_500_000n,
    })
  })

  it('finds the asset that really arrived when the report names another', async () => {
    held.xdai = RESERVED
    held.wxdai = 6n * XDAI
    for (const reported of ['usdc', 'bzz', 'xdai'] as const) {
      expect(await planSettlement(need, reported, client)).toEqual({
        input: 'wxdai',
        amount: 6n * XDAI,
      })
    }
  })

  it('swaps only the BZZ still missing', async () => {
    held.xdai = RESERVED + 100n * XDAI
    held.bzz = 4n * PLUR
    expect(await planSettlement(need, 'xdai', client)).toEqual({
      input: 'xdai',
      amount: (12n * XDAI) / 10n,
    })
  })

  it('swaps nothing once the BZZ is there', async () => {
    held.xdai = GAS_BUDGET_XDAI_WEI
    held.bzz = 5n * PLUR
    expect(await planSettlement(need, 'bzz', client)).toBe('none')
  })

  it('has no plan for a payment that is not there, whatever was reported', async () => {
    expect(await planSettlement(need, 'bzz', client)).toBeUndefined()
    held.xdai = RESERVED
    expect(await planSettlement(need, 'usdc', client)).toBeUndefined()
    held.usdc = 4_000_000n
    expect(await planSettlement(need, 'usdc', client)).toBeUndefined()
  })

  it('has no plan without the gas, even with the BZZ there', async () => {
    held.bzz = 5n * PLUR
    expect(await planSettlement(need, 'bzz', client)).toBeUndefined()
  })

  it('waits for all the gas of an operation that needs more than the budget', async () => {
    const xdaiNeeded = 3n * GAS_BUDGET_XDAI_WEI
    const gasOnly = { destination: OWNER, bzz: 0n, bzzNeeded: 0n, xdaiNeeded }
    held.xdai = xdaiNeeded - 1n
    expect(await planSettlement(gasOnly, 'xdai', client)).toBeUndefined()
    held.xdai = xdaiNeeded
    expect(await planSettlement(gasOnly, 'xdai', client)).toBe('none')
  })

  it('sets the gas of a need above the budget aside from the swap', async () => {
    const large = { ...need, xdaiNeeded: 3n * GAS_BUDGET_XDAI_WEI }
    held.xdai = large.xdaiNeeded + SWAP_GAS_XDAI_WEI + 5n * XDAI
    expect(await planSettlement(large, 'xdai', client)).toEqual({
      input: 'xdai',
      amount: 5n * XDAI,
    })
    held.xdai -= 1n
    expect(await planSettlement(large, 'xdai', client)).toBeUndefined()
  })
})

describe('settleFunding', () => {
  it('swaps with the owner key, to the owner address', async () => {
    held.xdai = RESERVED
    held.usdc = 6n * USDC
    await settleFunding('aa', need, 'usdc')
    expect(mocks.swapTokenToBzz).toHaveBeenCalledWith({
      originPrivateKey: `0x${SIGNER_HEX}`,
      input: 'usdc',
      amount: 6n * USDC,
      recipient: OWNER,
    })
    expect(mocks.waitForTransactionSuccess).toHaveBeenCalledWith('0xswap')
  })

  it('waits for a payment its node does not show yet', async () => {
    vi.useFakeTimers()
    const settled = settleFunding('aa', need, 'xdai')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(mocks.swapXdaiToBzz).not.toHaveBeenCalled()
    held.xdai = RESERVED + 6n * XDAI
    await vi.advanceTimersByTimeAsync(5_000)
    await settled
    expect(mocks.swapXdaiToBzz).toHaveBeenCalledOnce()
  })

  it('swaps nothing and says so when a reported payment never shows', async () => {
    vi.useFakeTimers()
    const settled = settleFunding('aa', need, 'xdai')
    const rejected = expect(settled).rejects.toBeInstanceOf(TimeoutError)
    await vi.advanceTimersByTimeAsync(PAST_ARRIVAL_MS)
    await rejected
    expect(mocks.swapXdaiToBzz).not.toHaveBeenCalled()
    expect(mocks.swapTokenToBzz).not.toHaveBeenCalled()
  })
})
