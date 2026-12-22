// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * Postage operations as ONE atomic transaction, via EIP-7702.
 *
 * Extend is approve + topUp; resize is approve + topUp + increaseDepth. Sent
 * separately, each boundary is a place the flow can stop half-done — the
 * reachable partial state the resize dialog has to explain and recover from.
 * Bundled, there is no boundary: the whole thing lands or none of it does.
 *
 * The owner EOA authorises a delegate (`settings.addresses.eip7702Delegate`)
 * and the transaction is sent from the EOA **to itself**, so inside the batch
 * `msg.sender` is still the owner. That matters beyond convenience: `topUp`
 * pulls BZZ from `msg.sender`, and `increaseDepth` is owner-only, so nothing
 * else could stand in.
 *
 * ORDER IS LOAD-BEARING, and atomicity does not rescue it. `increaseDepth`
 * checks the post-dilution per-chunk balance against the contract's minimum
 * BEFORE any compensation, so a bundle that dilutes before topping up reverts
 * exactly as the sequential version did — verified on chain, not assumed.
 */

import { sleepMillis } from "./poll"
import { RollingValueProvider } from "./rolling-value-provider"
import {
  BaseError,
  ExecutionRevertedError,
  encodeFunctionData,
  keccak256,
} from "viem"
import type { SignedAuthorization } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { ACCOUNT_7702_ABI, ERC20_ABI, POSTAGE_STAMP_ABI } from "./abi"
import { jsonRpc } from "./fetch"
import { withGasMargin } from "./gas"
import {
  getGasPrice,
  getMaxPriorityFeePerGas,
  getNativeBalance,
  getTransactionCount,
  getTransactionReceipt,
} from "./rpc"
import type { CreateBatchResult } from "./postage-write"
import type { MultichainSettings } from "./settings"
import { publicClientFor, walletClientFor } from "./chain"
import { TransactionAlreadyKnownError, withFeeTooLowRetry } from "./write-retry"
import { bundleFeeFields } from "./fees"
import type { FeeFields } from "./fees"

/** One call inside the bundle. */
interface BundledCall {
  target: `0x${string}`
  value: bigint
  data: `0x${string}`
}

/**
 * Fallback cap for a node that cannot estimate a type-4 transaction. Measured
 * at ~420k for the full resize bundle on a real batch, but every PostageStamp
 * write first sweeps expired batches, and on a backlogged dev chain that put
 * `createBatch` at 1.37M — so the estimate in `bundleGas` is the primary path
 * and this only stands in where the RPC cannot provide one.
 */
const BUNDLE_GAS = 1_200_000n

/**
 * Gas on top of the margined estimate for PostageStamp's ordered tree of batch
 * balances, whose cost depends on what is mined first. An insert next to a
 * batch with the very same balance (a purchase of the same length in the same
 * block) only adds a key; anywhere else it adds a node and may rebalance the
 * tree. Measured on Gnosis, the second costs up to 260k more for `createBatch`
 * and 210k more for `topUp`, whatever the size of the estimate, so a
 * percentage alone does not cover it.
 */
const TREE_HEADROOM_GAS = 300_000n

/**
 * The margined estimate plus {@link TREE_HEADROOM_GAS}, the headroom cut to
 * what `balance` can back: a node admits a transaction only if the sender holds
 * `gas × maxFeePerGas`, and the owner address keeps a small fixed amount of
 * xDAI for gas (#723). The margined estimate itself is never cut.
 */
export function bundleGasLimit(
  estimate: bigint,
  balance: bigint,
  maxFeePerGas: bigint,
): bigint {
  const margined = withGasMargin(estimate)
  const wanted = margined + TREE_HEADROOM_GAS
  const affordable = balance / maxFeePerGas
  if (affordable >= wanted) {
    return wanted
  }
  return affordable > margined ? affordable : margined
}

/**
 * Estimate with {@link bundleGasLimit}'s headroom, falling back to the fixed cap
 * when the RPC cannot estimate a transaction with an `authorizationList` —
 * type-4 `eth_estimateGas` support is uneven across Gnosis RPCs. A simulated
 * REVERT is not that: it is the real failure, surfaced before anything is sent.
 *
 * Simulated at the transaction's own `nonce` against the PENDING state: the
 * authorization is signed for `nonce + 1`, and a simulation at `latest` with a
 * transaction in flight would skip it — a 7702 nonce mismatch is a skip, not a
 * revert — run the self-call against a bare EOA, and answer with a limit the
 * real transaction then exhausts.
 */
async function bundleGas(
  from: `0x${string}`,
  data: `0x${string}`,
  nonce: number,
  authorization: SignedAuthorization,
  maxFeePerGas: bigint,
  settings: MultichainSettings,
  rpcProvider: RollingValueProvider<string>,
): Promise<bigint> {
  let estimate: bigint
  try {
    estimate = await publicClientFor(settings, rpcProvider).estimateGas({
      account: from,
      to: from,
      data,
      nonce,
      authorizationList: [authorization],
      blockTag: "pending",
    })
  } catch (error) {
    if (
      error instanceof BaseError &&
      error.walk((cause) => cause instanceof ExecutionRevertedError)
    ) {
      throw error
    }
    return BUNDLE_GAS
  }
  let balance: bigint
  try {
    balance = await getNativeBalance(from, settings, rpcProvider)
  } catch {
    // The balance only sizes the headroom, so failing to read it must not stop
    // a send the margined estimate allows.
    return withGasMargin(estimate)
  }
  return bundleGasLimit(estimate, balance, maxFeePerGas)
}

export interface ExtendBundleOptions {
  /** The batch owner's key — authority, sender and `msg.sender` alike. */
  originPrivateKey: `0x${string}`
  batchId: `0x${string}`
  /** Per-chunk PLUR to top up. */
  amountPerChunk: bigint
  /** Total PLUR the top-up will pull — approved exactly, never unlimited. */
  totalPlur: bigint
}

export interface ResizeBundleOptions extends ExtendBundleOptions {
  newDepth: number
}

export interface CreateBundleOptions {
  /** The buyer's key. Creator AND owner — see `bundleCreate`. */
  originPrivateKey: `0x${string}`
  /** Initial balance per chunk, in PLUR. */
  amountPerChunk: bigint
  depth: number
  bucketDepth: number
  /** 32-byte hex; batchId = keccak256(creator, nonce). */
  batchNonce: `0x${string}`
  immutable: boolean
  /** Total PLUR createBatch will pull — approved exactly, never unlimited. */
  totalPlur: bigint
}

/**
 * Whether this chain can run a bundle — i.e. whether the delegate is deployed
 * on it. False is not an error: the caller falls back to sending the operations
 * one at a time, which is the same work with recoverable seams in between.
 *
 * Deliberately not cached, though the answer is stable in production. One
 * `eth_getCode` is nothing beside the transaction it precedes, and caching it
 * would make the delegate impossible to add or remove under a running client —
 * which is exactly what the tests covering the fallback path do.
 */
export async function supportsBundling(
  settings: MultichainSettings,
  rpcProvider: RollingValueProvider<string>,
): Promise<boolean> {
  const code = await jsonRpc(rpcProvider, settings, "eth_getCode", [
    settings.addresses.eip7702Delegate,
    "latest",
  ]).catch(() => "0x")
  return typeof code === "string" && code !== "0x"
}

async function sendBundle(
  originPrivateKey: `0x${string}`,
  calls: BundledCall[],
  settings: MultichainSettings,
  rpcProvider: RollingValueProvider<string>,
): Promise<`0x${string}`> {
  const account = privateKeyToAccount(originPrivateKey)
  const client = walletClientFor(settings, rpcProvider)

  // Signed inside the retry, so a resend can raise its offer; captured out
  // here so `onAlreadyKnown` can name the transaction the node already has.
  // The hash is the keccak of exactly those bytes, so no round-trip is needed
  // to learn it — which matters, since the send is what would have told us.
  let lastSerialized: `0x${string}` | undefined
  // The offer the node last refused, so a retry bids above IT rather than
  // above a fresh quote that may have come in lower.
  let lastOffer: FeeFields | undefined
  return withFeeTooLowRetry(
    async () => {
      const nonce = await getTransactionCount(
        account.address,
        settings,
        rpcProvider,
      )
      // The authorization is applied AFTER this transaction's own nonce bump,
      // so when the sender is also the authority its nonce is one ahead. Signing
      // it with `nonce` instead silently produces a transaction that executes
      // against a bare EOA — no code, no revert, no batch.
      const authorization = await account.signAuthorization({
        chainId: settings.chainId,
        address: settings.addresses.eip7702Delegate,
        nonce: nonce + 1,
      })
      // EIP-1559 fields, because a 7702 transaction has no legacy `gasPrice` to
      // fall back on the way every other write in this package does. The tip
      // must not be zero: no validator includes such a transaction (#618).
      const { maxFeePerGas, maxPriorityFeePerGas } = (lastOffer =
        bundleFeeFields(
          await getGasPrice(settings, rpcProvider),
          await getMaxPriorityFeePerGas(settings, rpcProvider),
          lastOffer,
        ))
      const data = encodeFunctionData({
        abi: ACCOUNT_7702_ABI,
        functionName: "executeBatch",
        args: [calls],
      })
      const serializedTransaction = await account.signTransaction({
        type: "eip7702",
        chainId: settings.chainId,
        authorizationList: [authorization],
        // To ITSELF: the delegate's code runs in the EOA's context, which is what
        // keeps `msg.sender` the batch owner throughout.
        to: account.address,
        data,
        gas: await bundleGas(
          account.address,
          data,
          nonce,
          authorization,
          maxFeePerGas,
          settings,
          rpcProvider,
        ),
        maxFeePerGas,
        maxPriorityFeePerGas,
        nonce,
      })
      lastSerialized = serializedTransaction
      return client.sendRawTransaction({ serializedTransaction })
    },
    {
      // The node already has these exact bytes, so the send succeeded and only
      // its answer was lost. `keccak256` of what we signed IS that
      // transaction's hash, so the caller can wait for the receipt instead of
      // being told the operation failed (#620).
      onAlreadyKnown: () => {
        if (!lastSerialized) {
          throw new TransactionAlreadyKnownError()
        }
        return keccak256(lastSerialized)
      },
    },
  )
}

/**
 * Buy a batch as ONE atomic transaction: approve + createBatch.
 *
 * The buyer is creator *and* owner. The multichain widget cannot do that — it
 * has no persistent key, so it creates from a throwaway wallet and passes
 * ownership across, leaving dust to sweep. The derived postage signer is
 * durable, so it simply keeps what it buys.
 *
 * @returns the new batch id, read from the BatchCreated event.
 */
export async function bundleCreate(
  options: CreateBundleOptions,
  settings: MultichainSettings,
  rpcProvider: RollingValueProvider<string>,
): Promise<CreateBatchResult> {
  const owner = privateKeyToAccount(options.originPrivateKey).address
  const transactionHash = await sendBundle(
    options.originPrivateKey,
    [
      approveCall(settings, options.totalPlur),
      {
        target: settings.addresses.postageStamp,
        value: 0n,
        data: encodeFunctionData({
          abi: POSTAGE_STAMP_ABI,
          functionName: "createBatch",
          args: [
            owner,
            options.amountPerChunk,
            options.depth,
            options.bucketDepth,
            options.batchNonce,
            options.immutable,
          ],
        }),
      },
    ],
    settings,
    rpcProvider,
  )

  for (let i = 0; i < settings.receiptPollAttempts; i++) {
    await sleepMillis(settings.receiptPollMillis)
    const receipt = await getTransactionReceipt(
      transactionHash,
      settings,
      rpcProvider,
    )
    if (!receipt) {
      continue
    }
    // The batch id is the BatchCreated event's first indexed argument. Inside a
    // bundle the approve emits a Transfer too, so match on the emitting
    // contract rather than taking the first log.
    const batchId = receipt.logs.find(
      (log) =>
        log.address.toLowerCase() ===
        settings.addresses.postageStamp.toLowerCase(),
    )?.topics[1]
    if (!batchId) {
      throw new Error(
        "createBatch bundle mined without a BatchCreated event (reverted?)",
      )
    }
    return { transactionHash, batchId }
  }
  throw new Error("Timed out waiting for the createBatch bundle receipt.")
}

function approveCall(
  settings: MultichainSettings,
  totalPlur: bigint,
): BundledCall {
  return {
    target: settings.addresses.bzz,
    value: 0n,
    data: encodeFunctionData({
      abi: ERC20_ABI,
      functionName: "approve",
      args: [settings.addresses.postageStamp, totalPlur],
    }),
  }
}

function topUpCall(
  settings: MultichainSettings,
  batchId: `0x${string}`,
  amountPerChunk: bigint,
): BundledCall {
  return {
    target: settings.addresses.postageStamp,
    value: 0n,
    data: encodeFunctionData({
      abi: POSTAGE_STAMP_ABI,
      functionName: "topUp",
      args: [batchId, amountPerChunk],
    }),
  }
}

/** approve + topUp, atomically. */
export function bundleExtend(
  options: ExtendBundleOptions,
  settings: MultichainSettings,
  rpcProvider: RollingValueProvider<string>,
): Promise<`0x${string}`> {
  return sendBundle(
    options.originPrivateKey,
    [
      approveCall(settings, options.totalPlur),
      topUpCall(settings, options.batchId, options.amountPerChunk),
    ],
    settings,
    rpcProvider,
  )
}

/**
 * approve + topUp + increaseDepth, atomically — and in that order, which the
 * contract requires (see the module comment).
 */
export function bundleResize(
  options: ResizeBundleOptions,
  settings: MultichainSettings,
  rpcProvider: RollingValueProvider<string>,
): Promise<`0x${string}`> {
  const increaseDepthCall: BundledCall = {
    target: settings.addresses.postageStamp,
    value: 0n,
    data: encodeFunctionData({
      abi: POSTAGE_STAMP_ABI,
      functionName: "increaseDepth",
      args: [options.batchId, options.newDepth],
    }),
  }
  // A resize that keeps no lifespan needs no top-up at all; approving and
  // topping up zero would just be two wasted calls inside the bundle.
  const calls: BundledCall[] =
    options.amountPerChunk > 0n
      ? [
          approveCall(settings, options.totalPlur),
          topUpCall(settings, options.batchId, options.amountPerChunk),
          increaseDepthCall,
        ]
      : [increaseDepthCall]
  return sendBundle(options.originPrivateKey, calls, settings, rpcProvider)
}
