// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BatchId, PrivateKey } from "@ethersphere/bee-js"
import { readPartitionState, writePartitionState } from "./partition-state"
import fixture from "./fixtures/partition-state-v1.json"
import {
  NUM_BUCKETS,
  PARTITION_COUNT,
  UtilizationAwareStamper,
} from "../utils/batch-utilization"
import {
  MockBee,
  MockChunkStore,
  createTestSigner,
  mockFetch,
} from "../proxy/feeds/epochs/test-utils"

const BATCH_ID = new BatchId("ab".repeat(32))
const ENC_KEY = new Uint8Array(32).map((_, i) => (i * 7 + 3) & 0xff)
const SIGNER = createTestSigner() as PrivateKey
const OWNER = SIGNER.publicKey().address()
const HTTP_BAD_GATEWAY = 502

interface Layout {
  partition: number
  depth: number
  counters: Record<string, number>
  chunks: Record<string, { role: string; data: string }>
}

let store: MockChunkStore
let bee: MockBee

beforeEach(() => {
  store = new MockChunkStore()
  bee = new MockBee(store)
  mockFetch(store, OWNER)
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** Puts 0.8.2's chunks in the store, leaving out those with `skip`'s role. */
async function load(layout: Layout, skip?: string): Promise<void> {
  for (const [address, { role, data }] of Object.entries(layout.chunks)) {
    if (role === skip) continue
    await store.put(address, new Uint8Array(Buffer.from(data, "base64")))
  }
}

function addressOf(layout: Layout, role: string): string {
  const entry = Object.entries(layout.chunks).find(([, c]) => c.role === role)
  if (!entry) throw new Error(`fixture has no ${role} chunk`)
  return entry[0]
}

function expected(layout: Layout): Uint32Array {
  const counter = new Uint32Array(NUM_BUCKETS)
  for (const [bucket, count] of Object.entries(layout.counters)) {
    counter[Number(bucket)] = count
  }
  return counter
}

const read = (partition: number) =>
  readPartitionState({
    bee,
    owner: OWNER,
    swarmEncryptionKey: ENC_KEY,
    batchId: BATCH_ID,
    partition,
  })

describe("a partition with state 0.8.2 published (#1109)", () => {
  for (const layout of [fixture.uint16, fixture.uint32] as Layout[]) {
    it(`resumes from 0.8.2's counter (depth ${layout.depth})`, async () => {
      await load(layout)
      const result = await read(layout.partition)
      expect(result.readFailed).toBeUndefined()
      expect(result.localCounter).toEqual(expected(layout))
    })
  }

  it("is read-only when a state chunk is missing", async () => {
    const layout = fixture.uint16
    const missing = Object.entries(layout.chunks).find(
      ([, c]) => c.role === "state",
    )
    await load(layout)
    store.delete(missing![0])
    const result = await read(layout.partition)
    expect(result.readFailed).toBe(true)
    expect(result.localCounter).toBeUndefined()
  })

  it("is read-only when the lock can't be read", async () => {
    const layout = fixture.uint16
    await load(layout)
    const lock = addressOf(layout, "lock")
    const get = store.get.bind(store)
    vi.spyOn(store, "get").mockImplementation(async (address) => {
      if (address.toLowerCase() === lock) {
        throw Object.assign(new Error("bad gateway"), {
          status: HTTP_BAD_GATEWAY,
        })
      }
      return get(address)
    })
    const result = await read(layout.partition)
    expect(result.readFailed).toBe(true)
  })

  it("is read-only when the pointer can't be read", async () => {
    const layout = fixture.uint16
    await load(layout)
    const pointer = addressOf(layout, "pointer")
    const get = store.get.bind(store)
    vi.spyOn(store, "get").mockImplementation(async (address) => {
      if (address.toLowerCase() === pointer) {
        throw Object.assign(new Error("bad gateway"), {
          status: HTTP_BAD_GATEWAY,
        })
      }
      return get(address)
    })
    const result = await read(layout.partition)
    expect(result.readFailed).toBe(true)
  })

  it("starts from zero when nothing was published", async () => {
    const result = await read(fixture.uint16.partition)
    expect(result.readFailed).toBeUndefined()
    expect(result.localCounter).toEqual(new Uint32Array(NUM_BUCKETS))
  })

  it("resumes from its own state once it has published", async () => {
    const layout = fixture.uint16
    await load(layout)
    const cache = {
      getAllChunks: async () => [],
      putChunk: async () => undefined,
    } as unknown as Parameters<typeof UtilizationAwareStamper.create>[3]
    const stamper = await UtilizationAwareStamper.create(
      "11".repeat(32),
      BATCH_ID,
      layout.depth,
      cache,
      OWNER,
      ENC_KEY,
    )
    const localCounter = expected(layout)
    localCounter[1] = 5
    stamper.bindPartition({
      partition: layout.partition,
      partitionCount: PARTITION_COUNT,
      localCounter,
    })
    await writePartitionState({
      bee,
      stamper,
      batchId: BATCH_ID,
      partition: layout.partition,
      localCounter,
      backupSigner: SIGNER,
      swarmEncryptionKey: ENC_KEY,
      seq: 1,
    })
    const result = await read(layout.partition)
    expect(result.localCounter).toEqual(localCounter)
  })
})
