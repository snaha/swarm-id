// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * What a funding need costs, in Gnosis-side terms: how much xDAI buys the
 * missing BZZ on SushiSwap, plus the gas.
 *
 * The wallet app (`wallet/`) compiles this file and prices with it before it
 * asks for money; the identity UI prices with it before it offers to pay.
 */
import type { MultichainClient } from '@swarm-id/multichain'

import { prefix0x } from '$lib/crypto/hex'

/** What an operation needs at the owner address. */
export interface FundingNeed {
  /** 0x-prefixed batch-owner address the funds must reach. */
  destination: string
  /** Missing BZZ in PLUR (0n when the residual balance already covers it). */
  bzz: bigint
  /** xDAI in wei the owner address must hold for the operation's gas: the whole
   * of it, not what is missing. A need outlives the balance it was raised
   * against, so whoever acts on it reads the balance again. */
  xdaiNeeded: bigint
}

/** xDAI budget covering approve + topUp + increaseDepth with ample headroom
 * (each op costs well under 0.001 xDAI at current Gnosis gas prices). An
 * operation that sends more transactions needs more: `FundingNeed.xdaiNeeded`. */
export const GAS_BUDGET_XDAI_WEI = 5_000_000_000_000_000n // 0.005 xDAI

/** Swap slippage/rounding headroom on the quoted xDAI, as the widget uses.
 * The swap executes exact-INPUT, so the headroom is spent buying BZZ rather
 * than left over: the surplus lands as BZZ at the owner address, where the
 * next operation's funds check consumes it before asking for more. */
const SWAP_BUFFER_NUMERATOR = 12n
const SWAP_BUFFER_DENOMINATOR = 10n

/**
 * The headroom applied to every leg that ends in a swap, wherever it is sized.
 *
 * Exported so the rails size their own token legs through it rather than
 * carrying a second copy of the number: a token leg quoted exact-output and
 * then swapped exact-input at a later, fresher price under-delivers on any
 * adverse move, and the shortfall surfaces only after the token has been spent.
 */
export function withSwapBuffer(amount: bigint): bigint {
  return (amount * SWAP_BUFFER_NUMERATOR) / SWAP_BUFFER_DENOMINATOR
}

/** Price impact above which we refuse to swap — BZZ pools on Gnosis are thin
 * (~$10k total), and a large resize can move the price hard. Exactly 5.00%:
 * the impact is measured to a hundredth of a percent, so a trade at 5.01% is
 * refused rather than rounded down into tolerance. */
const MAX_PRICE_IMPACT_PERCENT = 5

/**
 * Impact is measured in basis points and reported in percent.
 *
 * Integer percent cannot carry this judgement: bigint division floors, so
 * everything under 1% read as no impact at all and a trade at 5.99% presented
 * itself as 5% — inside a 5% ceiling. Basis points are the finest unit the
 * pool's own arithmetic supports without leaving integers behind.
 */
const BASIS_POINTS = 10_000n
const BASIS_POINTS_PER_PERCENT = 100

/**
 * Why this trade may not be swapped, or undefined when it may.
 *
 * The judgement is the swap's, not the payment's, which is why it is a function
 * the pay screen calls once the token is known rather than a throw from
 * `quoteFunding`. Paying in BZZ touches no pool at all — refusing that for a
 * price the payment never pays would leave the one user who could afford a big
 * resize unable to make it.
 */
export function priceImpactRefusal(impactPercent: number): string | undefined {
  return impactPercent > MAX_PRICE_IMPACT_PERCENT
    ? `This amount would move the BZZ price by about ${impactPercent}%. Try a smaller change, or pay in BZZ.`
    : undefined
}

/**
 * Reference trade sizing the near-spot price: small enough that its own impact
 * is negligible (measured at ~0% against both BZZ pools), large enough not to
 * be lost to rounding.
 *
 * One whole BZZ rather than a dust amount, because the swap may be routed
 * through USDC and USDC carries six decimals: 0.0001 BZZ is a fraction of a
 * cent, which rounds to zero USDC units mid-route and prices the reference off
 * a trade that could not happen. A reference priced through a different pool
 * than the real trade turns this comparison into a measure of the spread
 * between two pools rather than of one trade's own impact.
 */
const IMPACT_REFERENCE_BZZ_PLUR = 10_000_000_000_000_000n // 1 BZZ

/**
 * The swap's own gas, which the delivery has to carry on top of everything
 * else.
 *
 * `settleFunding` (`funding.ts`) is signed by the owner key and pays for itself out of the
 * owner's balance — and it runs BEFORE the postage operations that
 * `FundingNeed.xdaiNeeded` covers. Size the delivery without it and the swap
 * spends the operating budget back down, so the funds check that re-runs
 * immediately afterwards finds the owner short and rejects a payment that in
 * fact succeeded. Generous against a Gnosis swap's real cost (~0.0003 xDAI),
 * because the whole point is that this is never the binding constraint.
 */
export const SWAP_GAS_XDAI_WEI = 2_000_000_000_000_000n // 0.002 xDAI

/**
 * The xDAI at the owner address that this operation has not been asked to
 * deliver — the residual of an earlier attempt, above the gas it needs.
 *
 * One rule, two readers. `quoteFunding` nets it off `xdaiWei`, which is what a
 * payment made in xDAI collects; a payment made in a token collects its gas as
 * a leg of its own and never touches `xdaiWei`, so the rail sizing that leg
 * ({@link ownerGasCredit}) has to apply the same credit or charge for gas that
 * already landed.
 */
function gasSurplus(ownerXdai: bigint, xdaiNeeded: bigint): bigint {
  return ownerXdai > xdaiNeeded ? ownerXdai - xdaiNeeded : 0n
}

/**
 * What a gas leg delivered to `destination` need no longer carry: the xDAI
 * already sitting there above the operation's own gas (`xdaiNeeded`).
 *
 * Read live rather than taken from a quote, for the reason the quote reads it
 * live — a gas leg that confirmed before its token leg was rejected is exactly
 * the case this exists for, and it is invisible in anything captured earlier.
 */
export async function ownerGasCredit(
  destination: string,
  xdaiNeeded: bigint,
  client: MultichainClient,
): Promise<bigint> {
  const ownerXdai = await client.getNativeBalance(prefix0x(destination) as `0x${string}`)
  return gasSurplus(ownerXdai, xdaiNeeded)
}

/** What the user must pay for, in Gnosis-side terms. */
export interface FundingQuote {
  /**
   * Total xDAI (wei) the rail must deliver: swap input + gas, LESS whatever is
   * already sitting at the owner address. Zero means the operation is already
   * covered and the payment screens never open.
   */
  xdaiWei: bigint
  /** The xDAI portion that buys BZZ (the "value" line in the breakdown). */
  xdaiForBzzWei: bigint
  /** The xDAI portion kept for gas — the operation's gas shortfall plus the
   * swap's own gas, since the user pays for both (the breakdown's "gas" line). */
  xdaiForGasWei: bigint
  /** BZZ (PLUR) the swap must deliver. */
  bzzPlur: bigint
  /**
   * How far this trade would move the BZZ pool, in percent to two decimals — 0
   * when no swap is priced at all. Carried rather than acted on here: only the
   * pay screen knows which token was picked, and a payment made in BZZ runs no
   * swap and so pays none of this ({@link priceImpactRefusal}).
   */
  priceImpactPercent: number
}

/**
 * How much worse than the near-spot rate this trade fills, in percent to two
 * decimals — the pool's price impact for a trade this size. Compared against a
 * small reference trade rather than a spot oracle, which the pool does not
 * expose.
 */
function priceImpactPercent(
  referenceIn: bigint,
  referenceOut: bigint,
  actualIn: bigint,
  actualOut: bigint,
): number {
  // Cross-multiplied rates avoid dividing bigints down to zero.
  const referenceRate = referenceIn * actualOut
  const actualRate = actualIn * referenceOut
  if (actualRate <= referenceRate) {
    return 0
  }
  const basisPoints = ((actualRate - referenceRate) * BASIS_POINTS) / referenceRate
  return Number(basisPoints) / BASIS_POINTS_PER_PERCENT
}

/**
 * Size the xDAI that must arrive on Gnosis to satisfy `need`: an exact-output
 * Sushi quote for the missing BZZ (plus buffer), plus the gas the owner address
 * is genuinely still missing, less whatever it already holds above that.
 *
 * The gas term is `need.xdaiNeeded` less a LIVE balance read. The need is
 * captured once, before the first payment screen opens, and every re-price
 * after a failed attempt reuses it — so only the balance shows a gas leg that
 * landed and then failed to swap, which must not be charged for again.
 *
 * @throws when the swap route cannot be priced (no liquidity, RPC down).
 */
export async function quoteFunding(
  need: FundingNeed,
  client: MultichainClient,
): Promise<FundingQuote> {
  let xdaiForBzzWei = 0n
  let impact = 0
  if (need.bzz > 0n) {
    const [quoted, reference] = await Promise.all([
      client.quoteXdaiInForBzzOut(need.bzz),
      client.quoteXdaiInForBzzOut(IMPACT_REFERENCE_BZZ_PLUR),
    ])
    impact = priceImpactPercent(reference, IMPACT_REFERENCE_BZZ_PLUR, quoted, need.bzz)
    xdaiForBzzWei = withSwapBuffer(quoted)
  }
  // One read, two answers, and they are the same figure seen from either side:
  // below the gas needed it is a shortfall the rail must cover, above it a surplus
  // that pays for this operation before the rail does. Whichever it is, it is
  // the owner address's xDAI right now — the residual of an earlier attempt
  // included, which is the user's money sitting exactly where the swap spends
  // from.
  const ownerXdai = await client.getNativeBalance(prefix0x(need.destination) as `0x${string}`)
  const gasShortfall = ownerXdai >= need.xdaiNeeded ? 0n : need.xdaiNeeded - ownerXdai
  const surplus = gasSurplus(ownerXdai, need.xdaiNeeded)
  // The swap's own gas only when a swap will actually run — a gas-only
  // shortfall is delivered and spent directly, with nothing in between (and
  // asking the rail to deliver an allowance nobody spends would be the user's
  // money).
  const xdaiForGasWei = gasShortfall + (xdaiForBzzWei > 0n ? SWAP_GAS_XDAI_WEI : 0n)
  const required = xdaiForBzzWei + xdaiForGasWei
  return {
    xdaiWei: required > surplus ? required - surplus : 0n,
    xdaiForBzzWei,
    xdaiForGasWei,
    bzzPlur: need.bzz,
    priceImpactPercent: impact,
  }
}
