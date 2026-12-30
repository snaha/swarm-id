// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, vi } from "vitest"

import { BusLane, BusLanes, LEASE_STOP_MS, LEASE_WAIT_MS } from "./bus-lease"
import type { LaneMessage } from "./bus-lease"
import { FakeLiveness, makeRoom } from "./bus-lease-test-utils"
import type { BusMessage } from "../bus/messages"

interface Device {
  lane: BusLane
  liveness: FakeLiveness
  sent: LaneMessage[]
  busy: { value: boolean }
  lost: ReturnType<typeof vi.fn<() => void>>
}

let roundCounter = 0

function makeDevice(deviceId: string): Device {
  const liveness = new FakeLiveness(deviceId)
  const sent: LaneMessage[] = []
  const busy = { value: false }
  const lost = vi.fn<() => void>()
  const lane = new BusLane({
    liveness,
    send: (message) => sent.push(message),
    isBusy: (gentle) => gentle || busy.value,
    onLost: lost,
    newRound: () => `round-${++roundCounter}`,
  })
  return { lane, liveness, sent, busy, lost }
}

/** The claim a message belongs to. */
function roundOf(message: LaneMessage): string {
  if (!("round" in message)) throw new Error(`${message.kind} names no claim`)
  return message.round
}

/** The "free" answers `device` gave. */
function answers(device: Pick<Device, "sent">): LaneMessage[] {
  return device.sent.filter(({ kind }) => kind === "free")
}

/** Deliver everything `from` has sent so far to `to`, in order, once. */
function deliver(from: Device, to: Device): void {
  for (const message of from.sent.splice(0)) to.lane.receive(message)
}

/** Let the promises that are ready settle. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

/** Put `device` in possession of the lane, alone in the room. */
function holdAlone(device: Device): void {
  expect(device.lane.claim()).toBe(true)
  expect(device.lane.holds()).toBe(true)
  device.sent.length = 0
}

describe('BusLane — the entry a "free" answer names (#1169)', () => {
  const makeHolderAt = (
    seq: number | undefined,
    referenceHex?: string,
    exact?: boolean,
  ) => {
    const liveness = new FakeLiveness("a")
    const sent: LaneMessage[] = []
    const lane = new BusLane({
      liveness,
      send: (message) => sent.push(message),
      isBusy: () => false,
      published: () =>
        seq === undefined ? undefined : { seq, referenceHex, exact },
    })
    lane.claim()
    sent.length = 0
    return { lane, sent }
  }

  it("a holder that hands over says so when the entry it names is the newest there is", async () => {
    const a = makeHolderAt(7, "ab", true)
    a.lane.receive({ kind: "claim", from: "b", round: "r" })
    await flush()
    expect(answers(a)).toEqual([
      {
        kind: "free",
        from: "a",
        to: "b",
        round: "r",
        seq: 7,
        referenceHex: "ab",
        exact: true,
      },
    ])
  })

  it("a context that does not hold the lane never says the entry it names is the newest", () => {
    const a = makeHolderAt(7, "ab", true)
    a.lane.release()
    a.lane.receive({ kind: "claim", from: "b", round: "r" })
    expect(answers(a)).toEqual([
      {
        kind: "free",
        from: "a",
        to: "b",
        round: "r",
        seq: 7,
        referenceHex: "ab",
      },
    ])
  })

  it("a holder that heard of an entry newer than its own names that one, and not as the newest there is", async () => {
    const sent: LaneMessage[] = []
    const lane = new BusLane({
      liveness: new FakeLiveness("a"),
      send: (message) => sent.push(message),
      isBusy: () => false,
      published: () => ({ seq: 7, referenceHex: "ab", exact: true }),
      heard: () => ({ seq: 9, referenceHex: "cd" }),
    })
    lane.claim()
    sent.length = 0
    lane.receive({ kind: "claim", from: "b", round: "r" })
    await flush()
    expect(answers({ sent })).toEqual([
      {
        kind: "free",
        from: "a",
        to: "b",
        round: "r",
        seq: 9,
        referenceHex: "cd",
      },
    ])
  })

  it("a claimant keeps that the entry it was named is the newest", () => {
    const { lane, liveness, sent } = makeDevice("b")
    liveness.present.add("a")
    lane.claim()
    lane.receive({
      kind: "free",
      from: "a",
      to: "b",
      round: roundOf(sent[0]),
      seq: 7,
      referenceHex: "ab",
      exact: true,
    })
    expect(lane.floor).toEqual({ seq: 7, referenceHex: "ab", exact: true })
  })

  // Two entries can carry one number, and only Swarm says which one counts.
  it("a claimant told of another state under that number looks for itself", () => {
    const { lane, liveness, sent } = makeDevice("b")
    liveness.present.add("a")
    liveness.present.add("c")
    lane.claim()
    const answer = { kind: "free", to: "b", round: roundOf(sent[0]), seq: 7 }
    lane.receive({
      ...answer,
      kind: "free",
      from: "a",
      referenceHex: "ab",
      exact: true,
    })
    lane.receive({ ...answer, kind: "free", from: "c", referenceHex: "cd" })
    expect(lane.floor).toEqual({ seq: 7 })
  })

  it("a holder that hands over names the newest entry it published", async () => {
    const a = makeHolderAt(7)
    a.lane.receive({ kind: "claim", from: "b", round: "r" })
    await flush()
    expect(answers(a)).toEqual([
      { kind: "free", from: "a", to: "b", round: "r", seq: 7 },
    ])
  })

  it("names the entry's reference with it", async () => {
    const a = makeHolderAt(7, "ab")
    a.lane.receive({ kind: "claim", from: "b", round: "r" })
    await flush()
    expect(answers(a)).toEqual([
      {
        kind: "free",
        from: "a",
        to: "b",
        round: "r",
        seq: 7,
        referenceHex: "ab",
      },
    ])
  })

  it("names none when it knows of none", async () => {
    const a = makeHolderAt(undefined)
    a.lane.receive({ kind: "claim", from: "b", round: "r" })
    await flush()
    expect(answers(a)).toEqual([
      { kind: "free", from: "a", to: "b", round: "r" },
    ])
  })

  it("a claimant keeps the highest entry named for its current claim", () => {
    const b = makeDevice("b")
    b.liveness.absentFor = 0
    b.lane.claim()
    const round = roundOf(b.sent[0])
    expect(b.lane.floorSeq).toBe(0)
    b.lane.receive({
      kind: "free",
      from: "a",
      to: "b",
      round,
      seq: 7,
      referenceHex: "ab",
    })
    b.lane.receive({ kind: "free", from: "c", to: "b", round })
    b.lane.receive({ kind: "free", from: "d", to: "b", round: "other", seq: 9 })
    expect(b.lane.floorSeq).toBe(7)
    expect(b.lane.floor).toEqual({ seq: 7, referenceHex: "ab" })

    b.lane.release()
    b.lane.claim()
    expect(b.lane.floorSeq).toBe(0)
  })
})

describe("BusLane — an entry everyone in the room knows of (#1169)", () => {
  /** A holder whose last confirmation is older than anything it asks next. */
  const holder = () => {
    const a = makeDevice("a")
    holdAlone(a)
    a.liveness.answersAtOnce = false
    return a
  }
  const outcome = (settled: Promise<void>) => {
    const state = { value: "pending" }
    settled.then(
      () => (state.value = "settled"),
      () => (state.value = "failed"),
    )
    return state
  }

  it("alone, waits for a round trip with the server made after it asked", async () => {
    const a = holder()
    const state = outcome(a.lane.settle(3, "c3"))
    await flush()
    expect(a.sent).toEqual([
      { kind: "entry", from: "a", seq: 3, referenceHex: "c3" },
    ])
    expect(a.liveness.confirmationsRequested).toBe(1)
    expect(state.value).toBe("pending")

    a.liveness.confirm()
    await flush()
    expect(state.value).toBe("settled")
  })

  it("does not count a round trip begun before it asked", async () => {
    const a = holder()
    const state = outcome(a.lane.settle(3, "c3"))
    a.liveness.confirmEarlier()
    await flush()
    expect(state.value).toBe("pending")

    a.liveness.confirm()
    await flush()
    expect(state.value).toBe("settled")
  })

  it("waits for everyone in the room to say it knows the entry", async () => {
    const a = holder()
    a.liveness.present.add("b")
    a.liveness.present.add("c")
    const state = outcome(a.lane.settle(3, "c3"))
    a.liveness.confirm()
    a.lane.receive({ kind: "known", from: "b", to: "a", seq: 3 })
    // An answer about an earlier entry says nothing of this one.
    a.lane.receive({ kind: "known", from: "c", to: "a", seq: 2 })
    await flush()
    expect(state.value).toBe("pending")

    a.lane.receive({ kind: "known", from: "c", to: "a", seq: 3 })
    await flush()
    expect(state.value).toBe("settled")
  })

  it("tells the room again with every confirmation, and stops waiting for a context that left", async () => {
    const a = holder()
    a.liveness.present.add("b")
    const state = outcome(a.lane.settle(3, "c3"))
    a.sent.length = 0
    a.liveness.confirm()
    await flush()
    expect(a.sent).toEqual([
      { kind: "entry", from: "a", seq: 3, referenceHex: "c3" },
    ])
    expect(state.value).toBe("pending")

    a.liveness.present.delete("b")
    a.liveness.confirm()
    await flush()
    expect(state.value).toBe("settled")
  })

  it("fails when the lane goes first", async () => {
    const a = holder()
    a.liveness.present.add("b")
    const state = outcome(a.lane.settle(3, "c3"))
    a.liveness.id = "a-reconnected"
    a.liveness.confirm()
    await flush()
    expect(state.value).toBe("failed")
  })

  it("fails for a context that does not hold the lane", async () => {
    const a = makeDevice("a")
    const state = outcome(a.lane.settle(3, "c3"))
    await flush()
    expect(state.value).toBe("failed")
    expect(a.sent).toEqual([])
  })
})

describe("BusLane — a device on its own", () => {
  it("takes the lane once everyone has been absent long enough", () => {
    const a = makeDevice("a")
    a.liveness.absentFor = LEASE_WAIT_MS - 1
    expect(a.lane.claim()).toBe(true)
    expect(a.lane.holds()).toBe(false)

    a.liveness.absentFor = LEASE_WAIT_MS
    a.liveness.confirm()
    expect(a.lane.holds()).toBe(true)
  })

  it("does not claim while its connection is unconfirmed", () => {
    const a = makeDevice("a")
    a.liveness.confirmedAgo = LEASE_STOP_MS
    expect(a.lane.claim()).toBe(false)
    expect(a.sent).toEqual([])
  })

  it("does not take the lane while its connection is unconfirmed", () => {
    const a = makeDevice("a")
    a.liveness.absentFor = 0
    a.lane.claim()
    a.liveness.absentFor = Infinity
    a.liveness.confirmedAgo = LEASE_STOP_MS
    a.lane.receive({
      kind: "free",
      from: "b",
      to: "a",
      round: roundOf(a.sent[0]),
    })
    // Confirmed again without another answer: the lane was not taken meanwhile.
    a.liveness.confirmedAgo = 0
    a.liveness.absentFor = 0
    expect(a.lane.holds()).toBe(false)
    expect(a.lane.claiming).toBe(true)
  })

  it("asks again on every confirmation while it waits", () => {
    const a = makeDevice("a")
    a.liveness.absentFor = 0
    a.lane.claim()
    a.liveness.confirm()
    expect(a.sent.filter((m) => m.kind === "claim")).toHaveLength(2)
    expect(a.sent[0]).toEqual(a.sent[1])
  })
})

describe("BusLane — holding", () => {
  it("stops holding once its connection has gone unconfirmed too long", () => {
    const a = makeDevice("a")
    holdAlone(a)
    a.liveness.confirmedAgo = LEASE_STOP_MS - 1
    expect(a.lane.holds()).toBe(true)
    a.liveness.confirmedAgo = LEASE_STOP_MS
    expect(a.lane.holds()).toBe(false)
    expect(a.lane.suspended).toBe(true)
  })

  // The same connection, so this device was in the room all along, and it
  // gave no claim a "free": nobody can have taken the lane during the gap.
  it("holds again once the same connection is confirmed after a gap", () => {
    const a = makeDevice("a")
    holdAlone(a)
    a.liveness.confirmedAgo = LEASE_STOP_MS
    expect(a.lane.holds()).toBe(false)
    a.liveness.confirm(LEASE_STOP_MS)
    expect(a.lane.holds()).toBe(true)
    expect(a.lost).not.toHaveBeenCalled()
  })

  it("holds nothing on a new connection", () => {
    const a = makeDevice("a")
    holdAlone(a)
    a.liveness.id = "a2"
    a.liveness.confirm()
    expect(a.lane.holds()).toBe(false)
    expect(a.lane.suspended).toBe(false)
    expect(a.lost).toHaveBeenCalledTimes(1)
  })

  it("keeps holding across a gap shorter than the limit", () => {
    const a = makeDevice("a")
    holdAlone(a)
    a.liveness.confirm(LEASE_STOP_MS - 1)
    expect(a.lane.holds()).toBe(true)
  })

  it("gives the lane up on release, without reporting a loss", () => {
    const a = makeDevice("a")
    holdAlone(a)
    a.lane.release()
    expect(a.lane.holds()).toBe(false)
    expect(a.lost).not.toHaveBeenCalled()
  })
})

describe("BusLane — two devices", () => {
  function pair(): { a: Device; b: Device } {
    const a = makeDevice("a")
    const b = makeDevice("b")
    a.liveness.present.add("b")
    b.liveness.present.add("a")
    return { a, b }
  }

  it("takes the lane when the other device says it is free", () => {
    const { a, b } = pair()
    a.lane.claim()
    expect(a.lane.holds()).toBe(false)
    deliver(a, b)
    deliver(b, a)
    expect(a.lane.holds()).toBe(true)
  })

  it("does not count an answer of free from a device that then says held", () => {
    const { a } = pair()
    a.liveness.absentFor = 0
    a.lane.claim()
    const round = roundOf(a.sent[0])
    a.lane.receive({ kind: "free", from: "b", to: "a", round })
    a.lane.receive({ kind: "held", from: "b", to: "a", round })
    a.liveness.absentFor = Infinity
    a.liveness.confirm()
    expect(a.lane.holds()).toBe(false)
  })

  it("does not take the lane while a present device has not answered", () => {
    const { a } = pair()
    a.lane.claim()
    a.liveness.confirm()
    expect(a.lane.holds()).toBe(false)
  })

  it("hands over when idle, and says it lost the lane", () => {
    const { a, b } = pair()
    a.liveness.present.clear()
    holdAlone(a)
    a.liveness.present.add("b")

    b.lane.claim()
    deliver(b, a)
    expect(a.lane.holds()).toBe(false)
    expect(a.lost).toHaveBeenCalledTimes(1)

    deliver(a, b)
    expect(b.lane.holds()).toBe(true)
  })

  it("keeps the lane while it is writing, and says so", async () => {
    const { a, b } = pair()
    a.liveness.present.clear()
    holdAlone(a)
    a.liveness.present.add("b")
    a.busy.value = true

    b.lane.claim()
    expect(b.lane.knownHeld).toBe(false)
    deliver(b, a)
    await flush()

    expect(a.sent.map((message) => message.kind)).toEqual(["held"])
    expect(a.lane.holds()).toBe(true)
    deliver(a, b)
    expect(b.lane.holds()).toBe(false)
    // The claimant now knows that waiting will not free this lane.
    expect(b.lane.knownHeld).toBe(true)
  })

  it("lets the lower device id win when both claim at once", () => {
    const { a, b } = pair()
    a.lane.claim()
    b.lane.claim()
    deliver(a, b)
    deliver(b, a)
    expect(a.lane.holds()).toBe(true)
    expect(b.lane.holds()).toBe(false)
    expect(b.lane.claiming).toBe(false)
  })

  // Asking again at once would knock the winner's rivals down in turn, and
  // with several contexts the claims never settle.
  it("does not ask again after losing a tie until its connection is next confirmed", () => {
    const { a, b } = pair()
    a.lane.claim()
    b.lane.claim()
    deliver(a, b)
    expect(b.lane.claiming).toBe(false)

    expect(b.lane.claim()).toBe(false)
    b.liveness.confirm()
    expect(b.lane.claim()).toBe(true)
  })

  // A starved tab wakes to the claims that queued up, before the answer
  // from the server that it is still connected.
  it("leaves a claim unanswered while its confirmation is overdue, and keeps the lane", () => {
    const { a, b } = pair()
    a.liveness.present.clear()
    holdAlone(a)
    a.liveness.present.add("b")
    a.liveness.confirmedAgo = LEASE_STOP_MS

    b.lane.claim()
    deliver(b, a)
    expect(a.sent).toEqual([])
    expect(b.lane.holds()).toBe(false)
    a.liveness.confirm(LEASE_STOP_MS)
    expect(a.lane.holds()).toBe(true)
    expect(a.lost).not.toHaveBeenCalled()
  })

  it("answers a claim as free on a new connection", () => {
    const { a, b } = pair()
    a.liveness.present.clear()
    holdAlone(a)
    a.liveness.present.add("b")
    a.liveness.id = "a2"

    b.lane.claim()
    deliver(b, a)
    expect(a.sent.map((m) => m.kind)).toEqual(["free"])
    expect(a.lost).toHaveBeenCalledTimes(1)
  })
})

// Each of these removes a rule the model shows to be necessary
// (ShortWait / NoRoundMatch / NoContactReset in `models/bus-lease`).
describe("BusLane — saying that a claim is over", () => {
  const overs = (device: Device) =>
    device.sent.flatMap((message) =>
      message.kind === "over" ? [message.held] : [],
    )

  it("says so once when it gives a claim up, and when it stops holding", () => {
    const a = makeDevice("a")
    a.liveness.absentFor = 0
    a.lane.claim()
    a.lane.release()
    a.lane.release()
    expect(overs(a)).toEqual([false])

    a.liveness.absentFor = LEASE_WAIT_MS
    holdAlone(a)
    a.lane.release()
    expect(overs(a)).toEqual([true])
  })

  it("says so when it stands down, and when it hands over", () => {
    const b = makeDevice("b")
    b.liveness.absentFor = 0
    b.lane.claim()
    b.lane.receive({ kind: "claim", from: "a", round: "r" })
    expect(overs(b)).toEqual([false])

    const a = makeDevice("a")
    holdAlone(a)
    a.lane.receive({ kind: "claim", from: "b", round: "r" })
    expect(overs(a)).toEqual([true])
  })

  it("says nothing under a name it no longer has", () => {
    const a = makeDevice("a")
    holdAlone(a)
    a.liveness.id = "a-again"
    expect(a.lane.holds()).toBe(false)
    expect(overs(a)).toEqual([])
  })
})

describe("BusLane — rules the model depends on", () => {
  it("waits at least as long as a holder may stay unconfirmed", () => {
    expect(LEASE_WAIT_MS).toBeGreaterThanOrEqual(LEASE_STOP_MS)
  })

  it("ignores an answer to an earlier claim", () => {
    const a = makeDevice("a")
    const b = makeDevice("b")
    a.liveness.present.add("b")

    a.lane.claim()
    deliver(a, b)
    const stale = b.sent.splice(0)
    a.lane.release()
    a.lane.claim()
    for (const message of stale) a.lane.receive(message)

    expect(a.lane.holds()).toBe(false)
  })

  it("ignores an answer addressed to another device", () => {
    const a = makeDevice("a")
    a.liveness.present.add("b")
    a.lane.claim()
    const round = roundOf(a.sent[0])
    a.lane.receive({ kind: "free", from: "b", to: "c", round })
    expect(a.lane.holds()).toBe(false)
  })

  it("counts a device it has never heard of as present", () => {
    const a = makeDevice("a")
    const b = makeDevice("b")
    a.liveness.present.add("b")
    a.liveness.present.add("stranger")

    a.lane.claim()
    deliver(a, b)
    deliver(b, a)
    expect(a.lane.holds()).toBe(false)
  })
})

describe("BusLane — a gentle claim", () => {
  it("leaves an idle holder where it is, until the claimant insists", async () => {
    const a = makeDevice("a")
    const b = makeDevice("b")
    holdAlone(a)
    a.liveness.present.add("b")
    b.liveness.present.add("a")
    const asked: boolean[] = []

    expect(b.lane.claim({ gentle: true })).toBe(true)
    asked.push(b.sent[0].kind === "claim" && b.sent[0].gentle === true)
    deliver(b, a)
    await flush()
    expect(a.lane.holds()).toBe(true)
    deliver(a, b)
    expect(b.lane.knownHeld).toBe(true)

    b.lane.insist()
    asked.push(b.sent[0].kind === "claim" && b.sent[0].gentle === true)
    deliver(b, a)
    await flush()
    deliver(a, b)

    expect(asked).toEqual([true, false])
    expect(a.lane.holds()).toBe(false)
    expect(b.lane.holds()).toBe(true)
  })

  it("does not count a holder that has left the room", () => {
    const a = makeDevice("a")
    const b = makeDevice("b")
    holdAlone(a)
    a.liveness.present.add("b")
    b.liveness.present.add("a").add("c")

    b.lane.claim({ gentle: true })
    deliver(b, a)
    deliver(a, b)
    expect(b.lane.knownHeld).toBe(true)

    // "c" has not answered yet, and may be the next holder or none.
    b.liveness.present.delete("a")
    expect(b.lane.knownHeld).toBe(false)
  })

  it("takes a lane nobody holds at once", () => {
    const a = makeDevice("a")
    const b = makeDevice("b")
    a.liveness.present.add("b")
    b.liveness.present.add("a")

    expect(b.lane.claim({ gentle: true })).toBe(true)
    deliver(b, a)
    deliver(a, b)

    expect(b.lane.holds()).toBe(true)
  })
})

describe("BusLane — a connection that is replaced", () => {
  it("holds nothing under a new name", () => {
    const a = makeDevice("a")
    holdAlone(a)

    a.liveness.id = "a-again"

    expect(a.lane.holds()).toBe(false)
    expect(a.lost).toHaveBeenCalledTimes(1)
  })

  it("drops a claim made under its earlier name when an answer arrives", () => {
    const a = makeDevice("a")
    const b = makeDevice("b")
    a.liveness.present.add("b")
    b.liveness.present.add("a")
    expect(a.lane.claim()).toBe(true)
    deliver(a, b)

    a.liveness.id = "a-again"
    deliver(b, a)

    // The claim was made on a connection that is gone: it is dropped.
    expect(a.lane.holds()).toBe(false)
    expect(a.lane.claiming).toBe(false)
  })

  // Over BroadcastChannel nothing checks the name on a message: an idle
  // holder would hand its lane to a context that no longer exists.
  it("sends no claim under its earlier name once it is confirmed under a new one", () => {
    const a = makeDevice("a")
    a.liveness.present.add("b")
    expect(a.lane.claim()).toBe(true)
    a.sent.length = 0

    a.liveness.id = "a-again"
    a.liveness.confirm()

    expect(a.sent).toEqual([])
    expect(a.lane.claiming).toBe(false)
  })

  it("cannot claim without a name", () => {
    const a = makeDevice("a")
    a.liveness.id = undefined
    expect(a.lane.claim()).toBe(false)
  })
})

const LANE = { accountId: "aa".repeat(20), batchId: "bb".repeat(32) }
/** Hooks of a lane in a browser of its own. */
const idle = () => ({
  deviceId: crypto.randomUUID(),
  isBusy: () => false,
})

describe("BusLanes", () => {
  it("answers a claim of a lane it never opened, so the claimant is not kept waiting", () => {
    const { join } = makeRoom()
    const lanes = new BusLanes(join("a"))
    new BusLanes(join("b"))

    const lane = lanes.open({ ...LANE, partition: 0 }, idle())
    expect(lane.claim()).toBe(true)

    expect(lane.holds()).toBe(true)
  })

  // It answers through that lane, and the answer counts as any other: the
  // claim may take the lane, so the hold it knew of may not be the last.
  it("a context with a lane of its own does not go on with a hold after it answered a claim as free", () => {
    vi.useFakeTimers()
    try {
      const { join } = makeRoom()
      const key = { ...LANE, partition: 0 }
      const b = new BusLanes(join("b"))
      b.open(key, idle())
      vi.advanceTimersByTime(LEASE_WAIT_MS)
      const question = b.askWhoHolds(key, "hold-1")
      expect(question).toBeDefined()
      b.learnHold(key, question!, { peer: "a", hold: "hold-1" })
      expect(b.canContinue(key)).toBe(true)

      new BusLanes(join("c")).open(key, idle()).claim()

      expect(b.canContinue(key)).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it("a context that hears of an entry says so, and names it to whoever claims the lane", async () => {
    const { join } = makeRoom()
    const holder = join("a")
    const a = new BusLanes(holder)
    const b = new BusLanes(join("b"))
    const key = { ...LANE, partition: 0 }
    const held = a.open(key, {
      deviceId: crypto.randomUUID(),
      isBusy: () => true,
    })
    expect(held.claim()).toBe(true)

    const settled = held.settle(5, "e5")
    holder.liveness.confirm()
    await settled

    // B never opened the lane; a lane it opens now starts from what it heard.
    const c = new BusLanes(join("c"))
    const late = c.open(key, idle())
    a.close(key)
    expect(late.claim()).toBe(true)
    expect(late.holds()).toBe(true)
    expect(late.floor).toEqual({ seq: 5, referenceHex: "e5" })
    expect(b.open(key, idle()).floor).toEqual({ seq: 5, referenceHex: "e5" })
  })

  // Two entries can carry one number; Bee serves one of them. Whoever is
  // named the number alone reads the entry instead of trusting either state.
  it("two contexts naming different states for one entry leave the number alone", () => {
    const { join } = makeRoom()
    const key = { ...LANE, partition: 0 }
    const first = join("a")
    new BusLanes(first).open(key, {
      ...idle(),
      published: () => ({ seq: 5, referenceHex: "e5" }),
    })
    const lane = new BusLanes(join("b")).open(key, idle())
    first.liveness.confirm()
    expect(lane.floor).toEqual({ seq: 5, referenceHex: "e5" })

    // Joins after the first told the room, with another state at the number.
    const second = join("c")
    new BusLanes(second).open(key, {
      ...idle(),
      published: () => ({ seq: 5, referenceHex: "f5" }),
    })
    second.liveness.confirm()
    expect(lane.floor).toEqual({ seq: 5 })

    // Hearing the first again does not bring its state back.
    first.liveness.id = "a2"
    first.liveness.confirm()
    expect(lane.floor).toEqual({ seq: 5 })
  })

  it("a context tells the room the newest entry it knows once per connection (#1172)", () => {
    const { join } = makeRoom()
    const key = { ...LANE, partition: 0 }
    const known = join("a")
    const a = new BusLanes(known)
    a.open(key, {
      ...idle(),
      published: () => ({ seq: 5, referenceHex: "e5" }),
    })
    const heard: BusMessage[] = []
    const listener = join("b")
    listener.subscribe((message) => heard.push(message))
    const b = new BusLanes(listener)

    known.liveness.confirm()
    known.liveness.confirm()

    expect(heard.filter((message) => message.type === "lane-seq")).toEqual([
      expect.objectContaining({ from: "a", seq: 5, referenceHex: "e5" }),
    ])
    expect(b.open(key, idle()).floor).toEqual({ seq: 5, referenceHex: "e5" })

    known.liveness.id = "a2"
    known.liveness.confirm()
    expect(heard.filter((message) => message.type === "lane-seq")).toHaveLength(
      2,
    )
  })

  it("a holder told of an entry newer than any it knows stops holding, and takes the lane again from that entry (#1172)", () => {
    const { join } = makeRoom()
    const key = { ...LANE, partition: 0 }
    const onLost = vi.fn()
    const holder = new BusLanes(join("x")).open(key, {
      deviceId: crypto.randomUUID(),
      isBusy: () => true,
      onLost,
    })
    expect(holder.claim()).toBe(true)
    expect(holder.holds()).toBe(true)

    const late = join("y")
    new BusLanes(late).open(key, {
      ...idle(),
      published: () => ({ seq: 5, referenceHex: "e5" }),
    })
    late.liveness.confirm()

    expect(holder.holds()).toBe(false)
    expect(onLost).toHaveBeenCalledTimes(1)
    expect(holder.claim()).toBe(true)
    expect(holder.holds()).toBe(true)
    expect(holder.floor).toEqual({ seq: 5, referenceHex: "e5" })
  })

  it("a holder told of an entry it already knows keeps the lane", () => {
    const { join } = makeRoom()
    const key = { ...LANE, partition: 0 }
    const pointer = { seq: 5, referenceHex: "e5" }
    const holder = new BusLanes(join("x")).open(key, {
      deviceId: crypto.randomUUID(),
      isBusy: () => true,
      published: () => pointer,
    })
    expect(holder.claim()).toBe(true)

    const late = join("y")
    new BusLanes(late).open(key, { ...idle(), published: () => pointer })
    late.liveness.confirm()

    expect(holder.holds()).toBe(true)
  })

  it("answers the claimant alone, not the whole room", () => {
    const { join } = makeRoom()
    const a = new BusLanes(join("a"))
    new BusLanes(join("b"))
    const bystander = join("c")
    const seen: string[] = []
    bystander.subscribe((message) => seen.push(message.type))
    new BusLanes(bystander)

    expect(a.open({ ...LANE, partition: 0 }, idle()).claim()).toBe(true)
    expect(seen).toEqual(["lane-claim"])
  })

  it("keeps the lanes of one bus apart", () => {
    const { join } = makeRoom()
    const a = new BusLanes(join("a"))
    const b = new BusLanes(join("b"))
    const held = b.open(
      { ...LANE, partition: 0 },
      { deviceId: crypto.randomUUID(), isBusy: () => true },
    )
    b.open({ ...LANE, partition: 1 }, idle())
    expect(held.claim()).toBe(true)
    expect(held.holds()).toBe(true)

    // Lane 0 is held by a busy context; lane 1 is not held.
    const zero = a.open({ ...LANE, partition: 0 }, idle())
    const one = a.open({ ...LANE, partition: 1 }, idle())
    expect(zero.claim()).toBe(true)
    expect(one.claim()).toBe(true)

    expect(zero.holds()).toBe(false)
    expect(one.holds()).toBe(true)
    expect(held.holds()).toBe(true)
  })

  it("drops a message that names a sender other than the one that delivered it", () => {
    const { join, deliverTo } = makeRoom()
    const a = new BusLanes(join("a"))
    new BusLanes(join("b"))
    const held = a.open({ ...LANE, partition: 0 }, idle())
    expect(held.claim()).toBe(true)
    expect(held.holds()).toBe(true)

    const claim = {
      type: "lane-claim" as const,
      ...LANE,
      partition: 0,
      from: "c",
      device: "device-c",
      round: "0".repeat(16),
    }
    // Delivered by B but naming C: A must not hand over for it.
    deliverTo("a", claim, "b")
    expect(held.holds()).toBe(true)

    // The same claim from the context it names is answered.
    deliverTo("a", claim, "c")
    expect(held.holds()).toBe(false)
  })

  it("gives up a lane when it is closed", () => {
    const { join } = makeRoom()
    const a = new BusLanes(join("a"))
    const b = new BusLanes(join("b"))
    const key = { ...LANE, partition: 0 }
    const held = a.open(key, {
      deviceId: crypto.randomUUID(),
      isBusy: () => true,
    })
    expect(held.claim()).toBe(true)

    a.close(key)
    const next = b.open(key, idle())
    expect(next.claim()).toBe(true)

    expect(next.holds()).toBe(true)
  })

  // A browser has one lane of a batch at a time (#1178).
  describe("two contexts of one browser", () => {
    const key = (partition: number) => ({ ...LANE, partition })
    const open = (
      lanes: BusLanes,
      partition: number,
      hooks: { onSuperseded?: () => void } = {},
    ) =>
      lanes.open(key(partition), {
        deviceId: "one-browser",
        isBusy: () => true,
        ...hooks,
      })

    it("a writing holder gives its lane up for a claim of the batch's other lane, then answers", () => {
      const { join } = makeRoom()
      const a = new BusLanes(join("a"))
      const b = new BusLanes(join("b"))
      const held = open(a, 0, { onSuperseded: () => held.release() })
      expect(held.claim()).toBe(true)

      const other = open(b, 1)
      other.claim()

      expect(held.holds()).toBe(false)
      expect(other.holds()).toBe(true)
    })

    it("a holder that cannot give its lane up yet leaves the claim unanswered", () => {
      const { join } = makeRoom()
      const a = new BusLanes(join("a"))
      const onSuperseded = vi.fn()
      const held = open(a, 0, { onSuperseded })
      held.claim()

      const busB = join("b")
      const other = open(new BusLanes(busB), 1)
      other.claim()
      expect(onSuperseded).toHaveBeenCalled()
      expect(other.holds()).toBe(false)

      held.release()
      // The claimant asks again with each confirmation.
      busB.liveness.confirm()
      expect(other.holds()).toBe(true)
    })

    it("of two that claim different lanes at once, only the lower id gets one", () => {
      const { join } = makeRoom()
      const busA = join("a")
      const busB = join("b")
      // Both still see somebody who has not answered.
      busA.liveness.present.add("silent")
      busB.liveness.present.add("silent")
      const first = open(new BusLanes(busA), 0)
      const second = open(new BusLanes(busB), 1)
      second.claim()
      first.claim()
      expect(second.claiming).toBe(false)

      busA.liveness.present.delete("silent")
      busB.liveness.present.delete("silent")
      busA.liveness.confirm()
      expect(first.holds()).toBe(true)
      busB.liveness.confirm()
      second.claim()
      expect(second.holds()).toBe(false)
    })

    it("leaves the lanes of other batches alone", () => {
      const { join } = makeRoom()
      const a = new BusLanes(join("a"))
      const held = open(a, 0)
      held.claim()

      const b = new BusLanes(join("b"))
      const other = b.open(
        { ...key(1), batchId: "cc".repeat(32) },
        { deviceId: "one-browser", isBusy: () => false },
      )
      other.claim()

      expect(other.holds()).toBe(true)
      expect(held.holds()).toBe(true)
    })
  })
})
