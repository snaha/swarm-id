// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import type { MockInstance } from "vitest"
import {
  calculateContractTTLSeconds,
  decodeBatches,
  decodeUint,
  BATCH_USABLE_BLOCKS,
  blocksUntilUsable,
  fetchAuthoritativeBatchTTL,
  fetchBlockNumber,
  fetchOnChainBatchState,
  fetchOnChainBatchStateResult,
  POSTAGE_STAMP_CONTRACT_ADDRESS,
  resolvePostageStampContractAddress,
  type OnChainBatchState,
} from "./postage-contract"

// Real on-chain data captured for batch
// 178f3ac9741b7659c4b80e1ae80fbf5ef4975f7aceed6560712bb4d126697de0
// (the batch from issue #344) at block ~46.6M.
const BATCH_ID =
  "178f3ac9741b7659c4b80e1ae80fbf5ef4975f7aceed6560712bb4d126697de0"

const OWNER = "0xb486f0d45be037a937e92bf48ee85f63053ed61d"
const DEPTH = 21
const BUCKET_DEPTH = 16
const NORMALISED_BALANCE = 682583171899n
const LAST_UPDATED_BLOCK = 46591298n
const CURRENT_TOTAL_OUT_PAYMENT = 675749301230n
const LAST_PRICE = 59203n
// remaining = 682583171899 - 675749301230 = 6833870669
// blocks    = 6833870669 / 59203 = 115431
// seconds   = 115431 * 5 = 577155
const EXPECTED_TTL_SECONDS = 577155

/** Left-pads a value to a 32-byte (64-hex) ABI word. */
function word(value: bigint | string): string {
  const hex =
    typeof value === "bigint"
      ? value.toString(16)
      : value.replace(/^0x/, "").toLowerCase()
  return hex.padStart(64, "0")
}

// batches() returns a static tuple (address, uint8, uint8, bool, uint256, uint256).
const BATCHES_RESULT =
  "0x" +
  word(OWNER) +
  word(BigInt(DEPTH)) +
  word(BigInt(BUCKET_DEPTH)) +
  word(0n) + // immutableFlag = false
  word(NORMALISED_BALANCE) +
  word(LAST_UPDATED_BLOCK)

const OUT_PAYMENT_RESULT = "0x" + word(CURRENT_TOTAL_OUT_PAYMENT)
const LAST_PRICE_RESULT = "0x" + word(LAST_PRICE)

function batchResponse(
  results: Record<number, { result?: string; error?: { message: string } }>,
): Response {
  const body = Object.entries(results).map(([id, value]) => ({
    jsonrpc: "2.0",
    id: Number(id),
    ...value,
  }))
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve(body),
  } as Response
}

const FULL_RESPONSE = {
  0: { result: BATCHES_RESULT },
  1: { result: OUT_PAYMENT_RESULT },
  2: { result: LAST_PRICE_RESULT },
}

describe("decodeBatches", () => {
  it("decodes the batches() tuple", () => {
    const batch = decodeBatches(BATCHES_RESULT)
    expect(batch.owner).toBe("0xb486f0d45be037a937e92bf48ee85f63053ed61d")
    expect(batch.depth).toBe(21)
    expect(batch.bucketDepth).toBe(16)
    expect(batch.immutableFlag).toBe(false)
    expect(batch.normalisedBalance).toBe(NORMALISED_BALANCE)
    expect(batch.lastUpdatedBlockNumber).toBe(46591298n)
  })

  it("throws when the payload is too short", () => {
    expect(() => decodeBatches("0x00")).toThrow(/length/)
  })
})

describe("decodeUint", () => {
  it("decodes a single uint256 word", () => {
    expect(decodeUint(OUT_PAYMENT_RESULT)).toBe(CURRENT_TOTAL_OUT_PAYMENT)
    expect(decodeUint(LAST_PRICE_RESULT)).toBe(LAST_PRICE)
  })

  it("throws on empty payload", () => {
    expect(() => decodeUint("0x")).toThrow()
  })
})

describe("calculateContractTTLSeconds", () => {
  const baseState: OnChainBatchState = {
    batch: {
      owner: "0xb486f0d45be037a937e92bf48ee85f63053ed61d",
      depth: 21,
      bucketDepth: 16,
      immutableFlag: false,
      normalisedBalance: NORMALISED_BALANCE,
      lastUpdatedBlockNumber: 46591298n,
    },
    currentTotalOutPayment: CURRENT_TOTAL_OUT_PAYMENT,
    lastPrice: LAST_PRICE,
  }

  it("matches the value Bee computes from the same chain state", () => {
    expect(calculateContractTTLSeconds(baseState)).toBe(EXPECTED_TTL_SECONDS)
  })

  it("returns 0 when the batch is expired (outpayment caught up)", () => {
    expect(
      calculateContractTTLSeconds({
        ...baseState,
        currentTotalOutPayment: NORMALISED_BALANCE,
      }),
    ).toBe(0)
    expect(
      calculateContractTTLSeconds({
        ...baseState,
        currentTotalOutPayment: NORMALISED_BALANCE + 1n,
      }),
    ).toBe(0)
  })

  it("returns undefined for a zero price (no finite expiry)", () => {
    expect(
      calculateContractTTLSeconds({ ...baseState, lastPrice: 0n }),
    ).toBeUndefined()
  })
})

describe("fetchOnChainBatchState", () => {
  let fetchSpy: MockInstance<typeof fetch>

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch")
  })

  afterEach(() => {
    fetchSpy.mockRestore()
  })

  it("fetches and decodes the full batch state", async () => {
    fetchSpy.mockResolvedValue(batchResponse(FULL_RESPONSE))

    const state = await fetchOnChainBatchState("https://rpc.example", BATCH_ID)

    expect(state).toBeDefined()
    expect(state?.batch.normalisedBalance).toBe(NORMALISED_BALANCE)
    expect(state?.currentTotalOutPayment).toBe(CURRENT_TOTAL_OUT_PAYMENT)
    expect(state?.lastPrice).toBe(LAST_PRICE)
  })

  it("targets the PostageStamp contract with the batches() selector", async () => {
    fetchSpy.mockResolvedValue(batchResponse(FULL_RESPONSE))

    await fetchOnChainBatchState("https://rpc.example", BATCH_ID)

    const body = JSON.parse(
      (fetchSpy.mock.calls[0][1] as RequestInit).body as string,
    )
    expect(body).toHaveLength(3)
    expect(body[0].method).toBe("eth_call")
    expect(body[0].params[0].to).toBe(POSTAGE_STAMP_CONTRACT_ADDRESS)
    expect(body[0].params[0].data).toBe(`0xc81e25ab${BATCH_ID}`)
  })

  it("targets a custom contract address when provided (local dev chain)", async () => {
    fetchSpy.mockResolvedValue(batchResponse(FULL_RESPONSE))
    const LOCAL_CONTRACT = "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512"

    await fetchOnChainBatchState(
      "https://rpc.example",
      BATCH_ID,
      LOCAL_CONTRACT,
    )

    const body = JSON.parse(
      (fetchSpy.mock.calls[0][1] as RequestInit).body as string,
    )
    expect(body).toHaveLength(3)
    for (const call of body) {
      expect(call.params[0].to).toBe(LOCAL_CONTRACT)
    }
  })

  it("accepts a 0x-prefixed batch ID", async () => {
    fetchSpy.mockResolvedValue(batchResponse(FULL_RESPONSE))

    const state = await fetchOnChainBatchState(
      "https://rpc.example",
      `0x${BATCH_ID}`,
    )

    expect(state).toBeDefined()
    const body = JSON.parse(
      (fetchSpy.mock.calls[0][1] as RequestInit).body as string,
    )
    expect(body[0].params[0].data).toBe(`0xc81e25ab${BATCH_ID}`)
  })

  it("matches responses by id even when returned out of order", async () => {
    fetchSpy.mockResolvedValue(
      batchResponse({
        2: { result: LAST_PRICE_RESULT },
        0: { result: BATCHES_RESULT },
        1: { result: OUT_PAYMENT_RESULT },
      }),
    )

    const state = await fetchOnChainBatchState("https://rpc.example", BATCH_ID)

    expect(state?.lastPrice).toBe(LAST_PRICE)
    expect(state?.currentTotalOutPayment).toBe(CURRENT_TOTAL_OUT_PAYMENT)
  })

  it("returns undefined for an unknown batch (zero owner)", async () => {
    const zeroTuple = "0x" + "0".repeat(64 * 6)
    fetchSpy.mockResolvedValue(
      batchResponse({
        0: { result: zeroTuple },
        1: { result: OUT_PAYMENT_RESULT },
        2: { result: LAST_PRICE_RESULT },
      }),
    )

    const state = await fetchOnChainBatchState("https://rpc.example", BATCH_ID)

    expect(state).toBeUndefined()
  })

  it("returns undefined when a sub-call returns an error", async () => {
    fetchSpy.mockResolvedValue(
      batchResponse({
        0: { result: BATCHES_RESULT },
        1: { error: { message: "execution reverted" } },
        2: { result: LAST_PRICE_RESULT },
      }),
    )

    const state = await fetchOnChainBatchState("https://rpc.example", BATCH_ID)

    expect(state).toBeUndefined()
  })

  it("returns undefined when the response is not ok", async () => {
    fetchSpy.mockResolvedValue({
      ok: false,
      status: 500,
      json: () => Promise.resolve([]),
    } as Response)

    const state = await fetchOnChainBatchState("https://rpc.example", BATCH_ID)

    expect(state).toBeUndefined()
  })

  it("returns undefined when fetch rejects", async () => {
    fetchSpy.mockRejectedValue(new Error("network error"))

    const state = await fetchOnChainBatchState("https://rpc.example", BATCH_ID)

    expect(state).toBeUndefined()
  })

  it("returns undefined for a malformed batch ID without calling fetch", async () => {
    const state = await fetchOnChainBatchState("https://rpc.example", "nothex")

    expect(state).toBeUndefined()
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe("fetchAuthoritativeBatchTTL", () => {
  let fetchSpy: MockInstance<typeof fetch>

  const RPC = "https://rpc.example"
  const BEE = "https://bee.example"

  function beeStampResponse(batchTTL: number): Response {
    return {
      ok: true,
      status: 200,
      json: () => Promise.resolve({ batchTTL }),
    } as Response
  }

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch")
  })

  afterEach(() => {
    fetchSpy.mockRestore()
  })

  it("prefers the contract TTL when the contract read succeeds", async () => {
    // Answer the Bee node too, with a different value, to prove the contract wins.
    fetchSpy.mockImplementation((url) =>
      Promise.resolve(
        url === RPC ? batchResponse(FULL_RESPONSE) : beeStampResponse(999),
      ),
    )

    const ttl = await fetchAuthoritativeBatchTTL(RPC, BEE, BATCH_ID)

    expect(ttl).toMatchObject({
      batchTTL: EXPECTED_TTL_SECONDS,
      source: "chain",
      gone: false,
    })
  })

  it("carries the batch's depth with a contract reading", async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(batchResponse(FULL_RESPONSE)),
    )

    const ttl = await fetchAuthoritativeBatchTTL(RPC, BEE, BATCH_ID)

    expect(ttl?.depth).toBe(decodeBatches(BATCHES_RESULT).depth)
  })

  it("falls back to the Bee node batchTTL when the contract read fails", async () => {
    fetchSpy.mockImplementation((url) =>
      url === RPC
        ? Promise.reject(new Error("rpc down"))
        : Promise.resolve(beeStampResponse(86400)),
    )

    const ttl = await fetchAuthoritativeBatchTTL(RPC, BEE, BATCH_ID)

    expect(ttl).toEqual({ batchTTL: 86400, source: "bee", gone: false })
  })

  it("returns undefined when both sources fail", async () => {
    fetchSpy.mockImplementation((url) =>
      url === RPC
        ? Promise.reject(new Error("rpc down"))
        : Promise.resolve({
            ok: false,
            status: 404,
            json: () => Promise.resolve({}),
          } as Response),
    )

    const ttl = await fetchAuthoritativeBatchTTL(RPC, BEE, BATCH_ID)

    expect(ttl).toBeUndefined()
  })

  const NOT_FOUND_RESPONSE = {
    0: { result: "0x" + "0".repeat(64 * 6) },
    1: { result: OUT_PAYMENT_RESULT },
    2: { result: LAST_PRICE_RESULT },
  }
  // The contract's "no such batch" is an answer, not a failed read: the batch
  // is gone, whatever a Bee node says (#1151).
  it("reports a batch the contract no longer holds as gone, without asking Bee", async () => {
    fetchSpy.mockImplementation((url) =>
      Promise.resolve(
        url === RPC
          ? batchResponse(NOT_FOUND_RESPONSE)
          : beeStampResponse(86400),
      ),
    )

    const ttl = await fetchAuthoritativeBatchTTL(RPC, BEE, BATCH_ID)

    expect(ttl).toEqual({ batchTTL: 0, source: "chain", gone: true })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })
})

describe("blocksUntilUsable", () => {
  it("counts Bee's threshold down from the batch's block", () => {
    expect(blocksUntilUsable(100, 100)).toBe(BATCH_USABLE_BLOCKS)
    expect(blocksUntilUsable(100, 102)).toBe(BATCH_USABLE_BLOCKS - 2)
    expect(blocksUntilUsable(100, 110)).toBe(0)
    expect(blocksUntilUsable(100, 5000)).toBe(0)
  })
})

describe("fetchBlockNumber", () => {
  it("decodes the hex head, and answers undefined when the RPC fails", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    try {
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ jsonrpc: "2.0", id: 1, result: "0x2a" }),
      } as Response)
      expect(await fetchBlockNumber("https://rpc.example")).toBe(42)
      fetchSpy.mockRejectedValueOnce(new Error("rpc down"))
      expect(await fetchBlockNumber("https://rpc.example")).toBeUndefined()
    } finally {
      fetchSpy.mockRestore()
    }
  })
})

describe("resolvePostageStampContractAddress", () => {
  const LOCAL = "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512"

  it("honours the local override only for a local RPC", () => {
    expect(
      resolvePostageStampContractAddress("http://localhost:9545", LOCAL),
    ).toBe(LOCAL)
    expect(
      resolvePostageStampContractAddress("http://127.0.0.1:9545", LOCAL),
    ).toBe(LOCAL)
  })

  it("ignores the local override for a remote RPC (mainnet)", () => {
    expect(
      resolvePostageStampContractAddress(
        "https://xdai.fairdatasociety.org/",
        LOCAL,
      ),
    ).toBe(POSTAGE_STAMP_CONTRACT_ADDRESS)
  })

  it("falls back to mainnet when no override is given", () => {
    expect(resolvePostageStampContractAddress("http://localhost:9545")).toBe(
      POSTAGE_STAMP_CONTRACT_ADDRESS,
    )
  })
})

const ZERO_TUPLE = "0x" + "0".repeat(64 * 6)

describe("fetchOnChainBatchStateResult", () => {
  let fetchSpy: MockInstance<typeof fetch>

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch")
  })
  afterEach(() => {
    fetchSpy.mockRestore()
  })

  it("reports found with the decoded state", async () => {
    fetchSpy.mockResolvedValue(batchResponse(FULL_RESPONSE))
    const result = await fetchOnChainBatchStateResult(
      "https://rpc.example",
      BATCH_ID,
    )
    expect(result.status).toBe("found")
    if (result.status === "found") {
      expect(result.state.lastPrice).toBe(LAST_PRICE)
    }
  })

  it("reports not-found for a zero-owner tuple", async () => {
    fetchSpy.mockResolvedValue(
      batchResponse({
        0: { result: ZERO_TUPLE },
        1: { result: OUT_PAYMENT_RESULT },
        2: { result: LAST_PRICE_RESULT },
      }),
    )
    const result = await fetchOnChainBatchStateResult(
      "https://rpc.example",
      BATCH_ID,
    )
    expect(result.status).toBe("not-found")
  })

  it("reports error when the RPC fails", async () => {
    fetchSpy.mockRejectedValue(new Error("rpc down"))
    const result = await fetchOnChainBatchStateResult(
      "https://rpc.example",
      BATCH_ID,
    )
    expect(result.status).toBe("error")
  })
})
