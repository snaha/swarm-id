// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PrivateKey } from "@ethersphere/bee-js"
import {
  MockBee,
  MockChunkStore,
  createMockStamper,
  mockFetch,
} from "../proxy/feeds/epochs/test-utils"
import type { UploadTarget } from "../proxy/upload"
import type { Device } from "../schemas"
import {
  RosterScanInconclusiveError,
  ensureInRoster,
  readRoster,
  resetRosterScanCache,
} from "./device-roster"
import {
  ROSTER_EMPTY_CONFIRM_TIMEOUT_MS,
  SYNC_READ_TIMEOUT_MS,
} from "./timing-constants"

const ACCOUNT_ID = "b".repeat(40)
const ENCRYPTION_KEY = "22".repeat(32)
const ACCOUNT_KEY = new PrivateKey("11".repeat(32))
const OWNER = ACCOUNT_KEY.publicKey().address()

/** The miss measured on the public gateway on 2026-12-15: a 404, after 11.5 s. */
const SLOW_MISS_MS = 11_500

/** A store whose misses are a 404 that takes `missMs`, or never come. */
class SlowMissStore extends MockChunkStore {
  missMs: number | undefined = SLOW_MISS_MS

  /** No read answers at all. */
  down = false

  async get(address: string): Promise<Uint8Array> {
    if (this.down) return new Promise(() => {})
    if (!this.has(address)) {
      const { missMs } = this
      if (missMs === undefined) return new Promise(() => {})
      await new Promise((resolve) => setTimeout(resolve, missMs))
    }
    return super.get(address)
  }
}

function device(deviceId: string): Device {
  return { deviceId, name: deviceId, createdAt: 1, lastSignedInAt: 1 }
}

/** Runs `work` while the clock moves far enough for every wait in it to end. */
async function settled<T>(work: Promise<T>): Promise<T> {
  const outcome = work.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  )
  const LONGEST_WAIT_MS = 10 * ROSTER_EMPTY_CONFIRM_TIMEOUT_MS
  await vi.advanceTimersByTimeAsync(LONGEST_WAIT_MS)
  const result = await outcome
  if ("error" in result) throw result.error
  return result.value
}

describe("the roster on a gateway whose misses are slow", () => {
  const realFetch = globalThis.fetch
  let store: SlowMissStore
  let bee: MockBee
  let target: UploadTarget

  const account = () => ({
    bee,
    accountId: ACCOUNT_ID,
    owner: OWNER,
    encryptionKey: ENCRYPTION_KEY,
  })
  const membership = (deviceId: string, alone: boolean) => ({
    ...account(),
    accountKey: ACCOUNT_KEY,
    device: device(deviceId),
    target,
    alone,
  })

  beforeEach(() => {
    vi.useFakeTimers()
    resetRosterScanCache()
    store = new SlowMissStore()
    bee = new MockBee(store)
    // SOC uploads go through fetch; a GET /soc is not served, as on the gateway.
    mockFetch(store)
    target = { mode: "stamper", bee, stamper: createMockStamper() }
  })

  afterEach(() => {
    vi.useRealTimers()
    globalThis.fetch = realFetch
  })

  it("takes a miss that outlasts the read limit as no answer", async () => {
    expect(SLOW_MISS_MS).toBeGreaterThan(SYNC_READ_TIMEOUT_MS)
    await expect(settled(readRoster(account()))).rejects.toBeInstanceOf(
      RosterScanInconclusiveError,
    )
  })

  it("a device that knows of no other writes the first entry without the answer", async () => {
    expect(await settled(ensureInRoster(membership("first", true)))).toBe(true)

    resetRosterScanCache()
    const roster = await settled(readRoster(account()))
    expect(roster.map((entry) => entry.deviceId)).toEqual(["first"])
  })

  it("a device that has seen a roster entry does not write the first slot again", async () => {
    await settled(ensureInRoster(membership("first", true)))

    // No read answers, and the local account still names no other device.
    store.down = true
    expect(await settled(ensureInRoster(membership("second", true)))).toBe(
      false,
    )

    store.down = false
    resetRosterScanCache()
    const roster = await settled(readRoster(account()))
    expect(roster.map((entry) => entry.deviceId)).toEqual(["first"])
  })

  it("a device that knows of another writes nothing without the answer", async () => {
    expect(await settled(ensureInRoster(membership("second", false)))).toBe(
      false,
    )
    expect(store.size()).toBe(0)
  })

  it("a second device finds the first while the slots after it are slow", async () => {
    await settled(ensureInRoster(membership("first", true)))
    resetRosterScanCache()

    expect(await settled(ensureInRoster(membership("second", false)))).toBe(
      true,
    )
    resetRosterScanCache()
    const roster = await settled(readRoster(account()))
    expect(roster.map((entry) => entry.deviceId).sort()).toEqual([
      "first",
      "second",
    ])
  })

  it("a reader that waits for the late miss learns that the roster is empty", async () => {
    const roster = await settled(
      readRoster({
        ...account(),
        emptyConfirmTimeoutMs: ROSTER_EMPTY_CONFIRM_TIMEOUT_MS,
      }),
    )
    expect(roster).toEqual([])
  })

  it("a reader that waits still has no answer when none comes", async () => {
    store.missMs = undefined
    await expect(
      settled(
        readRoster({
          ...account(),
          emptyConfirmTimeoutMs: ROSTER_EMPTY_CONFIRM_TIMEOUT_MS,
        }),
      ),
    ).rejects.toBeInstanceOf(RosterScanInconclusiveError)
  })
})
