// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { LEASE_WAIT_MS } from "./bus-lease"
import { FakeLiveness } from "./bus-lease-test-utils"
import { KnownHolds } from "./known-holds"

// The rules of "A new leader takes over" in models/bus-lease/README.md; each
// test names the one whose absence loses an acknowledged upload there.
describe("KnownHolds", () => {
  const LANE = "lane"
  const LEADER = { peer: "leader", hold: "hold-1" }
  let liveness: FakeLiveness
  let holds: KnownHolds

  beforeEach(() => {
    vi.useFakeTimers()
    liveness = new FakeLiveness("self")
    liveness.present = new Set(["leader", "other"])
    holds = new KnownHolds(liveness)
    vi.advanceTimersByTime(LEASE_WAIT_MS)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** Ask, and hear the leader say that it holds the lane. */
  function hear(leader = LEADER) {
    const question = holds.ask(LANE)
    if (question) holds.learn(LANE, question, leader)
  }

  it("continues a hold it heard of from its holder, once", () => {
    expect(holds.take(LANE)).toBeUndefined()
    hear()
    expect(holds.take(LANE)).toBe("hold-1")
    // ForgetOld: it has held the lane itself since.
    expect(holds.take(LANE)).toBeUndefined()
  })

  it("does not while a claim it answered may still be open (OpenAnswers)", () => {
    holds.answered(LANE, "other", "r1")
    hear()
    expect(holds.take(LANE)).toBeUndefined()
  })

  it("does after an answer given since, if that claim ended without the lane", () => {
    hear()
    holds.answered(LANE, "other", "r1")
    holds.over(LANE, "other", "r1", false)
    expect(holds.take(LANE)).toBe("hold-1")
  })

  it("does not when that claim took the lane, until it hears of the next hold (Untaken)", () => {
    hear()
    holds.answered(LANE, "other", "r1")
    holds.over(LANE, "other", "r1", true)
    expect(holds.take(LANE)).toBeUndefined()

    hear({ peer: "leader", hold: "hold-2" })
    expect(holds.take(LANE)).toBe("hold-2")
  })

  it("forgets its answers to the holder itself, given before it asked", () => {
    holds.answered(LANE, "leader", "r1")
    hear()
    expect(holds.take(LANE)).toBe("hold-1")

    const question = holds.ask(LANE)!
    holds.answered(LANE, "leader", "r2")
    holds.learn(LANE, question, LEADER)
    expect(holds.take(LANE)).toBeUndefined()
  })

  it("counts a claim as over only if it was when it asked", () => {
    holds.answered(LANE, "other", "r1")
    const question = holds.ask(LANE)!
    holds.over(LANE, "other", "r1", true)
    holds.learn(LANE, question, LEADER)
    expect(holds.take(LANE)).toBeUndefined()
  })

  it("forgets its answers to a context gone too long to use them", () => {
    holds.answered(LANE, "other", "r1")
    liveness.present.delete("other")
    liveness.absentFor = LEASE_WAIT_MS - 1
    hear()
    expect(holds.take(LANE)).toBeUndefined()

    liveness.absentFor = LEASE_WAIT_MS
    hear()
    expect(holds.take(LANE)).toBe("hold-1")
  })

  it("does not on another connection than the one it heard on (SameLink)", () => {
    hear()
    liveness.id = "self-again"
    expect(holds.take(LANE)).toBeUndefined()

    liveness.id = "self"
    const question = holds.ask(LANE)!
    liveness.id = "self-again"
    holds.learn(LANE, question, LEADER)
    expect(holds.take(LANE)).toBeUndefined()
  })

  it("does not ask before everyone can know of its connection (Settled)", () => {
    liveness.id = "self-again"
    liveness.confirm()
    expect(holds.ask(LANE)).toBeUndefined()
    vi.advanceTimersByTime(LEASE_WAIT_MS - 1)
    expect(holds.ask(LANE)).toBeUndefined()
    vi.advanceTimersByTime(1)
    expect(holds.ask(LANE)).toBeDefined()
  })

  it("says when asking again would help", () => {
    expect(holds.shouldAsk(LANE, "hold-1")).toBe(true)
    hear()
    expect(holds.shouldAsk(LANE, "hold-1")).toBe(false)
    expect(holds.shouldAsk(LANE, "hold-2")).toBe(true)
    holds.answered(LANE, "other", "r1")
    expect(holds.shouldAsk(LANE, "hold-1")).toBe(true)
  })
})
