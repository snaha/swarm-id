// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * The settlement half of the funding seam: what the settlement is
 * told, and what a cancel does to a request the user cannot call back.
 */
import type { SwapInput } from '@swarm-id/multichain'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Account } from '$lib/types'

import { type OperationNeed, PaymentCancelledError } from './drive-operation'
import {
  type FundingRequester,
  UseCardError,
  UseWidgetError,
  createFundingRequester,
} from './funding-request.svelte'

const settleFunding = vi.fn<
  (key: string, need: OperationNeed, paidWith: SwapInput) => Promise<void>
>(() => Promise.resolve())

vi.mock('$lib/payment/funding', () => ({
  settleFunding: (key: string, need: OperationNeed, paidWith: SwapInput) =>
    settleFunding(key, need, paidWith),
}))

const need = { destination: '0xowner', bzz: 5n, bzzNeeded: 7n, xdaiNeeded: 0n }
const account = () => ({ derivationKey: 'aa' }) as unknown as Account

describe('createFundingRequester', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('surfaces the need as one pending payment, unpriced', async () => {
    // No quote here: the screens open on the method chooser, whose default
    // method needs none, and the built-in path prices itself when chosen.
    const requester = createFundingRequester(account)
    void requester.request(need)
    await vi.waitFor(() => expect(requester.pending).toBeDefined())
    expect(requester.pending).toBe(need)
  })

  it('settles the need it raised, with the asset the payment was made in', async () => {
    const requester = createFundingRequester(account)
    const running = requester.request(need)
    await vi.waitFor(() => expect(requester.pending).toBeDefined())

    requester.resolve('usdc')
    await running
    expect(settleFunding).toHaveBeenCalledWith('aa', need, 'usdc')
    expect(requester.pending).toBeUndefined()
  })

  it('fails the request as cancelled when the user backs out', async () => {
    const requester = createFundingRequester(account)
    const running = requester.request(need)
    await vi.waitFor(() => expect(requester.pending).toBeDefined())

    requester.cancel()
    await expect(running).rejects.toBeInstanceOf(PaymentCancelledError)
    expect(settleFunding).not.toHaveBeenCalled()
  })

  it('keeps a request alive when the cancel came with a payment in flight', async () => {
    // The wallet is holding a signature that cannot be withdrawn. Rejecting
    // here would drop the settlement on the floor: the user approves, the money
    // leaves, and nothing is swapped or recorded.
    const requester = createFundingRequester(account)
    const running = requester.request(need)
    await vi.waitFor(() => expect(requester.pending).toBeDefined())

    requester.cancel({ reason: 'payment-in-flight' })
    expect(requester.pending).toBeUndefined()
    requester.resolve('xdai')
    await running
    expect(settleFunding).toHaveBeenCalledWith('aa', need, 'xdai')
  })

  /**
   * A plain cancel cannot stop a payment already with the wallet either — and
   * the closed drive dialog and the unmounted component that send one are no
   * more able to call it back than the Cancel button is. Disarming the
   * settlement here would drop the approval that follows.
   */
  it('leaves an in-flight settlement armed through a later plain cancel', async () => {
    const requester = createFundingRequester(account)
    const running = requester.request(need)
    await vi.waitFor(() => expect(requester.pending).toBeDefined())

    requester.cancel({ reason: 'payment-in-flight' })
    requester.cancel()
    requester.resolve('xdai')
    await running
    expect(settleFunding).toHaveBeenCalledWith('aa', need, 'xdai')
  })

  /**
   * What the add-drive dialog hides its Cancel on. Dismissing the payment
   * screens with a signature already at the wallet drops the user back on the
   * pending screen; a Cancel there supersedes the attempt, the payment lands
   * anyway, and the operation dies at `beforeSpend` with the money swapped and
   * no drive to show for it.
   */
  it('stays armed once a payment has been raised, through a dismissal and its settlement', async () => {
    const requester = createFundingRequester(account)
    expect(requester.armed).toBe(false)

    const running = requester.request(need)
    await vi.waitFor(() => expect(requester.pending).toBeDefined())
    expect(requester.armed).toBe(true)

    requester.cancel({ reason: 'payment-in-flight' })
    requester.cancel()
    expect(requester.armed).toBe(true)

    // And past the settlement: the money is spent, so cancelling the rest of
    // the operation is no cheaper than it was a moment ago.
    requester.resolve('xdai')
    await running
    expect(requester.armed).toBe(true)
  })

  it('disarms when the request is let go, whichever way', async () => {
    for (const letGo of [
      (requester: FundingRequester) => requester.cancel(),
      (requester: FundingRequester) => requester.cancel({ reason: 'wallet-rejected' }),
      (requester: FundingRequester) => requester.cancel({ reason: 'use-widget' }),
      (requester: FundingRequester) => requester.cancel({ reason: 'use-card' }),
      (requester: FundingRequester) =>
        requester.cancel({ reason: 'payment-unconfirmed', error: new Error('unconfirmed') }),
    ]) {
      const requester = createFundingRequester(account)
      const running = requester.request(need)
      await vi.waitFor(() => expect(requester.pending).toBeDefined())

      letGo(requester)
      await expect(running).rejects.toBeInstanceOf(Error)
      expect(requester.armed).toBe(false)
    }
  })

  it('ends the operation when the in-flight payment came back a wallet rejection', async () => {
    // Nothing was sent, so nothing will ever settle this — and the drive dialog
    // returns to its form rather than reporting a failure the user chose.
    const requester = createFundingRequester(account)
    const running = requester.request(need)
    await vi.waitFor(() => expect(requester.pending).toBeDefined())

    requester.cancel({ reason: 'payment-in-flight' })
    requester.cancel({ reason: 'wallet-rejected' })
    await expect(running).rejects.toBeInstanceOf(PaymentCancelledError)
    expect(settleFunding).not.toHaveBeenCalled()
  })

  /**
   * A broadcast transfer whose confirmation timed out is not a cancel: the
   * money may be landing. Failing with the rail's own words is what puts the
   * drive dialog on its error screen, whose retry re-prices — and a re-price
   * absorbs whatever arrived instead of charging for it twice.
   */
  it('fails the request with the rail’s words when the payment went unconfirmed', async () => {
    const requester = createFundingRequester(account)
    const running = requester.request(need)
    await vi.waitFor(() => expect(requester.pending).toBeDefined())

    const unconfirmed = new Error('The payment was sent but not confirmed in time.')
    requester.cancel({ reason: 'payment-in-flight' })
    requester.cancel({ reason: 'payment-unconfirmed', error: unconfirmed })
    await expect(running).rejects.toBe(unconfirmed)
    expect(settleFunding).not.toHaveBeenCalled()
  })

  /**
   * Choosing the widget abandons the engine operation — nothing is signed
   * at the method screen — but it is not a cancel: the add-drive dialog is
   * expected to open the widget on the back of it, and reading it as a cancel
   * would drop the user on a form with no popup and no explanation.
   */
  it('fails the request with its own type when the widget is chosen', async () => {
    const requester = createFundingRequester(account)
    const running = requester.request(need)
    await vi.waitFor(() => expect(requester.pending).toBeDefined())

    requester.cancel({ reason: 'use-widget' })
    await expect(running).rejects.toBeInstanceOf(UseWidgetError)
    expect(requester.pending).toBeUndefined()
    expect(settleFunding).not.toHaveBeenCalled()
  })

  // The extend dialog opens the card shop's popup on exactly this type; any
  // other rejection lands on its error screen with no popup.
  it('fails the request with its own type when the card is chosen', async () => {
    const requester = createFundingRequester(account)
    const running = requester.request(need)
    await vi.waitFor(() => expect(requester.pending).toBeDefined())

    requester.cancel({ reason: 'use-card' })
    await expect(running).rejects.toBeInstanceOf(UseCardError)
    expect(requester.pending).toBeUndefined()
    expect(settleFunding).not.toHaveBeenCalled()
  })
})
