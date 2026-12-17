// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * Money as the screens show it. The wallet app (`wallet/`) compiles this file,
 * so its payment screens and the drive dialogs here round alike.
 */
import { formatUnits } from 'viem'

/** Significant digits in a displayed price. */
const AMOUNT_PRECISION_DIGITS = 4
const USD_DECIMALS = 2
/** The dollar figure below which cents are all zeros. */
const CENT = 0.01
/** Significant digits for a sub-cent dollar figure. */
const SUB_CENT_DIGITS = 2

/**
 * `amount` at `digits` significant figures, spelled out in full.
 *
 * `toPrecision` is what this is not. It reaches for exponential notation
 * outside a narrow middle band — at four significant digits, from 10000 up and
 * below 1e-7 — and these figures are rendered verbatim beside a token symbol,
 * where "1.235e+4" is not a price anyone can read and the exponent invites
 * being read as part of the amount. `toLocaleString` spells the same rounding
 * out instead, and pads no trailing zeros back on ("0.0005", not "0.00050") —
 * padding is not precision, and it reads as a different figure beside a
 * rounded one.
 *
 * The locale is pinned rather than the user's: this is a machine-shaped money
 * figure that the screens put next to a symbol and, in the breakdown rows,
 * beside amounts formatted from wei. A comma for a decimal point would change
 * what it says.
 */
function significantDigits(amount: number, digits: number): string {
  return amount.toLocaleString('en-US', { maximumSignificantDigits: digits, useGrouping: false })
}

/**
 * A source-token price as the screens show it: a few significant digits, no
 * trailing zeros.
 *
 * Normalising here rather than trusting each rail is the point. Rails hand back
 * wildly different precision — Relay's `amountFormatted` carries the full wei
 * expansion (`0.000043465998997394` for a native token), the dev rail derives
 * its own — and the pay screen puts this figure directly above breakdown rows
 * that ARE rounded. Eighteen decimals over four reads as a different product
 * depending on which rail happens to be behind it.
 */
export function displayAmount(value: string | number): string {
  const amount = Number(value)
  if (!Number.isFinite(amount) || amount <= 0) {
    return ''
  }
  return significantDigits(amount, AMOUNT_PRECISION_DIGITS)
}

/**
 * A wallet's balance, from base units, at the digits a price shows. Rounded
 * down rather than to nearest: a balance shown rounded up would claim money the
 * wallet lacks, and could read as the very price it falls short of. Unlike a
 * price, zero is a figure: "0", not blank.
 */
export function displayBalance(value: bigint, decimals: number): string {
  const dropped = value.toString().length - AMOUNT_PRECISION_DIGITS
  const unit = dropped > 0 ? 10n ** BigInt(dropped) : 1n
  return formatUnits((value / unit) * unit, decimals)
}

/**
 * A dollar figure as the screens show it: cents normally, significant digits
 * below a cent. The one USD formatter in the app — the pay screen's total and
 * the drive dialogs' cost estimate both come through here, so the two cannot
 * drift into rendering the same money differently.
 *
 * Empty for anything that is not a positive number, INCLUDING zero: every
 * caller renders this behind a truthiness check, and a figure that could not be
 * priced must read as absent, not as free — returning `'0.00'` for a quote
 * missing its `currencyIn` would render "~0.00 USD total" under a blank cost
 * line.
 *
 * Sub-cent is not a rounding artefact either — extending a small drive genuinely
 * costs a fraction of a cent, and "0.00 USD" would read as free rather than as
 * cheap.
 */
export function displayUsd(value: string | number): string {
  const amount = Number(value)
  if (!Number.isFinite(amount) || amount <= 0) {
    return ''
  }
  return amount < CENT ? significantDigits(amount, SUB_CENT_DIGITS) : amount.toFixed(USD_DECIMALS)
}
