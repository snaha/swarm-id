// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The bundle's gas limit: estimated where the RPC can, capped where it
 * cannot, and never sent when the simulation reverts.
 */

import { RollingValueProvider } from "./rolling-value-provider"
import { parseTransaction } from "viem"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { bundleExtend, bundleGasLimit } from "./postage-bundle"
import { gnosisMainnetSettings } from "./settings"

const settings = gnosisMainnetSettings({ rpcUrls: ["https://rpc.example"] })
const ORIGIN_PRIVATE_KEY = `0x${"11".repeat(32)}` as const
const TX_HASH = `0x${"ab".repeat(32)}` as const
const FIXED_CAP = 1_200_000n
const TREE_HEADROOM = 300_000n
const XDAI = 10n ** 18n

type RpcAnswer =
  | { result: unknown }
  | { error: { code: number; message: string } }

/** The `eth_estimateGas` params the mock saw, in order: `[tx, blockTag]`. */
const estimated: Array<[Record<string, unknown>, string]> = []

/** Answers every JSON-RPC call by method and records the raw sends. */
function mockRpc(
  estimate: RpcAnswer,
  balance: RpcAnswer = { result: `0x${XDAI.toString(16)}` },
): string[] {
  const sent: string[] = []
  estimated.length = 0
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const { id, method, params } = JSON.parse(String(init?.body))
    const answers: Record<string, RpcAnswer> = {
      eth_getTransactionCount: { result: "0x5" },
      eth_gasPrice: { result: "0x1" },
      eth_estimateGas: estimate,
      eth_getBalance: balance,
      eth_sendRawTransaction: { result: TX_HASH },
    }
    if (method === "eth_sendRawTransaction") {
      sent.push(params[0])
    }
    if (method === "eth_estimateGas") {
      estimated.push([params[0], params[1]])
    }
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id, ...answers[method] }),
    )
  })
  return sent
}

function sentGas(sent: string[]): bigint | undefined {
  return parseTransaction(sent[0] as `0x${string}`).gas
}

function extend(): Promise<`0x${string}`> {
  return bundleExtend(
    {
      originPrivateKey: ORIGIN_PRIVATE_KEY,
      batchId: `0x${"cd".repeat(32)}`,
      amountPerChunk: 1n,
      totalPlur: 1n,
    },
    settings,
    new RollingValueProvider(settings.rpcUrls),
  )
}

beforeEach(() => {
  // `withRetries` logs every failure through console.error.
  vi.spyOn(console, "error").mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("sendBundle gas", () => {
  it("sends the estimate with its margin and the tree headroom", async () => {
    const sent = mockRpc({ result: "0x100000" })
    await expect(extend()).resolves.toBe(TX_HASH)
    expect(sentGas(sent)).toBe((0x100000n * 5n) / 4n + TREE_HEADROOM)
    // A type-4 estimate of the very self-call the bundle sends, simulated at
    // the transaction's own nonce against the pending state so the
    // authorization (signed for nonce + 1) applies in the simulation too.
    const [request, blockTag] = estimated[0]
    const signed = parseTransaction(sent[0] as `0x${string}`)
    expect(request).toMatchObject({
      to: request.from,
      data: signed.data,
      nonce: "0x5",
      authorizationList: [{ address: settings.addresses.eip7702Delegate }],
    })
    expect(blockTag).toBe("pending")
  })

  it("sends the margined estimate when the balance cannot be read", async () => {
    const sent = mockRpc(
      { result: "0x100000" },
      { error: { code: -32000, message: "balance unavailable" } },
    )
    await expect(extend()).resolves.toBe(TX_HASH)
    expect(sentGas(sent)).toBe((0x100000n * 5n) / 4n)
  })

  it("falls back to the fixed cap when the RPC cannot estimate a type-4 transaction", async () => {
    const sent = mockRpc({
      error: { code: -32602, message: "transaction type not supported" },
    })
    await expect(extend()).resolves.toBe(TX_HASH)
    expect(sentGas(sent)).toBe(FIXED_CAP)
  })

  it("surfaces a simulated revert instead of sending", async () => {
    const sent = mockRpc({
      error: {
        code: 3,
        message: "execution reverted: ERC20: insufficient balance",
      },
    })
    await expect(extend()).rejects.toThrow(/execution reverted/)
    expect(sent).toHaveLength(0)
  })
})

describe("bundleGasLimit", () => {
  const GWEI = 10n ** 9n
  const ESTIMATE = 400_000n
  const MARGINED = 500_000n

  it("adds the whole headroom when the balance backs it", () => {
    const limit = MARGINED + TREE_HEADROOM
    expect(bundleGasLimit(ESTIMATE, limit * GWEI, GWEI)).toBe(limit)
  })

  it("cuts the headroom to what the balance backs", () => {
    expect(bundleGasLimit(ESTIMATE, 600_000n * GWEI, GWEI)).toBe(600_000n)
  })

  it("never goes below the margined estimate", () => {
    expect(bundleGasLimit(ESTIMATE, 0n, GWEI)).toBe(MARGINED)
  })
})
