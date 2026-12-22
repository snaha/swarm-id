// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BatchFollower, CONTINUE_WITHIN_MS } from "./batch-follower"
import type { SlotMessage } from "./slot-messages"
import { PartitionLeaseLostError } from "../utils/batch-utilization"

const CHECK_MS = 1000
const VALID_MS = 5000

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

/** A follower with one upload open in the hold "old". */
async function uploading() {
  const sent: SlotMessage[] = []
  const follower = new BatchFollower({
    send: (message) => sent.push(message),
    errorOf: (_reason, message) => new Error(message),
    onLeaderChange: () => {},
    onLeaderSilent: () => true,
  })
  const upload = follower.begin("block")
  const opened = upload.open()
  follower.receive({ type: "opened", upload: upload.id, hold: "old" })
  await opened
  const asks = () => sent.filter((message) => message.type === "ask")
  const grant = (request: number, slot: number) =>
    follower.receive({
      type: "granted",
      upload: upload.id,
      request,
      slots: [slot],
      counters: [slot + 1],
      validForMs: VALID_MS,
    })
  return { follower, upload, asks, grant }
}

describe("BatchFollower — an upload that waits to be acknowledged", () => {
  // A leader says "opened" again for an upload it knows that asks to be
  // opened, and that says nothing of its counter.
  it("is not acknowledged by hearing again that it is open", async () => {
    const { follower, upload } = await uploading()
    const acknowledged = vi.fn()
    void upload.commit().then(acknowledged)

    follower.receive({ type: "opened", upload: upload.id, hold: "old" })
    await vi.advanceTimersByTimeAsync(0)
    expect(acknowledged).not.toHaveBeenCalled()

    follower.receive({ type: "committed", upload: upload.id })
    await vi.advanceTimersByTimeAsync(0)
    expect(acknowledged).toHaveBeenCalled()
  })
})

describe("BatchFollower — an upload that is failed", () => {
  const LANE = { partition: 0, hold: "old", readOnly: false }

  // A leader that was frozen can answer for an upload after another leads.
  it("takes it from the leader it has, and from no other", async () => {
    const { follower, upload } = await uploading()
    follower.receive({ type: "leading", leader: "next", ...LANE })
    const failed = vi.fn()
    upload.assignSlot(3).catch(failed)
    const failure = {
      upload: upload.id,
      reason: "lane-lost" as const,
      message: "",
    }

    follower.receive({ type: "failed", leader: "gone", ...failure })
    await vi.advanceTimersByTimeAsync(0)
    expect(failed).not.toHaveBeenCalled()

    follower.receive({ type: "failed", leader: "next", ...failure })
    await vi.advanceTimersByTimeAsync(0)
    expect(failed).toHaveBeenCalled()
  })
})

describe("BatchFollower — an upload that is failed, before and by itself", () => {
  const failure = { reason: "not-connected" as const, message: "" }

  // A leader with no confirmed connection does not say that it leads, and
  // says "failed" once.
  it("takes it from any leader while no leader has opened it", async () => {
    const follower = new BatchFollower({
      send: () => {},
      errorOf: (_reason, message) => new Error(message),
      onLeaderChange: () => {},
      onLeaderSilent: () => true,
    })
    follower.receive({
      type: "leading",
      leader: "gone",
      partition: 0,
      hold: "old",
      readOnly: false,
    })
    const upload = follower.begin("block")
    const failed = vi.fn()
    upload.open().catch(failed)

    follower.receive({
      type: "failed",
      leader: "next",
      upload: upload.id,
      ...failure,
    })
    await vi.advanceTimersByTimeAsync(0)

    expect(failed).toHaveBeenCalled()
  })

  it("takes it from its own context once that leads, and from no other", async () => {
    const { follower, upload } = await uploading()
    follower.ledHere("me")
    const failed = vi.fn()
    upload.assignSlot(3).catch(failed)

    follower.receive({
      type: "failed",
      leader: "gone",
      upload: upload.id,
      ...failure,
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(failed).not.toHaveBeenCalled()

    follower.receive({
      type: "failed",
      leader: "me",
      upload: upload.id,
      ...failure,
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(failed).toHaveBeenCalled()
  })
})

describe("BatchFollower — an upload whose leader is gone", () => {
  it("takes no slot of a hold it has reported on, and asks the next one for it", async () => {
    const { follower, upload, asks, grant } = await uploading()
    const taken = vi.fn()
    const slot = upload.assignSlot(3)
    void slot.then(taken)
    await vi.advanceTimersByTimeAsync(0)
    expect(asks()).toHaveLength(1)

    expect(follower.report("old")).toMatchObject([{ buckets: [] }])
    grant(asks()[0].request, 7)
    await vi.advanceTimersByTimeAsync(0)
    expect(taken).not.toHaveBeenCalled()

    follower.receive({ type: "opened", upload: upload.id, hold: "new" })
    expect(asks()).toHaveLength(2)
    expect(asks()[1]).toMatchObject({ hold: "new", buckets: [3] })
    grant(asks()[1].request, 8)
    expect(await slot).toBe(8)
  })

  it("asks for nothing between its report and the next hold", async () => {
    const { follower, upload, asks } = await uploading()
    follower.report("old")
    void upload.assignSlot(3)
    await vi.advanceTimersByTimeAsync(0)
    expect(asks()).toHaveLength(0)

    follower.receive({ type: "opened", upload: upload.id, hold: "new" })
    expect(asks()).toMatchObject([{ hold: "new", buckets: [3] }])
  })

  it("reports the highest counter it was given per bucket, and nothing of another hold", async () => {
    const { follower, upload, asks, grant } = await uploading()
    for (const slot of [4, 5]) {
      const given = upload.assignSlot(3)
      await vi.advanceTimersByTimeAsync(0)
      grant(asks().at(-1)!.request, slot)
      await given
    }

    expect(follower.report("other")).toEqual([])
    expect(follower.report("old")).toMatchObject([
      { hold: "old", buckets: [3], counters: [6] },
    ])
  })

  it("fails when no leader has gone on with it for long enough", async () => {
    const { upload } = await uploading()
    const failed = vi.fn()
    upload.assignSlot(3).catch(failed)

    await vi.advanceTimersByTimeAsync(CONTINUE_WITHIN_MS - CHECK_MS)
    expect(failed).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(CHECK_MS)
    expect(failed).toHaveBeenCalledWith(expect.any(PartitionLeaseLostError))
  })
})
