// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { BatchId, Bee } from "@ethersphere/bee-js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { UtilizationStoreDB } from "../storage/utilization-store"
import {
  TEST_BATCH_ID_2_HEX,
  createAccount,
  createPostageStamp,
} from "../test-fixtures"
import {
  NUM_BUCKETS,
  PARTITION_COUNT,
  extractChunk,
  partitionCapacity,
} from "../utils/batch-utilization"
import { createDriveUsageReader } from "./drive-usage"
import {
  PUBLISHED_COUNTER_READ_TIMEOUT_MS,
  readPublishedCounter,
} from "./published-counter"

vi.mock("./published-counter", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./published-counter")>()),
  readPublishedCounter: vi.fn(),
}))

const stamp = createPostageStamp()
const account = createAccount({ postageStamps: [stamp] })
const CAPACITY = partitionCapacity(stamp.depth, PARTITION_COUNT)

const counters = (used: number) => {
  const counter = new Uint32Array(NUM_BUCKETS)
  counter[7] = used
  return counter
}
/** What a lane published, `used` slots in its fullest bucket. */
const published = (used: number, seq = 1) => ({
  dataCounters: counters(used),
  pointer: { seq, referenceHex: "ab".repeat(32) },
})

const reads = vi.mocked(readPublishedCounter)
const laneReads = () => reads.mock.calls.map(([opts]) => opts.partition)
const knownReads = () => reads.mock.calls.map(([, known]) => known)

/** A reader over a browser that saved `saved` slots, per batch. */
const readerOf = ({
  saved = {},
  apart = false,
}: {
  saved?: Record<string, number>
  apart?: boolean
}) =>
  createDriveUsageReader({
    bee: () => new Bee("http://localhost:1633"),
    utilizationStore: {
      getAllChunks: async (batchId: string) =>
        batchId in saved
          ? [
              {
                batchId,
                chunkIndex: 0,
                data: extractChunk(counters(saved[batchId]), 0),
              },
            ]
          : [],
    } as unknown as UtilizationStoreDB,
    appsHaveOwnStorage: () => apart,
  })
const SAVED = { [stamp.batchID.toHex()]: 1 }

describe("createDriveUsageReader", () => {
  beforeEach(() => {
    reads.mockReset()
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("comes from this browser's counters alone where apps share its storage", async () => {
    expect(
      await readerOf({ saved: SAVED })(account, stamp, "everywhere"),
    ).toBeCloseTo(1 / CAPACITY)
    expect(reads).not.toHaveBeenCalled()
  })

  it("is that of the drive asked for, at its depth", async () => {
    const second = {
      ...createPostageStamp(),
      batchID: new BatchId(TEST_BATCH_ID_2_HEX),
      depth: stamp.depth + 1,
    }
    const read = readerOf({ saved: { ...SAVED, [TEST_BATCH_ID_2_HEX]: 3 } })
    expect(await read(account, second, "everywhere")).toBeCloseTo(
      3 / partitionCapacity(second.depth, PARTITION_COUNT),
    )
  })

  it("is nothing for a drive with no counters", async () => {
    expect(await readerOf({})(account, stamp, "everywhere")).toBe(0)
  })

  // An app's iframe in a partitioned browser saves its counters where this
  // page cannot read them (#1215).
  describe("where apps have storage of their own", () => {
    it("is that of the fullest lane, as published", async () => {
      reads.mockImplementation(async ({ partition }) =>
        published(partition + 2),
      )
      const read = readerOf({ saved: SAVED, apart: true })
      expect(await read(account, stamp, "everywhere")).toBeCloseTo(3 / CAPACITY)
      expect(laneReads()).toEqual([0, 1])
    })

    it("is this browser's own when that is higher", async () => {
      reads.mockResolvedValue(published(0))
      const read = readerOf({ saved: SAVED, apart: true })
      expect(await read(account, stamp, "everywhere")).toBeCloseTo(1 / CAPACITY)
    })

    it("reads only the lane an entry was announced for, straight from it", async () => {
      reads.mockResolvedValue(published(4))
      const pointer = { seq: 6, referenceHex: "cd".repeat(32) }
      const read = readerOf({ apart: true })
      expect(await read(account, stamp, { partition: 1, pointer })).toBeCloseTo(
        4 / CAPACITY,
      )
      expect(laneReads()).toEqual([1])
      expect(reads.mock.calls[0][0].newest).toEqual(pointer)
    })

    it("still counts the lanes read before when one entry is announced", async () => {
      reads.mockImplementation(async ({ partition }) =>
        published(partition === 0 ? 5 : 1),
      )
      const read = readerOf({ apart: true })
      await read(account, stamp, "everywhere")
      reads.mockResolvedValue(published(2, 2))
      expect(
        await read(account, stamp, {
          partition: 1,
          pointer: { seq: 2, referenceHex: "cd".repeat(32) },
        }),
      ).toBeCloseTo(5 / CAPACITY)
    })

    it("starts each read from what the lane published last", async () => {
      reads.mockImplementation(async ({ partition }) => published(partition))
      const read = readerOf({ apart: true })
      await read(account, stamp, "everywhere")
      reads.mockClear()
      await read(account, stamp, "everywhere")
      expect(knownReads()).toEqual([published(0), published(1)])
    })

    it("asks the node for nothing when only the saved counters are wanted", async () => {
      reads.mockResolvedValue(published(4))
      const read = readerOf({ saved: SAVED, apart: true })
      expect(await read(account, stamp, "saved")).toBeCloseTo(1 / CAPACITY)
      expect(reads).not.toHaveBeenCalled()
    })

    // A node reports an entry absent at times, and the lane then reads as
    // one nothing was published on. Published counters only grow.
    it("keeps a lane's counter over a read that fails or finds an older entry", async () => {
      reads.mockImplementation(async ({ partition }) =>
        published(partition + 2, 3),
      )
      const read = readerOf({ apart: true })
      await read(account, stamp, "everywhere")

      reads.mockImplementation(async ({ partition }) => {
        if (partition === 0) throw new Error("offline")
        return { dataCounters: counters(0), pointer: undefined }
      })
      expect(await read(account, stamp, "everywhere")).toBeCloseTo(3 / CAPACITY)
      reads.mockResolvedValue(undefined)
      expect(await read(account, stamp, "everywhere")).toBeCloseTo(3 / CAPACITY)

      reads.mockClear()
      await read(account, stamp, "everywhere")
      expect(knownReads()).toEqual([published(2, 3), published(3, 3)])
    })

    it("counts one lane though the other cannot be read", async () => {
      reads.mockImplementation(async ({ partition }) => {
        if (partition === 0) throw new Error("offline")
        return published(4)
      })
      const read = readerOf({ saved: SAVED, apart: true })
      expect(await read(account, stamp, "everywhere")).toBeCloseTo(4 / CAPACITY)
    })

    it("does not wait for a lane longer than the time limit", async () => {
      vi.useFakeTimers()
      reads.mockImplementation(({ partition }) =>
        partition === 0
          ? new Promise(() => undefined)
          : Promise.resolve(published(4)),
      )
      const usage = readerOf({ apart: true })(account, stamp, "everywhere")
      // The keys are derived off the timers' clock.
      await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2))
      await vi.advanceTimersByTimeAsync(PUBLISHED_COUNTER_READ_TIMEOUT_MS)
      expect(await usage).toBeCloseTo(4 / CAPACITY)
    })

    it("keeps one drive's lanes apart from another's", async () => {
      const second = {
        ...createPostageStamp(),
        batchID: new BatchId(TEST_BATCH_ID_2_HEX),
      }
      reads.mockImplementation(async ({ batchId }) =>
        published(batchId.equals(stamp.batchID) ? 5 : 1),
      )
      const read = readerOf({ apart: true })
      expect(await read(account, stamp, "everywhere")).toBeCloseTo(5 / CAPACITY)
      expect(await read(account, second, "everywhere")).toBeCloseTo(
        1 / CAPACITY,
      )
    })
  })
})
