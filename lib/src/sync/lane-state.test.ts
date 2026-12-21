// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { BatchId, PrivateKey } from "@ethersphere/bee-js"
import {
  MockBee,
  MockChunkStore,
  createMockStamper,
  createTestSigner,
  mockFetch,
} from "../proxy/feeds/epochs/test-utils"
import { NUM_BUCKETS } from "../utils/batch-utilization"
import { LaneState } from "./lane-state"
import { writePartitionState } from "./partition-state"

const BATCH_ID = new BatchId("ab".repeat(32))
const ENCRYPTION_KEY = new Uint8Array(32).fill(7)
const BACKUP_SIGNER = createTestSigner() as PrivateKey
const OWNER = BACKUP_SIGNER.publicKey().address()
const PARTITION = 1
const BUCKET = 42

describe("a lane's state after a publish that failed part-way", () => {
  const realFetch = globalThis.fetch
  let bee: MockBee
  let lane: LaneState

  const counterAt = (count: number) => {
    const counter = new Uint32Array(NUM_BUCKETS)
    counter[BUCKET] = count
    return counter
  }

  /** A publish that loses the lane before its entry is written. */
  const failPublish = (counter: Uint32Array) =>
    expect(lane.publish(counter, () => false)).rejects.toThrow()

  beforeEach(async () => {
    const store = new MockChunkStore()
    bee = new MockBee(store)
    mockFetch(store, OWNER)
    lane = new LaneState({
      bee,
      batchId: BATCH_ID,
      partition: PARTITION,
      backupSigner: BACKUP_SIGNER,
      swarmEncryptionKey: ENCRYPTION_KEY,
      stamper: createMockStamper(),
    })
    await lane.publish(counterAt(1))
  })

  afterEach(() => {
    globalThis.fetch = realFetch
  })

  it("names its entry as the newest there is only while every publish has settled", async () => {
    expect(lane.publishedPointer).toMatchObject({ seq: 1, exact: true })

    await failPublish(counterAt(2))

    expect(lane.publishedPointer).toMatchObject({ seq: 1, exact: false })
  })

  // The entry of a publish can be on Swarm with its answer lost. Named its own
  // earlier entry as the newest there is, the context reads no entry when it
  // resumes, so it still does not know.
  it("looks for its entry before the next publish, though it resumed from one named as the newest", async () => {
    const first = lane.publishedPointer
    await failPublish(counterAt(2))
    await writePartitionState({
      bee,
      stamper: createMockStamper(),
      batchId: BATCH_ID,
      partition: PARTITION,
      localCounter: counterAt(2),
      backupSigner: BACKUP_SIGNER,
      swarmEncryptionKey: ENCRYPTION_KEY,
      seq: 2,
      previousReferenceHex: first?.referenceHex,
    })

    expect(await lane.resume(1, first?.referenceHex, true)).toEqual(
      counterAt(1),
    )
    await lane.publish(counterAt(3))

    expect(lane.publishedSeq).toBe(3)
  })
})
