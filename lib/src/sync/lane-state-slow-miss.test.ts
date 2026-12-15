// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BatchId, PrivateKey } from "@ethersphere/bee-js"
import {
  MockBee,
  MockChunkStore,
  createMockStamper,
  createTestSigner,
  mockFetch,
} from "../proxy/feeds/epochs/test-utils"
import { NUM_BUCKETS } from "../utils/batch-utilization"
import { LANE_RESUME_TIMEOUT_MS } from "./batch-write-coordinator"
import { LaneState } from "./lane-state"
import { writePartitionState } from "./partition-state"
import { SYNC_READ_TIMEOUT_MS } from "./timing-constants"
import { TimeoutError } from "../utils/promise"

const BATCH_ID = new BatchId("ab".repeat(32))
const ENCRYPTION_KEY = new Uint8Array(32).fill(7)
const BACKUP_SIGNER = createTestSigner() as PrivateKey
const OWNER = BACKUP_SIGNER.publicKey().address()

/** A miss of the public gateway on 2026-12-15: a 404, after 11.5 s. */
const SLOW_MISS_MS = 11_500

/** A miss that one read waits out, and two rounds of a search do not. */
const TWO_ROUND_MISS_MS = 40_000

/** A store whose misses are a 404 that takes `missMs`, or never come. */
class SlowMissStore extends MockChunkStore {
  missMs: number | undefined = SLOW_MISS_MS

  async get(address: string): Promise<Uint8Array> {
    if (!this.has(address)) {
      const { missMs } = this
      if (missMs === undefined) return new Promise(() => {})
      await new Promise((resolve) => setTimeout(resolve, missMs))
    }
    return super.get(address)
  }
}

describe("a lane's state on a gateway whose misses are slow", () => {
  const realFetch = globalThis.fetch
  let store: SlowMissStore
  let bee: MockBee

  const lane = () =>
    new LaneState({
      bee,
      batchId: BATCH_ID,
      partition: 1,
      backupSigner: BACKUP_SIGNER,
      swarmEncryptionKey: ENCRYPTION_KEY,
      stamper: createMockStamper(),
    })

  /** Resumes with the clock run to the end of the time a resume is given. */
  async function resumed(): Promise<Uint32Array | undefined> {
    const work = lane().resume()
    await vi.advanceTimersByTimeAsync(LANE_RESUME_TIMEOUT_MS)
    return work
  }

  beforeEach(() => {
    vi.useFakeTimers()
    store = new SlowMissStore()
    bee = new MockBee(store)
    mockFetch(store, OWNER)
  })

  afterEach(() => {
    vi.useRealTimers()
    globalThis.fetch = realFetch
  })

  it("resumes a partition nothing was published on once the late misses are in", async () => {
    expect(SLOW_MISS_MS).toBeGreaterThan(SYNC_READ_TIMEOUT_MS)
    expect(await resumed()).toEqual(new Uint32Array(NUM_BUCKETS))
  })

  it("resumes from the published counter when the entries after it miss late", async () => {
    const counter = new Uint32Array(NUM_BUCKETS)
    counter[42] = 7
    await writePartitionState({
      bee,
      stamper: createMockStamper(),
      batchId: BATCH_ID,
      partition: 1,
      localCounter: counter,
      backupSigner: BACKUP_SIGNER,
      swarmEncryptionKey: ENCRYPTION_KEY,
      seq: 1,
    })
    expect(await resumed()).toEqual(counter)
  })

  it("gives up a publish whose look for the newest entry outlasts its limit", async () => {
    const counter = new Uint32Array(NUM_BUCKETS)
    await writePartitionState({
      bee,
      stamper: createMockStamper(),
      batchId: BATCH_ID,
      partition: 1,
      localCounter: counter,
      backupSigner: BACKUP_SIGNER,
      swarmEncryptionKey: ENCRYPTION_KEY,
      seq: 1,
    })
    // Two rounds, each settled by misses inside a read's own limit.
    store.missMs = TWO_ROUND_MISS_MS
    const outcome = lane()
      .publish(counter)
      .then(
        () => "published",
        (error: unknown) => error,
      )
    await vi.advanceTimersByTimeAsync(2 * TWO_ROUND_MISS_MS)
    expect(await outcome).toBeInstanceOf(TimeoutError)
  })

  it("does not resume when the misses never come", async () => {
    store.missMs = undefined
    expect(await resumed()).toBeUndefined()
  })
})
