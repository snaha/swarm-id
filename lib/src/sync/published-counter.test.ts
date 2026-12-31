// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { BatchId, PrivateKey } from "@ethersphere/bee-js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  MockBee,
  MockChunkStore,
  createMockStamper,
  createTestSigner,
  mockFetch,
} from "../proxy/feeds/epochs/test-utils"
import { NUM_BUCKETS } from "../utils/batch-utilization"
import { type StatePointer, writePartitionState } from "./partition-state"
import { readPublishedCounter } from "./published-counter"

const BATCH_ID = new BatchId("ab".repeat(32))
const ENCRYPTION_KEY = new Uint8Array(32).map((_, i) => (i * 7 + 3) & 0xff)
const BACKUP_SIGNER = createTestSigner() as PrivateKey
const PARTITION = 1
const PUBLISHED_AT = 1_000_000_000_000
const A_DAY_MS = 24 * 60 * 60 * 1000

let bee: MockBee

beforeEach(() => {
  const store = new MockChunkStore()
  bee = new MockBee(store)
  mockFetch(store, BACKUP_SIGNER.publicKey().address())
})

afterEach(() => {
  vi.restoreAllMocks()
})

const read = (
  known?: Parameters<typeof readPublishedCounter>[1],
  newest?: StatePointer,
) =>
  readPublishedCounter(
    {
      bee,
      backupSigner: BACKUP_SIGNER,
      swarmEncryptionKey: ENCRYPTION_KEY,
      batchId: BATCH_ID,
      partition: PARTITION,
      newest,
    },
    known,
  )

async function publish(counter: Uint32Array, seq = 1): Promise<StatePointer> {
  const { referenceHex } = await writePartitionState({
    bee,
    stamper: createMockStamper(),
    batchId: BATCH_ID,
    partition: PARTITION,
    localCounter: counter,
    backupSigner: BACKUP_SIGNER,
    swarmEncryptionKey: ENCRYPTION_KEY,
    seq,
  })
  return { seq, referenceHex }
}

describe("readPublishedCounter", () => {
  it("reads a partition that never published as empty", async () => {
    expect(await read()).toEqual({
      dataCounters: new Uint32Array(NUM_BUCKETS),
      pointer: undefined,
    })
  })

  it("reads back the counter its holder published", async () => {
    const counter = new Uint32Array(NUM_BUCKETS)
    counter[100] = 5
    counter[200] = 12
    await publish(counter)

    const published = await read()

    expect(published?.dataCounters).toEqual(counter)
    expect(published?.pointer?.seq).toBe(1)
  })

  it("finds a long-gone holder's counter", async () => {
    const counter = new Uint32Array(NUM_BUCKETS)
    counter[7] = 3
    vi.spyOn(Date, "now").mockReturnValue(PUBLISHED_AT)
    await publish(counter)
    vi.spyOn(Date, "now").mockReturnValue(PUBLISHED_AT + A_DAY_MS)

    expect((await read())?.dataCounters).toEqual(counter)
  })

  it("returns the known counter while the partition still points at it", async () => {
    const counter = new Uint32Array(NUM_BUCKETS)
    counter[1] = 1
    await publish(counter)
    const known = await read()

    expect(await read(known)).toBe(known)
  })
  describe("told the newest entry by its holder", () => {
    const counterOf = (used: number) => {
      const counter = new Uint32Array(NUM_BUCKETS)
      counter[1] = used
      return counter
    }

    it("reads the state it points at, not needing the entry itself", async () => {
      const { referenceHex } = await publish(counterOf(4))
      const newest = { seq: 5, referenceHex }

      expect(await read(undefined, newest)).toEqual({
        dataCounters: counterOf(4),
        pointer: newest,
      })
    })

    it("keeps a known counter that is as new", async () => {
      const newest = await publish(counterOf(4))
      const known = await read(undefined, newest)
      expect(await read(known, newest)).toBe(known)
      expect(await read(known, { seq: 0, referenceHex: "ab".repeat(32) })).toBe(
        known,
      )
    })
  })
})
