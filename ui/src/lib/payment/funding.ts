// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * Turning what a payment left at the batch-owner address into the BZZ the
 * operation needs, with the owner key.
 *
 * The wallet app takes the payment and reports that it arrived. That report
 * only says when to look: what is swapped, and how much, comes from the owner
 * address's own balances on Gnosis, read here.
 */
import { TimeoutError, withTimeout } from '@snaha/swarm-id'
import { sleep } from '@snaha/swarm-id/internal'
import type { MultichainClient, SwapInput, SwappableInput } from '@swarm-id/multichain'
import { gnosisMainnetSettings } from '@swarm-id/multichain'

import { prefix0x } from '$lib/crypto/hex'
import { ownerFunds, postageChain } from '$lib/payment/chain'
import type { OperationNeed } from '$lib/payment/drive-operation'
import { GAS_BUDGET_XDAI_WEI, SWAP_GAS_XDAI_WEI, withSwapBuffer } from '$lib/payment/funding-quote'
import { derivePostageSigner } from '$lib/payment/purchase'

const SWAP_TIMEOUT_MS = 120_000

/** How long a payment reported as arrived has to show up: the node read here can
 * lag the one the payment was confirmed on. */
const ARRIVAL_TIMEOUT_MS = 60_000
const ARRIVAL_POLL_MS = 2_000

const NOT_ARRIVED =
  'The payment has not arrived at the drive’s address yet. It may still land — try again to check, and you will not be charged for it twice.'

/** What to turn into BZZ, from what the owner address holds. */
export interface Swap {
  input: SwappableInput
  amount: bigint
}

const SWAPPABLE: readonly SwappableInput[] = ['xdai', 'wxdai', 'usdc']

/** What the owner address holds of `input` that a swap may spend. */
function spendable(
  input: SwappableInput,
  owner: `0x${string}`,
  xdai: bigint,
  client: MultichainClient,
): Promise<bigint> {
  if (input !== 'xdai') {
    const { wxdai, usdc } = gnosisMainnetSettings().addresses
    return client.getTokenBalance(input === 'usdc' ? usdc : wxdai, owner)
  }
  const reserved = GAS_BUDGET_XDAI_WEI + SWAP_GAS_XDAI_WEI
  return Promise.resolve(xdai > reserved ? xdai - reserved : 0n)
}

/**
 * What the owner address's balances allow right now: the swap that covers the
 * missing BZZ, `'none'` when there is nothing to swap, or undefined while the
 * money is not there.
 *
 * An asset has to cover the unbuffered price. The swap spends up to the buffered
 * one, as the payment was sized for.
 */
export async function planSettlement(
  need: OperationNeed,
  paidWith: SwapInput,
  client: MultichainClient,
): Promise<Swap | 'none' | undefined> {
  const { xdai, bzz } = await ownerFunds(need.destination, client)
  if (bzz >= need.bzzNeeded) {
    return xdai >= GAS_BUDGET_XDAI_WEI ? 'none' : undefined
  }
  if (xdai < GAS_BUDGET_XDAI_WEI + SWAP_GAS_XDAI_WEI) {
    return undefined
  }
  const missing = need.bzzNeeded - bzz
  const owner = prefix0x(need.destination) as `0x${string}`
  // The reported asset first, and the rest because the report may be wrong.
  const candidates = [...SWAPPABLE].sort((a, b) => Number(b === paidWith) - Number(a === paidWith))
  for (const input of candidates) {
    const held = await spendable(input, owner, xdai, client)
    if (held === 0n) {
      continue
    }
    const price = await client.quoteTokenInForBzzOut(missing, input)
    if (held >= price) {
      const buffered = withSwapBuffer(price)
      return { input, amount: held < buffered ? held : buffered }
    }
  }
  return undefined
}

async function awaitArrival(
  need: OperationNeed,
  paidWith: SwapInput,
  client: MultichainClient,
): Promise<Swap | 'none'> {
  const deadline = Date.now() + ARRIVAL_TIMEOUT_MS
  for (;;) {
    const planned = await planSettlement(need, paidWith, client)
    if (planned) {
      return planned
    }
    if (Date.now() >= deadline) {
      throw new TimeoutError(NOT_ARRIVED)
    }
    await sleep(ARRIVAL_POLL_MS)
  }
}

/**
 * Wait for the payment to show on Gnosis, then swap it to the BZZ the operation
 * needs. Signed by the owner key; nothing is swapped where the BZZ is already
 * there or was never needed.
 *
 * @param paidWith the asset the wallet app says arrived, tried first.
 * @throws {TimeoutError} when the owner address does not hold enough.
 */
export async function settleFunding(
  derivationKey: string,
  need: OperationNeed,
  paidWith: SwapInput,
): Promise<void> {
  const client = await postageChain()
  const swap = await awaitArrival(need, paidWith, client)
  if (swap === 'none') {
    return
  }
  const { signerKey, destination } = await derivePostageSigner(derivationKey)
  const originPrivateKey = prefix0x(signerKey.toHex()) as `0x${string}`
  const recipient = prefix0x(destination) as `0x${string}`
  const hash =
    swap.input === 'xdai'
      ? await client.swapXdaiToBzz({ originPrivateKey, amountXdai: swap.amount, recipient })
      : await client.swapTokenToBzz({
          originPrivateKey,
          input: swap.input,
          amount: swap.amount,
          recipient,
        })
  await withTimeout(
    client.waitForTransactionSuccess(hash),
    SWAP_TIMEOUT_MS,
    'The BZZ swap was not confirmed in time.',
  )
}
