// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * The two paid drive operations, executed on-chain with the account's derived
 * batch-owner key: extend (lifespan top-up) and resize (compensating top-up
 * followed by a depth increase).
 *
 * Funding is a seam, not a step: the caller supplies `requestFunding`, which
 * either opens the payment flow or — on a dev chain with no source chain to
 * sign on — transfers from the chain's baked faucet. Whatever it does, it must
 * leave the owner address holding the requested funds; the runner re-checks
 * and proceeds.
 *
 * Resume is chain truth. Both runners re-read the batch before spending, so an
 * operation interrupted by a closed tab or a failed second transaction is
 * detected and continued rather than repeated.
 */
import { BatchId, type PrivateKey } from '@ethersphere/bee-js'
import type { PostageStamp } from '@snaha/swarm-id/internal'
import type { MultichainClient } from '@swarm-id/multichain'

import { strip0x } from '$lib/crypto/hex'
import { remainingLifespanSeconds } from '$lib/drives'
import { type OwnerFunds, postageChain } from '$lib/payment/chain'
import { fetchExistingBatchFromChain } from '$lib/payment/contract'
import { type DilutionSkipReason, planDeleteDilution } from '$lib/payment/delete-dilution'
import {
  BUCKET_DEPTH,
  CreatePendingError,
  GAS_BUDGET_XDAI_WEI,
  GAS_PER_TRANSACTION_XDAI_WEI,
  bundledCreate,
  bundledExtend,
  bundledResize,
  createOnChain,
  ensureBzzAllowance,
  fundingShortfall,
  increaseDepthOnChain,
  preflightExtend,
  preflightResize,
  readDilutionState,
  reconcileStampFromChain,
  topUpOnChain,
} from '$lib/payment/postage-onchain'
import {
  type NewStamp,
  type ResizePlan,
  derivePostageSigner,
  extendedStamp,
  resizePlan,
  stampAmountForSeconds,
  ttlSecondsFor,
} from '$lib/payment/purchase'
import type { Account } from '$lib/types'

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

/** Supplied by the caller: make the funds in `need` appear at `destination`. */
export type RequestFunding = (need: FundingNeed) => Promise<void>

/**
 * The user backed out of paying: what a `RequestFunding` rejects with when the
 * choice was deliberate. Typed so the dialogs can return to their form instead
 * of presenting a deliberate choice as a failure.
 */
export class PaymentCancelledError extends Error {
  constructor() {
    super('Payment cancelled.')
    this.name = 'PaymentCancelledError'
  }
}

/**
 * The last moment before money moves: run after the owner address is funded and
 * before the first spending transaction. Throwing here aborts the operation with
 * nothing spent.
 *
 * The seam exists because cancelling is otherwise invisible to a runner. The
 * pre-spend phase is all chain reads, and when residue from an abandoned attempt
 * already covers the operation there is no shortfall, so no payment screen opens
 * and no cancellation can surface through the funding seam — the run would spend
 * regardless. Callers pass a hook that throws once their attempt is superseded.
 */
export type BeforeSpend = () => void | Promise<void>

/**
 * Coarse progress states for the pending UI. `paying` covers the top-up
 * transaction in BOTH operations — during a resize it buys the larger size's
 * lifespan, so labelling it "extending" there would misdescribe what the user
 * asked for.
 */
export type OperationStep =
  | 'checking'
  | 'funding'
  | 'approving'
  | 'paying'
  | 'resizing'
  | 'recording'

export interface RunOptions {
  account: Account
  drive: PostageStamp
  requestFunding: RequestFunding
  beforeSpend?: BeforeSpend
  onStep?: (step: OperationStep) => void
}

/**
 * Bring the owner address up to the funds an operation needs, via the caller's
 * funding seam. No-op when residual balances already cover it. Gas is the
 * fixed budget unless the operation passes more.
 */
async function ensureFunded(
  destination: string,
  bzzNeeded: bigint,
  requestFunding: RequestFunding,
  onStep: ((step: OperationStep) => void) | undefined,
  client?: MultichainClient,
  xdaiNeeded: bigint = GAS_BUDGET_XDAI_WEI,
): Promise<void> {
  const chain = client ?? (await postageChain())
  const shortfall: OwnerFunds = await fundingShortfall(destination, bzzNeeded, chain, xdaiNeeded)
  if (shortfall.bzz === 0n && shortfall.xdai === 0n) {
    return
  }
  onStep?.('funding')
  await requestFunding({ destination, bzz: shortfall.bzz, xdaiNeeded })
  const remainingShortfall = await fundingShortfall(destination, bzzNeeded, chain, xdaiNeeded)
  if (remainingShortfall.bzz > 0n || remainingShortfall.xdai > 0n) {
    throw new Error('The payment did not deliver enough funds. You can retry to finish it.')
  }
}

export interface PurchaseOptions {
  account: Account
  /** Capacity, as a PostageStamp depth. */
  depth: number
  /** How long the drive should last, in seconds. */
  lifespanSeconds: number
  /** What to call the drive. */
  name: string
  /** A scratch drive (#862); absent for a regular one. */
  kind?: 'scratch'
  requestFunding: RequestFunding
  beforeSpend?: BeforeSpend
  onStep?: (step: OperationStep) => void
}

/**
 * Buy a drive: fund the signer, then create the batch it will own.
 *
 * It goes through the same funding seam as extend and resize.
 *
 * There is no throwaway creator wallet: the derived postage signer buys the
 * batch and is its owner, so nothing has to be handed across afterwards.
 *
 * @returns the new batch id, already recorded on the account.
 */
export async function runPurchase(options: PurchaseOptions): Promise<string> {
  const { account, depth, lifespanSeconds, name, kind, requestFunding, beforeSpend, onStep } =
    options
  const client = await postageChain()
  onStep?.('checking')

  const constraints = await client.getPostageWriteConstraints()
  if (constraints.paused) {
    throw new Error("Swarm's payment contract is temporarily paused. Try again later.")
  }
  const { signerKey, destination } = await derivePostageSigner(account.derivationKey)

  // The contract refuses anything under ~24h of storage, so a short lifespan
  // must be raised rather than sent to a certain revert.
  const requested = stampAmountForSeconds(constraints.lastPrice, lifespanSeconds)
  const amountPerChunk =
    requested < constraints.minimumInitialBalancePerChunk
      ? constraints.minimumInitialBalancePerChunk
      : requested
  const bzzNeeded = amountPerChunk << BigInt(depth)
  const purchased = {
    account,
    signerKey,
    name,
    kind,
    depth,
    amountPerChunk,
    lastPrice: constraints.lastPrice,
    onStep,
  }

  await ensureFunded(destination, bzzNeeded, requestFunding, onStep, client)
  await beforeSpend?.()

  onStep?.('paying')
  try {
    const batchId = await bundledCreate(signerKey, amountPerChunk, depth, bzzNeeded, client)
    if (!batchId) {
      // No delegate on this chain: approve, then create, as two transactions.
      onStep?.('approving')
      await ensureBzzAllowance(signerKey, bzzNeeded, client)
      onStep?.('paying')
      const created = await createOnChain(signerKey, amountPerChunk, depth, client)
      return await recordPurchase({ ...purchased, batchId: created })
    }
    return await recordPurchase({ ...purchased, batchId })
  } catch (caught) {
    if (!(caught instanceof CreatePendingError)) {
      throw caught
    }
    // The batch is bought and named; only its confirmation is missing. Record
    // it BEFORE the error surfaces — the id exists nowhere else, so letting it
    // go means the next Try again buys a second drive with the first one's
    // money still spent. The chain-truth reconcile on the next open corrects
    // whatever the projection got wrong.
    await recordPurchase({ ...purchased, batchId: caught.batchId })
    throw caught
  }
}

/** What the record step needs, whether the chain describes the batch or not. */
interface PurchaseRecord {
  account: Account
  signerKey: PrivateKey
  batchId: string
  name: string
  kind: 'scratch' | undefined
  /** The parameters the batch was bought with, for the projection below. */
  depth: number
  amountPerChunk: bigint
  lastPrice: bigint
  onStep: ((step: OperationStep) => void) | undefined
}

/**
 * Attach the new batch to the account: chain truth where the chain will describe
 * it, a projection of what was just bought where it will not.
 *
 * A failed read-back must not fail the purchase: a replica lagging the
 * createBatch that just confirmed answers "no such batch", and nothing else
 * persists the batch id. Record what the spend bought, as the extend and resize
 * paths do when their reconcile fails, and let the next successful read correct
 * it.
 */
async function recordPurchase(record: PurchaseRecord): Promise<string> {
  const { account, signerKey, batchId, name, kind, onStep } = record
  onStep?.('recording')
  const stamp = await fetchExistingBatchFromChain(batchId, signerKey, name).catch(() => undefined)
  // The chain knows nothing of the kind: it is the account's, fixed here.
  account.addStamp({ ...(stamp ?? projectedStamp(record)), ...(kind ? { kind } : {}) })
  return batchId
}

/**
 * The batch as it was just bought, for a chain that cannot yet describe it.
 * The bucket depth and the mutable flag are the ones the create call used, and
 * the lifespan is what the funded per-chunk balance buys at the current price.
 */
function projectedStamp(record: PurchaseRecord): NewStamp {
  return {
    batchID: new BatchId(strip0x(record.batchId)),
    name: record.name,
    signerKey: record.signerKey,
    depth: record.depth,
    bucketDepth: BUCKET_DEPTH,
    amount: record.amountPerChunk,
    // Not knowable without the read-back. `0` means unknown: the proxy then
    // holds the fresh drive back by time from when it was recorded (#924).
    blockNumber: 0,
    immutableFlag: false,
    utilization: 0,
    usable: true,
    exists: true,
    batchTTL: ttlSecondsFor(record.amountPerChunk, record.lastPrice),
  }
}

export interface ExtendOptions extends RunOptions {
  addedSeconds: number
}

/**
 * Extend a drive's lifespan: approve, then top up the batch.
 *
 * Everything from `beforeSpend` on is a spend whose record must land even if
 * the dialog closed — callers keep this call outside their attempt guard, pass
 * the checkpoint as their cancel seam, and gate only their UI epilogue on
 * `attempt.current`.
 */
export async function runExtend(options: ExtendOptions): Promise<void> {
  const { account, drive, addedSeconds, requestFunding, beforeSpend, onStep } = options
  const client = await postageChain()
  onStep?.('checking')

  if (!account.hasLiveStamp(drive.batchID)) {
    throw new Error('This drive was removed in the meantime.')
  }
  const { batch, constraints } = await preflightExtend(drive, client)
  const { signerKey, destination } = await derivePostageSigner(account.derivationKey)

  const topUpAmount = stampAmountForSeconds(constraints.lastPrice, addedSeconds)
  // The chain's depth, never the record's: `topUp` pulls `amountPerChunk <<
  // depth` as the CONTRACT knows it, so a record lagging a resize (19 against a
  // chain 20) would fund and approve half of what the transaction takes, and
  // every retry would collect a payment and then revert.
  const bzzNeeded = topUpAmount << BigInt(batch.depth)
  await ensureFunded(destination, bzzNeeded, requestFunding, onStep, client)
  await beforeSpend?.()

  onStep?.('paying')
  // One atomic transaction where the chain supports it; otherwise the same two
  // operations in sequence, with an approval left standing in between.
  if (!(await bundledExtend(signerKey, drive, topUpAmount, bzzNeeded, client))) {
    onStep?.('approving')
    await ensureBzzAllowance(signerKey, bzzNeeded, client)
    onStep?.('paying')
    await topUpOnChain(signerKey, drive, topUpAmount, client)
  }

  onStep?.('recording')
  const reconciled = await reconcileStampFromChain(account, drive, client)
  if (!reconciled) {
    // Chain read failed after a confirmed spend — record the projection so the
    // UI never shows the pre-payment state. From the AGED remainder, not the
    // stored snapshot: `updateStamp` re-anchors the TTL's measurement instant to
    // now, so a snapshot patch would resurrect the time already elapsed.
    account.updateStamp(
      drive.batchID,
      extendedStamp(drive, addedSeconds, topUpAmount, remainingLifespanSeconds(drive)),
    )
  }
}

export interface ResizeOptions extends RunOptions {
  newDepth: number
  keepLifespan: boolean
}

/**
 * The depth increase failed after everything payable had already landed.
 *
 * Raised only on the unbundled path, and only once the compensating top-up has
 * landed: the drive is bigger-lifespan, not smaller-anything, so the dialog
 * must not present it as a loss. The retry is not free, though — `resizePlan`
 * re-derives from the live balance the top-up has just raised — which is what
 * the message says. A resize that lets the lifespan shorten pays nothing and
 * fails with a plain error instead.
 */
export class SizeIncreasePendingError extends Error {
  constructor(cause: unknown) {
    super(
      'Your payment went through and the drive’s lifespan is longer, but the size increase did not finish. Trying again will re-price the change against the drive’s new, longer lifespan, so it will cost again — the drive itself is not damaged.',
      { cause },
    )
    this.name = 'SizeIncreasePendingError'
  }
}

/**
 * Grow a drive: compensating top-up FIRST, then the depth increase — the order
 * the contract requires (it checks the post-dilution balance against its
 * minimum before any compensation).
 *
 * Where the chain has the 7702 delegate — which includes Gnosis mainnet — this
 * runs as ONE transaction and there is no partial state to reach.
 *
 * On the unbundled fallback there is: the payment landed and the lifespan grew,
 * only the depth increase is pending. Nothing shrank, so nothing is damaged —
 * but a retry is NOT free. `resizePlan` is re-derived from the LIVE remaining
 * balance, which the top-up has just raised, so keep-lifespan asks for a second
 * top-up sized against the grown figure. Resuming instead would need the target
 * depth persisted on the record: chain state cannot tell a batch topped up for a
 * pending resize from one that always held that balance. See
 * docs/Drive-Payment-Flow.md, "Resize partial failure".
 */
export async function runResize(options: ResizeOptions): Promise<void> {
  const { account, drive, newDepth, keepLifespan, requestFunding, beforeSpend, onStep } = options
  const client = await postageChain()
  onStep?.('checking')

  if (!account.hasLiveStamp(drive.batchID)) {
    throw new Error('This drive was removed in the meantime.')
  }
  const { signerKey, destination } = await derivePostageSigner(account.derivationKey)
  const preflight = await preflightResize(drive, signerKey, newDepth, client)

  if (preflight.alreadyResized) {
    // The increase landed in a session we lost; record chain truth and finish.
    onStep?.('recording')
    if (!(await reconcileStampFromChain(account, drive, client))) {
      // A failed re-read would otherwise leave the pre-resize record under a
      // success screen. The preflight already read chain truth: use that.
      account.updateStamp(drive.batchID, {
        depth: preflight.batch.depth,
        amount: preflight.remaining,
        batchTTL: ttlSecondsFor(preflight.remaining, preflight.constraints.lastPrice),
      })
    }
    return
  }

  const plan = resizePlan(
    preflight.batch.depth,
    newDepth,
    keepLifespan,
    preflight.remaining,
    preflight.constraints.minimumInitialBalancePerChunk,
    preflight.constraints.lastPrice,
  )

  const bzzNeeded = plan.topUpAmount << BigInt(preflight.batch.depth)
  // Unconditionally: a resize that drops the lifespan needs no BZZ, but it
  // still needs gas, and the owner address may hold none. `fundingShortfall`
  // already reports a gas-only need, and the payment screens already price one.
  await ensureFunded(destination, bzzNeeded, requestFunding, onStep, client)
  await beforeSpend?.()

  // Bundled, there is no seam to fail at: top-up and depth increase land
  // together or not at all, so the partial state below cannot arise.
  onStep?.('paying')
  const bundled = await bundledResize(
    signerKey,
    drive,
    plan.topUpAmount,
    bzzNeeded,
    newDepth,
    client,
  )

  if (!bundled) {
    if (plan.topUpAmount > 0n) {
      onStep?.('approving')
      await ensureBzzAllowance(signerKey, bzzNeeded, client)
      onStep?.('paying')
      await topUpOnChain(signerKey, drive, plan.topUpAmount, client)
      // The money is on-chain: record the grown lifespan before attempting the
      // increase, so a failure here leaves an accurate record.
      account.updateStamp(drive.batchID, plan.afterTopUp)
    }

    onStep?.('resizing')
    try {
      await increaseDepthOnChain(signerKey, drive, newDepth, client)
    } catch (caught) {
      // Only reachable on the unbundled path, and it is two different failures.
      // With a top-up behind it the drive is intact but longer-lived, and a
      // retry re-prices against that and charges again — which is what
      // `SizeIncreasePendingError` says, in a neutral tone, because nothing was
      // lost (#392; docs/Drive-Payment-Flow.md, "Resize partial failure"). With no top-up — a resize that lets the lifespan
      // shorten — nothing was paid and nothing grew, so saying so would tell
      // the user their money went somewhere it did not.
      if (plan.topUpAmount === 0n) {
        throw new Error(
          'The size increase did not go through. Nothing was charged for it, so trying again is free.',
          { cause: caught },
        )
      }
      throw new SizeIncreasePendingError(caught)
    }
  }

  onStep?.('recording')
  const reconciled = await reconcileStampFromChain(account, drive, client)
  if (!reconciled) {
    account.updateStamp(drive.batchID, plan.afterDilute)
  }
}

/** Progress through a deletion's dilutions, for the pending screen. */
export type DilutionProgress =
  | { step: 'checking' | 'funding' }
  | { step: 'diluting'; drive: PostageStamp; index: number; total: number }

/** What became of one drive. `unsent`: it was planned, but never funded. */
export type DriveDilution =
  | { drive: PostageStamp; outcome: 'diluted'; targetDepth: number }
  | { drive: PostageStamp; outcome: 'skipped'; reason: DilutionSkipReason }
  | { drive: PostageStamp; outcome: 'unsent' }
  | { drive: PostageStamp; outcome: 'failed'; error: unknown }

/**
 * How the dilutions went as a whole:
 * - `complete`: every drive planned for dilution was diluted;
 * - `unfunded`: the user declined to pay for the gas, so no transaction was
 *   sent;
 * - `failed`: at least one transaction failed. The others were still sent, and
 *   a retry plans the diluted ones as `expires-soon`.
 */
export interface DeleteDilutionResult {
  status: 'complete' | 'unfunded' | 'failed'
  drives: DriveDilution[]
}

export interface DeleteDilutionOptions {
  account: Account
  /**
   * The account's postage signer, derived by the caller before anything is
   * torn down: it is the owner `increaseDepth` requires, and the key the user
   * is handed when the drives cannot be diluted.
   */
  signerKey: PrivateKey
  /** Batch ids (hex) of the drives the user chose to keep. */
  keep: ReadonlySet<string>
  requestFunding: RequestFunding
  beforeSpend?: BeforeSpend
  onProgress?: (progress: DilutionProgress) => void
}

/**
 * Dilute an account's drives before it is deleted, so each one it owns
 * lapses within a day or two instead of running out its lifespan
 * (`planDeleteDilution` says how far, and which are left alone).
 *
 * Every drive is planned from chain truth first, and gas for ALL the planned
 * transactions is checked and funded once: a payment screen per drive would be
 * N interruptions for one decision. A dilution moves no BZZ, so the need is gas
 * alone.
 *
 * A declined payment is a result, not an error — no transaction was sent, and
 * the caller decides whether the deletion goes ahead without diluting. Only the
 * user's own decline counts: a payment that failed, may still be in flight, or
 * delivered short throws like any other failure, so a retry can finish it. A
 * failed transaction does not stop the others; it is reported per drive. Like
 * the other runners, everything after `beforeSpend` is a spend whose record
 * must land, so callers keep this call outside their attempt guard.
 *
 * @throws when the chain cannot be read, the contract is paused or the funding
 *   failed, with nothing sent; and whatever `beforeSpend` throws.
 */
export async function runDeleteDilution(
  options: DeleteDilutionOptions,
): Promise<DeleteDilutionResult> {
  const { account, signerKey, keep, requestFunding, beforeSpend, onProgress } = options
  const client = await postageChain()
  onProgress?.({ step: 'checking' })

  const constraints = await client.getPostageWriteConstraints()
  if (constraints.paused) {
    throw new Error("Swarm's payment contract is temporarily paused. Try again later.")
  }
  const signerAddress = signerKey.publicKey().address().toChecksum()
  const planned = await Promise.all(
    account.stamps.map(async (drive) => {
      const kept = keep.has(drive.batchID.toHex())
      // A kept drive is never touched, so it is not read either.
      const chain = kept ? undefined : await readDilutionState(drive, client)
      return {
        drive,
        chain,
        plan: planDeleteDilution({
          chain,
          signerAddress,
          minimumBalancePerChunk: constraints.minimumInitialBalancePerChunk,
          lastPrice: constraints.lastPrice,
          keep: kept,
        }),
      }
    }),
  )

  const drives: DriveDilution[] = []
  const toDilute: { drive: PostageStamp; targetDepth: number; remaining: bigint; from: number }[] =
    []
  for (const { drive, chain, plan } of planned) {
    if ('skip' in plan) {
      drives.push({ drive, outcome: 'skipped', reason: plan.skip })
    } else if (chain) {
      toDilute.push({
        drive,
        targetDepth: plan.targetDepth,
        remaining: chain.remaining,
        from: chain.depth,
      })
    }
  }
  if (toDilute.length === 0) {
    return { status: 'complete', drives }
  }

  const perTransaction = BigInt(toDilute.length) * GAS_PER_TRANSACTION_XDAI_WEI
  const xdaiNeeded = perTransaction > GAS_BUDGET_XDAI_WEI ? perTransaction : GAS_BUDGET_XDAI_WEI
  try {
    await ensureFunded(
      signerAddress,
      0n,
      requestFunding,
      () => onProgress?.({ step: 'funding' }),
      client,
      xdaiNeeded,
    )
  } catch (error) {
    if (!(error instanceof PaymentCancelledError)) {
      throw error
    }
    for (const { drive } of toDilute) {
      drives.push({ drive, outcome: 'unsent' })
    }
    return { status: 'unfunded', drives }
  }
  await beforeSpend?.()

  let failed = false
  for (const [index, { drive, targetDepth, remaining, from }] of toDilute.entries()) {
    onProgress?.({ step: 'diluting', drive, index, total: toDilute.length })
    try {
      await increaseDepthOnChain(signerKey, drive, targetDepth, client)
    } catch (error) {
      failed = true
      drives.push({ drive, outcome: 'failed', error })
      continue
    }
    if (!(await reconcileStampFromChain(account, drive, client))) {
      // The increase is confirmed; the re-read is what failed. Record what the
      // plan predicted so the record a failed publish leaves behind is not the
      // pre-dilution one.
      const left = remaining >> BigInt(targetDepth - from)
      account.updateStamp(drive.batchID, {
        depth: targetDepth,
        amount: left,
        batchTTL: ttlSecondsFor(left, constraints.lastPrice),
      })
    }
    drives.push({ drive, outcome: 'diluted', targetDepth })
  }
  return { status: failed ? 'failed' : 'complete', drives }
}

/**
 * The drive's depth as the CHAIN has it, for the forms that price a change
 * before it is committed.
 *
 * The stored record lags a resize that landed in a session we lost, and every
 * figure on those forms is a per-chunk amount `<< depth` — so an estimate taken
 * from the record is out by a factor of two for each step it missed, and the
 * size dropdown offers a size the drive already is. Read once when the dialog
 * opens: only the depth has to be live, the per-chunk amount re-derives locally.
 *
 * A record the chain has moved past is also trued up right here, from the
 * preflight already in hand — this is the "reconciles on dialog open" the
 * interrupted-resize recovery relies on. The size list starts at the drive's
 * real size, so there is no stale option left to re-run the landed resize
 * through; the record catching up IS the resumption. A top-up moves the chain
 * past the record too, without touching the depth: the card shop extends the
 * batch server-side, and a popup closed before it could say so leaves the
 * record on the old lifespan. The remaining balance only ever falls between
 * reads, so one above the record's can only be a top-up this dialog missed.
 *
 * @returns undefined when the chain cannot answer, leaving the caller with the
 *   record it had before.
 */
export async function reconciledChainDepth(
  account: Account,
  drive: PostageStamp,
): Promise<number | undefined> {
  try {
    const client = await postageChain()
    const preflight = await preflightExtend(drive, client)
    const moved = preflight.batch.depth !== drive.depth || preflight.remaining > drive.amount
    if (moved && account.hasLiveStamp(drive.batchID)) {
      account.updateStamp(drive.batchID, {
        depth: preflight.batch.depth,
        amount: preflight.remaining,
        batchTTL: ttlSecondsFor(preflight.remaining, preflight.constraints.lastPrice),
      })
    }
    return preflight.batch.depth
  } catch {
    return undefined
  }
}

/**
 * The resize plan for a drive as the chain sees it right now — used by the
 * dialog to price the operation before the user commits. Returns `undefined`
 * when the chain can't be read (the dialog then shows no estimate).
 */
export async function previewResize(
  drive: PostageStamp,
  newDepth: number,
  keepLifespan: boolean,
): Promise<{ plan: ResizePlan; currentDepth: number } | undefined> {
  try {
    const client = await postageChain()
    const preflight = await preflightExtend(drive, client)
    return {
      plan: resizePlan(
        preflight.batch.depth,
        newDepth,
        keepLifespan,
        preflight.remaining,
        preflight.constraints.minimumInitialBalancePerChunk,
        preflight.constraints.lastPrice,
      ),
      currentDepth: preflight.batch.depth,
    }
  } catch {
    return undefined
  }
}
