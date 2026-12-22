// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  SWAP_GAS_XDAI_WEI,
  ownerGasCredit,
  priceImpactRefusal,
  quoteFunding,
  settleWith,
} from './funding'

const XDAI = 10n ** 18n
const PLUR = 10n ** 16n

// Hoisted: the mock factory reads this eagerly, above the imports.
const { GAS_BUDGET } = vi.hoisted(() => ({ GAS_BUDGET: 10n ** 18n / 200n })) // 0.005 xDAI

const quoteXdaiInForBzzOut = vi.fn()
/** The owner address's xDAI, which the quote consumes before asking the rail. */
let ownerXdai = 0n
vi.mock('$lib/payment/postage-onchain', () => ({
  GAS_BUDGET_XDAI_WEI: GAS_BUDGET,
}))
vi.mock('$lib/payment/chain', () => ({
  postageChain: () =>
    Promise.resolve({
      quoteXdaiInForBzzOut: (bzz: bigint) => quoteXdaiInForBzzOut(bzz),
      getNativeBalance: () => Promise.resolve(ownerXdai),
    }),
}))

/** One hundred percent, in the basis points the impact is measured in. */
const BASIS_POINTS = 10_000n

/** Fill BZZ at a fixed rate, degrading by `impactBasisPoints` for the real
 * trade (the reference trade always fills at the clean rate). */
function pricedAt(rateXdaiPerBzz: bigint, referenceBzz: bigint, impactBasisPoints: bigint) {
  return (bzz: bigint) => {
    const base = (bzz * rateXdaiPerBzz) / PLUR
    return bzz === referenceBzz ? base : base + (base * impactBasisPoints) / BASIS_POINTS
  }
}

describe('quoteFunding', () => {
  /** Must track `IMPACT_REFERENCE_BZZ_PLUR` — the stub prices this size at par. */
  const REFERENCE_BZZ = 10_000_000_000_000_000n

  beforeEach(() => {
    ownerXdai = 0n
  })

  it('adds the 20% swap buffer and the gas shortfall', async () => {
    quoteXdaiInForBzzOut.mockImplementation(pricedAt(XDAI, REFERENCE_BZZ, 0n))
    const quote = await quoteFunding({ destination: '0x0', bzz: 5n * PLUR, xdaiNeeded: GAS_BUDGET })
    // 5 BZZ at 1 xDAI each, +20% buffer.
    expect(quote.xdaiForBzzWei).toBe(6n * XDAI)
    // An empty owner address is the whole budget short, plus the swap's own gas.
    expect(quote.xdaiForGasWei).toBe(GAS_BUDGET + SWAP_GAS_XDAI_WEI)
    expect(quote.xdaiWei).toBe(6n * XDAI + GAS_BUDGET + SWAP_GAS_XDAI_WEI)
    expect(quote.bzzPlur).toBe(5n * PLUR)
  })

  it('leaves the operating budget intact after the swap has paid for itself', async () => {
    // The swap runs from the owner address, before the operations the gas
    // budget covers, and pays its own gas out of the same balance. If the
    // delivery is not sized for that, the funds check re-run right after finds
    // the budget one swap short and rejects a payment that fully succeeded.
    quoteXdaiInForBzzOut.mockImplementation(pricedAt(XDAI, REFERENCE_BZZ, 0n))
    const quote = await quoteFunding({ destination: '0x0', bzz: 5n * PLUR, xdaiNeeded: GAS_BUDGET })
    const afterSwap = quote.xdaiWei - quote.xdaiForBzzWei - SWAP_GAS_XDAI_WEI
    expect(afterSwap).toBe(GAS_BUDGET)
  })

  it('does not charge again for a gas leg that already landed', async () => {
    // The need is captured once, before the first payment screen opens, and
    // every re-price after a failed attempt reuses it, so what has landed since
    // shows only in the live balance.
    quoteXdaiInForBzzOut.mockImplementation(pricedAt(XDAI, REFERENCE_BZZ, 0n))
    const need = { destination: '0x0', bzz: 5n * PLUR, xdaiNeeded: GAS_BUDGET }
    ownerXdai = GAS_BUDGET + SWAP_GAS_XDAI_WEI
    const quote = await quoteFunding(need)
    // The budget is covered, so only the swap's own gas is still owed — and the
    // xDAI above the budget already covers that, leaving just the swap input.
    expect(quote.xdaiForGasWei).toBe(SWAP_GAS_XDAI_WEI)
    expect(quote.xdaiWei).toBe(6n * XDAI)
  })

  it('covers the swap even when the owner already holds the gas budget', async () => {
    // A zero gas shortfall means the owner is exactly at the budget, not above
    // it — the swap would still spend it back down.
    quoteXdaiInForBzzOut.mockImplementation(pricedAt(XDAI, REFERENCE_BZZ, 0n))
    ownerXdai = GAS_BUDGET
    const quote = await quoteFunding({ destination: '0x0', bzz: 5n * PLUR, xdaiNeeded: GAS_BUDGET })
    expect(quote.xdaiWei - quote.xdaiForBzzWei).toBe(SWAP_GAS_XDAI_WEI)
  })

  it('spends xDAI stranded at the owner address before asking the rail', async () => {
    // What an earlier attempt delivered and never swapped is the user's money,
    // sitting exactly where the swap spends from. Quoting the full amount again
    // charges them twice for the same BZZ.
    quoteXdaiInForBzzOut.mockImplementation(pricedAt(XDAI, REFERENCE_BZZ, 0n))
    const stranded = 2n * XDAI
    ownerXdai = GAS_BUDGET + stranded
    const quote = await quoteFunding({ destination: '0x0', bzz: 5n * PLUR, xdaiNeeded: GAS_BUDGET })
    // 6 xDAI of swap input + the swap's gas, less the 2 already there.
    expect(quote.xdaiWei).toBe(6n * XDAI + SWAP_GAS_XDAI_WEI - stranded)
    // The swap still spends the full input — the surplus is part of it.
    expect(quote.xdaiForBzzWei).toBe(6n * XDAI)
  })

  it('asks for nothing when the stranded xDAI already covers the operation', async () => {
    // The payment screens must not open to collect zero: the caller swaps what
    // is already there and carries on.
    quoteXdaiInForBzzOut.mockImplementation(pricedAt(XDAI, REFERENCE_BZZ, 0n))
    ownerXdai = GAS_BUDGET + 10n * XDAI
    const quote = await quoteFunding({ destination: '0x0', bzz: 5n * PLUR, xdaiNeeded: GAS_BUDGET })
    expect(quote.xdaiWei).toBe(0n)
  })

  it('skips the swap quote entirely for a gas-only shortfall', async () => {
    quoteXdaiInForBzzOut.mockClear()
    const quote = await quoteFunding({ destination: '0x0', bzz: 0n, xdaiNeeded: GAS_BUDGET })
    expect(quoteXdaiInForBzzOut).not.toHaveBeenCalled()
    // The gas budget, less nothing: the swap's own gas is not owed when no swap
    // runs, and the owner address holds nothing.
    expect(quote.xdaiWei).toBe(GAS_BUDGET)
  })

  /** Deleting an account sends one transaction per drive, which can need more
   * gas than the fixed budget. */
  it('asks for all the gas of an operation that needs more than the budget', async () => {
    const xdaiNeeded = 3n * GAS_BUDGET
    const quote = await quoteFunding({ destination: '0x0', bzz: 0n, xdaiNeeded })
    expect(quote.xdaiWei).toBe(xdaiNeeded)
    expect(quote.xdaiForGasWei).toBe(xdaiNeeded)
  })

  it('credits what is at the owner address against a need above the budget', async () => {
    const xdaiNeeded = 3n * GAS_BUDGET
    ownerXdai = 2n * GAS_BUDGET
    const partly = await quoteFunding({ destination: '0x0', bzz: 0n, xdaiNeeded })
    expect(partly.xdaiWei).toBe(GAS_BUDGET)
    ownerXdai = xdaiNeeded
    const covered = await quoteFunding({ destination: '0x0', bzz: 0n, xdaiNeeded })
    expect(covered.xdaiWei).toBe(0n)
  })

  it('keeps the gas of a need above the budget out of what the swap may spend', async () => {
    quoteXdaiInForBzzOut.mockImplementation(pricedAt(XDAI, REFERENCE_BZZ, 0n))
    const xdaiNeeded = 3n * GAS_BUDGET
    ownerXdai = 2n * GAS_BUDGET
    const quote = await quoteFunding({ destination: '0x0', bzz: 5n * PLUR, xdaiNeeded })
    expect(quote.xdaiWei).toBe(6n * XDAI + GAS_BUDGET + SWAP_GAS_XDAI_WEI)
  })

  /**
   * Impact is measured and carried, never thrown. Refusing here would refuse
   * the payment, and one of the four ways to pay — BZZ — runs no swap at all,
   * so the user who could most easily afford a large resize was the one the
   * throw stopped. `priceImpactRefusal` is where the judgement lands, once the
   * token is known.
   */
  it('reports how far the trade would move the pool', async () => {
    quoteXdaiInForBzzOut.mockImplementation(pricedAt(XDAI, REFERENCE_BZZ, 1200n))
    const quote = await quoteFunding({
      destination: '0x0',
      bzz: 1000n * PLUR,
      xdaiNeeded: GAS_BUDGET,
    })
    expect(quote.priceImpactPercent).toBe(12)
    expect(quote.xdaiWei).toBeGreaterThan(0n)
  })

  it('reports impact within tolerance too', async () => {
    quoteXdaiInForBzzOut.mockImplementation(pricedAt(XDAI, REFERENCE_BZZ, 300n))
    const quote = await quoteFunding({
      destination: '0x0',
      bzz: 10n * PLUR,
      xdaiNeeded: GAS_BUDGET,
    })
    expect(quote.priceImpactPercent).toBe(3)
  })

  /**
   * Whole-percent arithmetic reported everything under 1% as no impact at all
   * and everything else a percent low, so a trade at 5.9% passed a 5% ceiling.
   */
  it('measures a fraction of a percent rather than rounding it away', async () => {
    quoteXdaiInForBzzOut.mockImplementation(pricedAt(XDAI, REFERENCE_BZZ, 40n))
    const quote = await quoteFunding({
      destination: '0x0',
      bzz: 10n * PLUR,
      xdaiNeeded: GAS_BUDGET,
    })
    expect(quote.priceImpactPercent).toBe(0.4)
  })

  it('measures no impact where no swap is priced', async () => {
    const quote = await quoteFunding({ destination: '0x0', bzz: 0n, xdaiNeeded: GAS_BUDGET })
    expect(quote.priceImpactPercent).toBe(0)
  })
})

/**
 * The same surplus `quoteFunding` credits into `xdaiWei`, made available to the
 * rails: a payment in a token quotes its gas leg separately, and nothing else
 * would tell it that the gas already landed.
 */
describe('ownerGasCredit', () => {
  it('credits every wei above the operating budget', async () => {
    ownerXdai = GAS_BUDGET + SWAP_GAS_XDAI_WEI
    expect(await ownerGasCredit('0x0', GAS_BUDGET)).toBe(SWAP_GAS_XDAI_WEI)
  })

  it('credits nothing while the owner is still short of the budget', async () => {
    ownerXdai = GAS_BUDGET / 2n
    expect(await ownerGasCredit('0x0', GAS_BUDGET)).toBe(0n)
  })

  it('credits nothing an operation above the budget still needs', async () => {
    ownerXdai = 2n * GAS_BUDGET
    expect(await ownerGasCredit('0x0', 3n * GAS_BUDGET)).toBe(0n)
  })
})

describe('priceImpactRefusal', () => {
  it('refuses a trade that would move the thin BZZ pool too far', () => {
    expect(priceImpactRefusal(12)).toMatch(/move the BZZ price by about 12%/)
  })

  it('points at the one asset that touches no pool', () => {
    expect(priceImpactRefusal(12)).toMatch(/pay in BZZ/)
  })

  it('allows impact within tolerance', () => {
    expect(priceImpactRefusal(5)).toBeUndefined()
    expect(priceImpactRefusal(0)).toBeUndefined()
  })

  /** The ceiling is 5.00%, not "under 6" — the whole-percent form let every
   * trade up to 5.99% through, on a pool a few thousand dollars deep. */
  it('refuses just above the ceiling, not a whole percent above it', () => {
    expect(priceImpactRefusal(5.01)).toMatch(/about 5.01%/)
    expect(priceImpactRefusal(5.5)).toMatch(/move the BZZ price/)
  })
})

/**
 * Which figure the swap ends up spending. The rail is authoritative for a token
 * leg and NOT for the native one, and getting that backwards spends the wrong
 * amount at the far end of a payment that already succeeded.
 */
describe('settleWith', () => {
  const quote = {
    xdaiWei: 4n * XDAI,
    xdaiForBzzWei: 6n * XDAI,
    xdaiForGasWei: SWAP_GAS_XDAI_WEI,
    bzzPlur: 5n * PLUR,
    priceImpactPercent: 0,
    paidWith: 'xdai',
    paidAmount: 6n * XDAI,
  } as const

  it('swaps the whole input for an xDAI payment, surplus included', () => {
    // The rail carried 4 xDAI because 2 were already stranded at the owner
    // address — but the swap spends all 6, and settling from the delivery
    // would leave the stranded pair unswapped and the operation short.
    const settled = settleWith(quote, { input: 'xdai', amount: 4n * XDAI - SWAP_GAS_XDAI_WEI })
    expect(settled.paidWith).toBe('xdai')
    expect(settled.paidAmount).toBe(6n * XDAI)
  })

  it('swaps exactly what the rail says it sent for a token payment', () => {
    const settled = settleWith(quote, { input: 'usdc', amount: 9_030_000n })
    expect(settled.paidWith).toBe('usdc')
    expect(settled.paidAmount).toBe(9_030_000n)
  })

  it('carries the Gnosis-side figures through untouched', () => {
    const settled = settleWith(quote, { input: 'bzz', amount: 5n * PLUR })
    expect(settled.xdaiForBzzWei).toBe(quote.xdaiForBzzWei)
    expect(settled.bzzPlur).toBe(quote.bzzPlur)
  })
})
