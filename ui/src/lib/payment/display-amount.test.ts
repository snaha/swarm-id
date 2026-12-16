// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'

import { displayAmount, displayBalance, displayUsd } from './display-amount'

/**
 * The two figures the pay screen stacks on top of each other, and the same
 * `displayUsd` the drive dialogs price their estimate with. Rails hand back
 * wildly different precision, so what they render is decided here, not there.
 */
describe('displayAmount', () => {
  it('cuts a rail’s raw precision down to significant digits', () => {
    // Relay's `amountFormatted` for a native token, verbatim.
    expect(displayAmount('0.000043465998997394')).toBe('0.00004347')
  })

  it('drops the zeros toPrecision pads back on', () => {
    expect(displayAmount('1.5')).toBe('1.5')
    expect(displayAmount(2)).toBe('2')
  })

  /**
   * Padding is only ever after a decimal point: a four-significant-digit integer
   * keeps its REAL zeros, so 1230 must not render as 123 — an order of magnitude
   * off, in a figure the user is about to pay.
   */
  it('keeps the zeros that are part of the number', () => {
    expect(displayAmount(1230)).toBe('1230')
    expect(displayAmount(1000)).toBe('1000')
    expect(displayAmount(9990)).toBe('9990')
  })

  it('has nothing to show for a non-figure or a non-positive one', () => {
    expect(displayAmount('')).toBe('')
    expect(displayAmount('nonsense')).toBe('')
    expect(displayAmount(0)).toBe('')
    expect(displayAmount(-1)).toBe('')
  })

  /**
   * `toPrecision` reaches for exponential notation outside a narrow middle
   * band — at four significant digits, from 10000 up and below 1e-7 — and the
   * pay screen renders whatever comes back verbatim. "1.235e+4" is not a price
   * anyone can read, and next to a token symbol it invites reading the
   * exponent as part of the amount.
   */
  it('never falls back to exponential notation', () => {
    expect(displayAmount(12345)).toBe('12350')
    expect(displayAmount(123456789)).toBe('123500000')
    expect(displayAmount(0.0000000025)).toBe('0.0000000025')
    expect(displayAmount('0.000000000000000001')).toBe('0.000000000000000001')
  })
})

/** A wallet's balance: a figure from base units, and never more than it holds. */
describe('displayBalance', () => {
  const USDC_DECIMALS = 6

  it('shows an empty balance as 0', () => {
    expect(displayBalance(0n, USDC_DECIMALS)).toBe('0')
  })

  it('never rounds a balance up past what the wallet holds', () => {
    expect(displayBalance(10_839_999n, USDC_DECIMALS)).toBe('10.83')
  })
})

describe('displayUsd', () => {
  it('shows cents for ordinary figures', () => {
    expect(displayUsd(1.5852)).toBe('1.59')
    expect(displayUsd('0.17')).toBe('0.17')
    expect(displayUsd(7.048359592682033)).toBe('7.05')
  })

  /**
   * A small drive genuinely costs a fraction of a cent to extend, so cents
   * alone would render a real price as "0.00" — free, rather than cheap.
   */
  it('shows significant digits below a cent', () => {
    expect(displayUsd(0.0034)).toBe('0.0034')
    expect(displayUsd(0.00012)).toBe('0.00012')
    expect(displayUsd(0.0005)).toBe('0.0005')
  })

  /**
   * A rail whose source could not price the payment passes `''` rather than
   * inventing a figure — Relay's `currencyIn` is optional, so `relay.ts` does.
   * Formatted as '0.00' it would read as "~0.00 USD total" under a blank cost
   * line; empty is what every caller renders behind a truthiness test.
   */
  it('has nothing to show for a missing or non-positive figure', () => {
    expect(displayUsd('')).toBe('')
    expect(displayUsd('nonsense')).toBe('')
    expect(displayUsd(0)).toBe('')
    expect(displayUsd(-1)).toBe('')
  })

  /**
   * Two significant digits put `toPrecision`'s exponential threshold at a
   * hundredth of a cent — well inside the range a per-day drive cost lands in
   * — so "$1.0e-8" was a figure the cost line could genuinely reach.
   */
  it('spells a very small dollar figure out rather than exponentiating it', () => {
    expect(displayUsd(0.00000001)).toBe('0.00000001')
    expect(displayUsd(0.0000000025)).toBe('0.0000000025')
  })
})
