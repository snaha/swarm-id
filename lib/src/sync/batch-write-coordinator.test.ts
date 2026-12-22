// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PrivateKey } from "@ethersphere/bee-js"

/** What each context's `LaneState` does, set by the test. */
const laneState = vi.hoisted(() => ({
  /** The counter `resume` returns; `undefined` = the state cannot be read. */
  resume: (() => new Uint32Array(8)) as () => Uint32Array | undefined,
  resumed: [] as number[],
  /** The `floor` each `resume` was called with. */
  floors: [] as number[],
  /** The reference each `resume` was called with. */
  floorReferences: [] as (string | undefined)[],
  /** Whether each `resume` was told its entry is the newest there is. */
  floorExact: [] as (boolean | undefined)[],
  /** What each context's lane state says it published. */
  publishedSeq: undefined as number | undefined,
  published: [] as number[],
  /** The counter each `publish` was given, as it is when the publish ends. */
  publishedCounters: [] as Uint32Array[],
  publishError: undefined as Error | undefined,
  /** Runs inside `resume`, before it returns. */
  duringResume: undefined as (() => void | Promise<void>) | undefined,
  /** Runs inside `publish`, with the caller's "is the lane still mine?". */
  duringPublish: undefined as
    | ((stillHeld: () => Promise<boolean>) => void | Promise<void>)
    | undefined,
}))

vi.mock("./lane-state", () => ({
  LaneState: class {
    constructor(private readonly opts: { partition: number }) {}
    get publishedSeq(): number | undefined {
      return laneState.publishedSeq
    }
    get publishedPointer() {
      const seq = laneState.publishedSeq
      return seq === undefined
        ? undefined
        : { seq, referenceHex: `ref${seq}`, exact: true }
    }
    async resume(
      floor: number,
      referenceHex?: string,
      exact?: boolean,
    ): Promise<Uint32Array | undefined> {
      laneState.resumed.push(this.opts.partition)
      laneState.floors.push(floor)
      laneState.floorReferences.push(referenceHex)
      laneState.floorExact.push(exact)
      await laneState.duringResume?.()
      return laneState.resume()
    }
    async publish(
      counter: Uint32Array,
      stillHeld: () => Promise<boolean>,
    ): Promise<void> {
      if (laneState.publishError) throw laneState.publishError
      await laneState.duringPublish?.(stillHeld)
      laneState.published.push(this.opts.partition)
      laneState.publishedCounters.push(counter)
      laneState.publishedSeq = (laneState.publishedSeq ?? 0) + 1
    }
  },
}))

import {
  AccountBusUnavailableError,
  BatchWriteCoordinator,
  LANE_RESUME_ATTEMPTS,
  LANE_RESUME_RETRY_MS,
  REPORT_WAIT_MS,
  ROOM_CONFIRM_TIMEOUT_MS,
  LANE_RESUME_TIMEOUT_MS,
  NEXT_LANE_AFTER_MS,
  PEER_YIELD_MIN_IDLE_MS,
  PartitionContendedError,
  SLOT_WAIT_TIMEOUT_MS,
  deviceHomePartition,
  type BatchWriteCoordinatorDeps,
  type WithWriteOptions,
} from "./batch-write-coordinator"
import { BusLanes, LEASE_STOP_MS, LEASE_WAIT_MS } from "./bus-lease"
import {
  makeBrowser,
  makeRoom,
  type FakeLiveness,
} from "./bus-lease-test-utils"
import type { UploadTarget } from "../proxy/upload"
import { PartitionLeaseLostError } from "../utils/batch-utilization"
import { CONTINUE_WITHIN_MS } from "./batch-follower"
import { UPLOAD_SILENT_MS } from "./slot-grants"
import type { SlotChannel, SlotMessage } from "./slot-messages"
import type { BrowserLocks } from "./batch-leadership"
import { createTestSigner } from "../proxy/feeds/epochs/test-utils"

// Each context of these tests stands for a browser of its own, unless it is
// given another's. Chosen so the home lane at two partitions is lane 0.
const DEVICE = "device-alpha-1"
const DEVICES: Record<string, string> = {
  a: DEVICE,
  b: "device-b-1",
  c: "device-c-1",
}
const BATCH_ID = "ab".repeat(32)
const ACCOUNT_ID = "aa".repeat(20)
const PARTITION_COUNT = 2
const HOME = 0
const OTHER = 1
const WALL_CLOCK_STEP_MS = 60_000

/** A controllable stand-in for the bound stamper, recording call order. */
function makeStamper(calls: string[]) {
  let counter: Uint32Array = new Uint32Array(8)
  return {
    assignDataSlot: vi.fn((bucket: number) => counter[bucket]++),
    stampAt: vi.fn((_address: Uint8Array, slot: number) => slot),
    unbindPartition: vi.fn(() => calls.push("unbind")),
    bindPartition: vi.fn(
      (bound: { partition: number; localCounter: Uint32Array }) => {
        counter = bound.localCounter
        calls.push(`bind ${bound.partition}`)
      },
    ),
    setLeaseValidUntil: vi.fn(),
    getLocalCounter: (): Uint32Array | undefined => counter,
  }
}

interface Context {
  coordinator: BatchWriteCoordinator
  liveness: FakeLiveness
  lanes: BusLanes
  stamper: ReturnType<typeof makeStamper>
  calls: string[]
  changes: { currentPartition: number | undefined; isReadOnly: boolean }[]
}

let join: ReturnType<typeof makeRoom>["join"]

/** A context in the room with a coordinator for the batch. */
function makeContext(
  id: string,
  overrides: Partial<BatchWriteCoordinatorDeps> = {},
): Context {
  const bus = join(id)
  const lanes = new BusLanes(bus)
  const calls: string[] = []
  const stamper = makeStamper(calls)
  const changes: Context["changes"] = []
  const coordinator = new BatchWriteCoordinator({
    bee: {} as BatchWriteCoordinatorDeps["bee"],
    batchId: BATCH_ID,
    stamper: stamper as unknown as BatchWriteCoordinatorDeps["stamper"],
    deviceId: DEVICES[id] ?? DEVICE,
    accountId: ACCOUNT_ID,
    lanes,
    backupSigner: createTestSigner() as PrivateKey,
    swarmEncryptionKey: new Uint8Array(32),
    partitionCount: PARTITION_COUNT,
    mode: "persistent",
    browser: makeBrowser(),
    onLeaseChange: (info) => changes.push(info),
    ...overrides,
  })
  return { coordinator, liveness: bus.liveness, lanes, stamper, calls, changes }
}

/** Let promise chains and the claim loop's timers run for `ms`. */
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers()
  join = makeRoom().join
  laneState.resume = () => new Uint32Array(8)
  laneState.resumed = []
  laneState.floors = []
  laneState.floorReferences = []
  laneState.floorExact = []
  laneState.publishedSeq = undefined
  laneState.published = []
  laneState.publishedCounters = []
  laneState.publishError = undefined
  laneState.duringResume = undefined
  laneState.duringPublish = undefined
})

afterEach(() => {
  vi.useRealTimers()
})

describe("BatchWriteCoordinator — a context alone in the room", () => {
  it("asks for its device's home lane first", () => {
    expect(deviceHomePartition(DEVICE, PARTITION_COUNT)).toBe(HOME)
  })

  it("takes a lane, binds the resumed counter, and acknowledges only after publishing", async () => {
    const a = makeContext("a")
    const order: string[] = []
    const resumed = new Uint32Array(8).fill(3)
    laneState.resume = () => resumed

    const result = await a.coordinator.withWrite(async () => {
      order.push(`op on ${a.coordinator.currentPartition}`)
      return "uploaded"
    })
    order.push(`published ${laneState.published.join()}`)

    expect(result).toBe("uploaded")
    expect(order).toEqual([`op on ${HOME}`, `published ${HOME}`])
    expect(a.stamper.bindPartition).toHaveBeenCalledWith({
      partition: HOME,
      partitionCount: PARTITION_COUNT,
      localCounter: resumed,
    })
    expect(a.changes.at(-1)).toEqual({
      currentPartition: HOME,
      isReadOnly: false,
    })
  })

  it("reads the lane's counter once for writes that start together, and not again while it holds", async () => {
    const a = makeContext("a")

    await Promise.all([
      a.coordinator.withWrite(async () => 1),
      a.coordinator.withWrite(async () => 2),
    ])
    await a.coordinator.withWrite(async () => 3)

    expect(laneState.resumed).toEqual([HOME])
    // The first two end together, and one published counter covers both.
    expect(laneState.published).toEqual([HOME, HOME])
  })

  // Other uploads go on taking slots while a counter is published, and the
  // leaves already uploaded encode the counter as it was.
  it("publishes the counter as it was when the publish began, whatever is stamped meanwhile", async () => {
    const BUCKET = 3
    const a = makeContext("a")
    const counter = new Uint32Array(8)
    a.stamper.getLocalCounter = () => counter
    laneState.duringPublish = () => {
      counter[BUCKET] += 1
    }

    await a.coordinator.withWrite(async () => "x")

    expect(counter[BUCKET]).toBe(1)
    expect(laneState.publishedCounters[0][BUCKET]).toBe(0)
  })

  it("fails the upload, unacknowledged, when the counter cannot be published", async () => {
    const a = makeContext("a")
    laneState.publishError = new Error("publish failed")

    await expect(a.coordinator.withWrite(async () => "x")).rejects.toThrow(
      "publish failed",
    )
  })

  it("takes a lane in the background when asked to warm up", async () => {
    const acquired: number[] = []
    const a = makeContext("a", { onLeaseAcquired: (p) => acquired.push(p) })

    a.coordinator.startLease()
    await advance(0)

    expect(a.coordinator.currentPartition).toBe(HOME)
    expect(acquired).toEqual([HOME])
  })

  it("waits for its connection to be confirmed before it writes", async () => {
    const a = makeContext("a")
    a.liveness.confirmedAgo = Infinity

    const write = a.coordinator.withWrite(async () => "x")
    await advance(1000)
    expect(a.coordinator.currentPartition).toBeUndefined()

    a.liveness.confirm(Infinity)
    await advance(1000)
    expect(await write).toBe("x")
  })

  it("waits out the time a newcomer must see everyone else absent", async () => {
    const a = makeContext("a")
    a.liveness.absentFor = 0

    const write = a.coordinator.withWrite(async () => "x")
    await advance(1000)
    expect(a.coordinator.currentPartition).toBeUndefined()

    a.liveness.absentFor = LEASE_WAIT_MS
    a.liveness.confirm()
    await advance(1000)
    expect(await write).toBe("x")
  })
})

describe("BatchWriteCoordinator — without lanes", () => {
  it("cannot write from a context that is not on the bus", async () => {
    const a = makeContext("a", { lanes: undefined })

    await expect(a.coordinator.withWrite(async () => "x")).rejects.toThrow(
      AccountBusUnavailableError,
    )
    expect(a.coordinator.isReadOnly).toBe(true)
  })

  // Nobody held it up: it could not ask. Not the same failure as every lane
  // being taken, though a caller that skips on contention skips this too.
  it("says it could not ask, when its connection was never confirmed in the time it waited", async () => {
    const a = makeContext("a")
    a.liveness.confirmedAgo = Infinity

    const write = a.coordinator.withWrite(async () => "x")
    const failure = expect(write).rejects.toThrow(AccountBusUnavailableError)
    await advance(SLOT_WAIT_TIMEOUT_MS + 1000)
    await failure
    await expect(write).rejects.toBeInstanceOf(PartitionContendedError)
  })
})

describe("BatchWriteCoordinator — two contexts", () => {
  it("a newcomer takes the lane nobody holds, and leaves an idle holder where it is", async () => {
    const a = makeContext("a")
    const b = makeContext("b")
    await a.coordinator.withWrite(async () => "x")
    await advance(PEER_YIELD_MIN_IDLE_MS)

    expect(await b.coordinator.withWrite(async () => "y")).toBe("y")

    expect(a.coordinator.currentPartition).toBe(HOME)
    expect(b.coordinator.currentPartition).toBe(OTHER)
  })

  it("with every lane held, an idle holder hands over, and stops stamping first", async () => {
    const a = makeContext("a")
    const b = makeContext("b")
    const c = makeContext("c")
    await a.coordinator.withWrite(async () => "x")
    await b.coordinator.withWrite(async () => "y")
    await advance(PEER_YIELD_MIN_IDLE_MS)
    a.calls.length = 0

    // Both lanes answer "held", so somebody has to move: the holder of C's
    // home lane is asked first.
    expect(await c.coordinator.withWrite(async () => "z")).toBe("z")

    expect(c.coordinator.currentPartition).toBe(HOME)
    expect(a.coordinator.currentPartition).toBeUndefined()
    expect(b.coordinator.currentPartition).toBe(OTHER)
    expect(a.calls).toEqual(["unbind"])
    expect(a.changes.at(-1)).toEqual({
      currentPartition: undefined,
      isReadOnly: false,
    })
  })

  it("acknowledges an upload only once every context in the room knows its entry (#1169)", async () => {
    const a = makeContext("a")
    await a.coordinator.withWrite(async () => "first")
    // A context that is in the room and answers nothing.
    const silent = join("silent")
    let acknowledged = false
    const write = a.coordinator
      .withWrite(async () => "x")
      .then(() => (acknowledged = true))
    await advance(1000)
    expect(laneState.published).toHaveLength(2)
    expect(acknowledged).toBe(false)

    a.liveness.present.delete("silent")
    silent.liveness.present.clear()
    a.liveness.confirm()
    await write
    expect(acknowledged).toBe(true)
  })

  it("fails an upload whose entry the room never confirms", async () => {
    const a = makeContext("a")
    await a.coordinator.withWrite(async () => "first")
    join("silent")
    const write = a.coordinator.withWrite(async () => "x")
    const failed = expect(write).rejects.toThrow(/did not confirm/)
    await advance(ROOM_CONFIRM_TIMEOUT_MS)
    await failed
  })

  it("resumes a lane handed over from the entry its holder named, and no lower (#1169)", async () => {
    const a = makeContext("a")
    const b = makeContext("b")
    const c = makeContext("c")
    await a.coordinator.withWrite(async () => "x")
    await b.coordinator.withWrite(async () => "y")
    await advance(PEER_YIELD_MIN_IDLE_MS)
    expect(laneState.floors).toEqual([0, 0])

    laneState.publishedSeq = 7
    await c.coordinator.withWrite(async () => "z")

    expect(c.coordinator.currentPartition).toBe(HOME)
    expect(laneState.floors).toEqual([0, 0, 7])
    expect(laneState.floorReferences).toEqual([undefined, undefined, "ref7"])
    // Handed over by its holder: nothing follows the entry it named.
    expect(laneState.floorExact).toEqual([undefined, undefined, true])
  })

  it("asks the next lane's holder when the home lane's holder is writing", async () => {
    const a = makeContext("a")
    const b = makeContext("b")
    const c = makeContext("c")
    let finish: () => void = () => {}
    const upload = a.coordinator.withWrite(
      () => new Promise<string>((resolve) => (finish = () => resolve("x"))),
    )
    await advance(0)
    await b.coordinator.withWrite(async () => "y")
    await advance(PEER_YIELD_MIN_IDLE_MS)

    const write = c.coordinator.withWrite(async () => "z")
    await advance(NEXT_LANE_AFTER_MS - 500)
    expect(b.coordinator.currentPartition).toBe(OTHER)

    await advance(1000)
    expect(await write).toBe("z")
    expect(c.coordinator.currentPartition).toBe(OTHER)
    expect(a.coordinator.currentPartition).toBe(HOME)
    expect(b.coordinator.currentPartition).toBeUndefined()

    finish()
    await upload
  })

  // A context that has only just joined the room has not answered yet. The
  // lane it has said nothing about may well be free.
  it("does not ask a holder to move while someone present has not answered for another lane", async () => {
    const a = makeContext("a")
    const b = makeContext("b")
    await a.coordinator.withWrite(async () => "x")
    await advance(PEER_YIELD_MIN_IDLE_MS)
    // In the room, with nothing answering claims on its behalf.
    join("newcomer")

    const write = b.coordinator.withWrite(async () => "y")
    const failure = expect(write).rejects.toThrow(PartitionContendedError)
    await advance(SLOT_WAIT_TIMEOUT_MS + 1000)
    await failure

    expect(a.coordinator.currentPartition).toBe(HOME)
  })

  it("does not ask a holder to move while another lane is on its way", async () => {
    const a = makeContext("a")
    const b = makeContext("b")
    await a.coordinator.withWrite(async () => "x")
    await advance(PEER_YIELD_MIN_IDLE_MS)
    // B has just joined: the lane nobody holds is not its to take yet.
    b.liveness.absentFor = 1000

    const write = b.coordinator.withWrite(async () => "y")
    await advance(NEXT_LANE_AFTER_MS * 3)
    expect(a.coordinator.currentPartition).toBe(HOME)
    expect(b.coordinator.currentPartition).toBeUndefined()

    b.liveness.absentFor = LEASE_WAIT_MS
    b.liveness.confirm()
    await advance(1000)
    expect(await write).toBe("y")
    expect(a.coordinator.currentPartition).toBe(HOME)
    expect(b.coordinator.currentPartition).toBe(OTHER)
  })

  it("a holder between two uploads keeps its lane, and the claimant takes the other one", async () => {
    const a = makeContext("a")
    const b = makeContext("b")
    await a.coordinator.withWrite(async () => "x")

    const write = b.coordinator.withWrite(async () => "y")
    await advance(NEXT_LANE_AFTER_MS + 500)

    expect(await write).toBe("y")
    expect(a.coordinator.currentPartition).toBe(HOME)
    expect(b.coordinator.currentPartition).toBe(OTHER)
  })

  it("a holder with an upload in flight does not hand over", async () => {
    const a = makeContext("a")
    const b = makeContext("b")
    let finish: () => void = () => {}
    const upload = a.coordinator.withWrite(
      () => new Promise<string>((resolve) => (finish = () => resolve("x"))),
    )
    await advance(PEER_YIELD_MIN_IDLE_MS + 1000)

    const write = b.coordinator.withWrite(async () => "y")
    await advance(NEXT_LANE_AFTER_MS + 500)
    expect(await write).toBe("y")
    expect(b.coordinator.currentPartition).toBe(OTHER)

    finish()
    expect(await upload).toBe("x")
    expect(laneState.published).toContain(HOME)
  })

  it("takes a lane again on its next write after handing one over", async () => {
    const a = makeContext("a")
    const b = makeContext("b")
    const c = makeContext("c")
    await a.coordinator.withWrite(async () => "x")
    await b.coordinator.withWrite(async () => "y")
    await advance(PEER_YIELD_MIN_IDLE_MS)
    const taken = c.coordinator.withWrite(async () => "z")
    await advance(NEXT_LANE_AFTER_MS + 500)
    await taken
    expect(a.coordinator.currentPartition).toBeUndefined()
    await advance(PEER_YIELD_MIN_IDLE_MS)

    const back = a.coordinator.withWrite(async () => "w")
    await advance(NEXT_LANE_AFTER_MS + 500)
    expect(await back).toBe("w")

    expect(a.coordinator.currentPartition).toBe(HOME)
    expect(c.coordinator.currentPartition).toBeUndefined()
  })
})

describe("BatchWriteCoordinator — every lane held by a writer", () => {
  /** Two contexts, each mid-upload on one of the two lanes. */
  async function occupyBothLanes() {
    const finish: (() => void)[] = []
    const hold = (context: Context) =>
      context.coordinator.withWrite(
        () => new Promise<void>((resolve) => finish.push(resolve)),
      )
    const a = makeContext("a")
    const b = makeContext("b")
    const uploads = [hold(a)]
    await advance(0)
    uploads.push(hold(b))
    await advance(NEXT_LANE_AFTER_MS + 500)
    expect(a.coordinator.currentPartition).toBe(HOME)
    expect(b.coordinator.currentPartition).toBe(OTHER)
    return {
      release: async () => {
        for (const done of finish) done()
        await Promise.all(uploads)
      },
    }
  }

  it("a blocking write gives up after its wait, read-only until a lane is taken", async () => {
    const { release } = await occupyBothLanes()
    const c = makeContext("c")

    const write = c.coordinator.withWrite(async () => "z")
    const failure = expect(write).rejects.toThrow(PartitionContendedError)
    await advance(SLOT_WAIT_TIMEOUT_MS + 1000)
    await failure

    expect(c.coordinator.isReadOnly).toBe(true)
    expect(c.changes.at(-1)).toEqual({
      currentPartition: undefined,
      isReadOnly: true,
    })
    await release()
  })

  it("gives a write that joins a wait under way its own full wait", async () => {
    const { release } = await occupyBothLanes()
    const c = makeContext("c")
    c.coordinator.startLease()
    await advance(SLOT_WAIT_TIMEOUT_MS - 1000)
    const write = c.coordinator.withWrite(async () => "z")
    write.catch(() => {})

    await advance(2000)
    await release()
    await advance(PEER_YIELD_MIN_IDLE_MS)
    c.liveness.confirm()
    await advance(1000)
    expect(await write).toBe("z")
  })

  it("a one-off write gives up much sooner", async () => {
    const { release } = await occupyBothLanes()
    const c = makeContext("c", { mode: "oneshot" })

    const write = c.coordinator.withWrite(async () => "z")
    const failure = expect(write).rejects.toThrow(PartitionContendedError)
    await advance(LEASE_WAIT_MS + 3000)
    await failure

    await release()
  })

  it("a waiting write goes ahead as soon as a holder is done and idle", async () => {
    const { release } = await occupyBothLanes()
    const c = makeContext("c")

    const write = c.coordinator.withWrite(async () => "z")
    await advance(2000)
    await release()
    await advance(PEER_YIELD_MIN_IDLE_MS)
    // The holders did not answer while they were writing. A claim is sent
    // again with every confirmation of the claimant's connection.
    c.liveness.confirm()
    await advance(1000)

    expect(await write).toBe("z")
  })
})

describe("BatchWriteCoordinator — a lane whose state cannot be read", () => {
  const READ_AGAIN_MS = LANE_RESUME_ATTEMPTS * LANE_RESUME_RETRY_MS

  it("reads again when the read did not settle, and writes once it does", async () => {
    const a = makeContext("a")
    const answers: (Uint32Array | undefined)[] = [undefined, new Uint32Array(8)]
    laneState.resume = () => answers.shift()

    const write = a.coordinator.withWrite(async () => "x")
    await advance(LANE_RESUME_RETRY_MS)

    expect(await write).toBe("x")
    expect(laneState.resumed).toEqual([HOME, HOME])
  })

  it("does not write, and gives the lane back after a few reads", async () => {
    const a = makeContext("a")
    const b = makeContext("b")
    laneState.resume = () => undefined

    const refused = expect(
      a.coordinator.withWrite(async () => "x"),
    ).rejects.toThrow(/could not be read/)
    await advance(READ_AGAIN_MS)
    await refused
    expect(laneState.resumed).toHaveLength(LANE_RESUME_ATTEMPTS)
    expect(a.stamper.bindPartition).not.toHaveBeenCalled()
    expect(a.coordinator.isReadOnly).toBe(true)

    // The lane is not held by A: B is answered without waiting.
    laneState.resume = () => new Uint32Array(8)
    expect(await b.coordinator.withWrite(async () => "y")).toBe("y")
    expect(b.coordinator.currentPartition).toBe(HOME)
  })

  it("does not read again once it is torn down while it waits to", async () => {
    const a = makeContext("a")
    laneState.resume = () => undefined
    a.coordinator.withWrite(async () => "x").catch(() => {})
    await advance(LANE_RESUME_RETRY_MS / 2)
    expect(laneState.resumed).toEqual([HOME])

    a.coordinator.teardown()
    await advance(READ_AGAIN_MS)

    expect(laneState.resumed).toEqual([HOME])
  })

  // Giving the lane back must not cost this context its next write (#1169).
  it("writes on its next attempt, once the state can be read", async () => {
    const a = makeContext("a")
    laneState.resume = () => undefined
    const refused = expect(
      a.coordinator.withWrite(async () => "x"),
    ).rejects.toThrow(/could not be read/)
    await advance(READ_AGAIN_MS)
    await refused

    laneState.resume = () => new Uint32Array(8)
    expect(await a.coordinator.withWrite(async () => "x")).toBe("x")
    expect(a.coordinator.currentPartition).toBe(HOME)
    expect(a.coordinator.isReadOnly).toBe(false)
  })

  // A lane being read is answered "held": a read that never ends would keep
  // it from everyone, this context included.
  it("gives the lane back when its counter is not read in time", async () => {
    const a = makeContext("a")
    laneState.duringResume = () => new Promise<void>(() => {})

    const write = a.coordinator.withWrite(async () => "x")
    const failure = expect(write).rejects.toThrow(/could not be read in time/)
    await advance(LANE_RESUME_TIMEOUT_MS + 1000)
    await failure
    expect(a.coordinator.currentPartition).toBeUndefined()

    laneState.duringResume = undefined
    const b = makeContext("b")
    const taken = b.coordinator.withWrite(async () => "y")
    await advance(1000)
    expect(await taken).toBe("y")
    expect(b.coordinator.currentPartition).toBe(HOME)
  })

  it("reads no longer than one time limit, however often it tries", async () => {
    const a = makeContext("a")
    laneState.resume = () => undefined
    laneState.duringResume = () =>
      new Promise<void>((resolve) =>
        setTimeout(resolve, LANE_RESUME_TIMEOUT_MS / 2),
      )

    const write = a.coordinator.withWrite(async () => "x")
    const failure = expect(write).rejects.toThrow(/could not be read in time/)
    await advance(LANE_RESUME_TIMEOUT_MS)
    await failure
    expect(a.coordinator.currentPartition).toBeUndefined()
    laneState.duringResume = undefined
  })

  // The entry it remembers is from an earlier hold: handing over now would
  // name it as the newest there is, and the claimant would read nothing.
  it("does not hand over a lane whose state it is still reading", async () => {
    const a = makeContext("a")
    const b = makeContext("b")
    const c = makeContext("c")
    let finishRead: () => void = () => {}
    let reads = 0
    laneState.duringResume = () =>
      reads++ === 0
        ? new Promise<void>((resolve) => (finishRead = resolve))
        : undefined

    // A reads its home lane, and C keeps the other one busy.
    const first = a.coordinator.withWrite(async () => "x")
    await advance(1000)
    let finishUpload: () => void = () => {}
    const upload = c.coordinator.withWrite(
      () =>
        new Promise<string>((resolve) => (finishUpload = () => resolve("z"))),
    )
    await advance(NEXT_LANE_AFTER_MS + 500)
    expect(laneState.resumed).toEqual([HOME, OTHER])

    const second = b.coordinator.withWrite(async () => "y")
    await advance(SLOT_WAIT_TIMEOUT_MS / 2)
    expect(b.coordinator.currentPartition).toBeUndefined()
    expect(laneState.resumed).toEqual([HOME, OTHER])

    // Read and idle, A hands over the next time B asks.
    finishRead()
    await advance(PEER_YIELD_MIN_IDLE_MS + 1000)
    expect(await first).toBe("x")
    b.liveness.confirm()
    await advance(NEXT_LANE_AFTER_MS)
    expect(await second).toBe("y")
    expect(b.coordinator.currentPartition).toBe(HOME)

    finishUpload()
    expect(await upload).toBe("z")
  })

  it("asks again when the lane went while its counter was being read", async () => {
    const a = makeContext("a")
    let lapses = 1
    laneState.duringResume = () => {
      if (lapses-- > 0) a.liveness.confirmedAgo = LEASE_STOP_MS
    }

    const write = a.coordinator.withWrite(async () => "x")
    await advance(1000)
    a.liveness.confirm(LEASE_STOP_MS)
    await advance(1000)
    expect(await write).toBe("x")

    expect(laneState.resumed).toEqual([HOME, HOME])
    expect(a.stamper.bindPartition).toHaveBeenCalledTimes(1)
  })
})

describe("BatchWriteCoordinator — losing the connection", () => {
  it("does not acknowledge an upload that outlived the connection", async () => {
    const a = makeContext("a")
    await a.coordinator.withWrite(async () => "x")
    laneState.published = []
    a.calls.length = 0

    const write = a.coordinator.withWrite(async () => {
      // The connection went and came back as a new one while the upload ran.
      a.liveness.confirmedAgo = LEASE_STOP_MS
      a.liveness.id = "a2"
      return "y"
    })

    await expect(write).rejects.toThrow(/reclaimed/)
    expect(laneState.published).toEqual([])
    expect(a.calls).toEqual(["unbind"])
    expect(a.coordinator.currentPartition).toBeUndefined()
  })

  it("does not acknowledge an upload whose connection was replaced while its counter was published", async () => {
    const a = makeContext("a")
    await a.coordinator.withWrite(async () => "x")

    const held: boolean[] = []
    laneState.duringPublish = async (stillHeld) => {
      held.push(await stillHeld())
      a.liveness.confirmedAgo = LEASE_STOP_MS
      a.liveness.id = "a2"
      held.push(await stillHeld())
    }
    await expect(a.coordinator.withWrite(async () => "y")).rejects.toThrow(
      /reclaimed/,
    )
    // What the publish asks just before it writes the pointer entry.
    expect(held).toEqual([true, false])
  })

  it("does not acknowledge an upload against a lane taken again after its own was lost", async () => {
    const a = makeContext("a")
    await a.coordinator.withWrite(async () => "x")

    let finishFirst = () => {}
    const first = a.coordinator.withWrite(async () => {
      a.liveness.confirmedAgo = 0
      a.liveness.id = "a2"
      await new Promise<void>((resolve) => (finishFirst = resolve))
      return "first"
    })
    const outcome = first.then(
      () => "acknowledged",
      (error: Error) => error.message,
    )
    await advance(0)
    // A second upload takes the lane again, under the new connection.
    await expect(a.coordinator.withWrite(async () => "second")).resolves.toBe(
      "second",
    )
    expect(a.coordinator.currentPartition).toBe(HOME)

    finishFirst()
    expect(await outcome).toMatch(/reclaimed/)
  })

  // Uploads that end while a counter is published share the next publish,
  // which is made under whatever hold stands by then.
  it("does not acknowledge an upload by a publish made after its lane was lost and taken again", async () => {
    const a = makeContext("a")
    await a.coordinator.withWrite(async () => "x")
    let finishPublish = () => {}
    laneState.duringPublish = () => {
      laneState.duringPublish = undefined
      return new Promise<void>((resolve) => (finishPublish = resolve))
    }
    const outcomeOf = (write: Promise<string>) =>
      write.then(
        () => "acknowledged",
        (error: Error) => error.message,
      )
    const first = outcomeOf(a.coordinator.withWrite(async () => "first"))
    await advance(0)
    // Ends while the first one's counter is published, so it waits for the next.
    const waiting = outcomeOf(a.coordinator.withWrite(async () => "waiting"))
    await advance(0)

    a.liveness.confirmedAgo = 0
    a.liveness.id = "a2"
    const later = outcomeOf(a.coordinator.withWrite(async () => "later"))
    await advance(0)
    finishPublish()

    expect(await first).toMatch(/reclaimed/)
    expect(await later).toBe("acknowledged")
    expect(await waiting).toMatch(/reclaimed/)
  })

  it("moves the stamper's deadline forward with every confirmation", async () => {
    const a = makeContext("a")
    await a.coordinator.withWrite(async () => "x")
    a.stamper.setLeaseValidUntil.mockClear()

    a.liveness.confirm()

    expect(a.stamper.setLeaseValidUntil).toHaveBeenCalledWith(
      performance.now() + LEASE_STOP_MS,
    )
  })

  // The stamper compares the deadline with its own monotonic clock: a wall
  // clock set back must not let it stamp past the hold.
  it("does not move the stamper's deadline with the wall clock", async () => {
    // Both clocks read the same until the step, so only the step can tell a
    // wall-clock deadline from a monotonic one.
    vi.setSystemTime(performance.now())
    const a = makeContext("a")
    await a.coordinator.withWrite(async () => "x")
    a.stamper.setLeaseValidUntil.mockClear()
    a.liveness.confirm()
    expect(a.stamper.setLeaseValidUntil).toHaveBeenLastCalledWith(
      Date.now() + LEASE_STOP_MS,
    )

    vi.setSystemTime(Date.now() - WALL_CLOCK_STEP_MS)
    a.liveness.confirm()

    expect(a.stamper.setLeaseValidUntil).toHaveBeenLastCalledWith(
      performance.now() + LEASE_STOP_MS,
    )
  })

  // A busy tab answers the server late. It was in the room throughout and
  // freed nothing, so the lane is still its own.
  it("keeps its lane across a gap on the same connection", async () => {
    const a = makeContext("a")
    await a.coordinator.withWrite(async () => "x")

    a.liveness.confirm(LEASE_STOP_MS)
    expect(a.coordinator.currentPartition).toBe(HOME)

    expect(await a.coordinator.withWrite(async () => "y")).toBe("y")
    expect(laneState.resumed).toEqual([HOME])
  })

  it("waits for the next confirmation when a write finds it overdue", async () => {
    const a = makeContext("a")
    await a.coordinator.withWrite(async () => "x")
    a.liveness.confirmedAgo = LEASE_STOP_MS

    let done = false
    const write = a.coordinator
      .withWrite(async () => "y")
      .then((value) => ((done = true), value))
    await advance(1000)
    expect(done).toBe(false)

    a.liveness.confirm(LEASE_STOP_MS)
    expect(await write).toBe("y")
    expect(laneState.resumed).toEqual([HOME])
  })

  // What a starved tab does: the upload is under way, the thread comes back
  // after too long, and the next stamp is due before the next confirmation.
  it("holds a stamp back while the confirmation is overdue, instead of failing the upload", async () => {
    const a = makeContext("a")
    await a.coordinator.withWrite(async () => "x")

    let stamped = false
    const write = a.coordinator.withWrite(async (target) => {
      a.liveness.confirmedAgo = LEASE_STOP_MS
      if (target.mode === "stamper") await target.ready?.()
      stamped = true
      return "y"
    })
    await advance(1000)
    expect(stamped).toBe(false)

    a.liveness.confirm(LEASE_STOP_MS)
    expect(await write).toBe("y")
    expect(stamped).toBe(true)
  })

  // The lane is kept for as long as the op runs: a stamp that waits forever
  // keeps it from every other device.
  it("lets go of a stamp held back for a confirmation when it is torn down", async () => {
    const a = makeContext("a")
    await a.coordinator.withWrite(async () => "x")

    const write = a.coordinator.withWrite(async (target) => {
      a.liveness.confirmedAgo = LEASE_STOP_MS
      if (target.mode === "stamper") await target.ready?.()
      return "y"
    })
    const failure = expect(write).rejects.toThrow()
    await advance(1000)

    a.coordinator.teardown()
    await advance(0)
    await failure
  })

  it("lets go of a stamp held back for a confirmation when its lane is lost", async () => {
    const a = makeContext("a")
    const b = makeContext("b")
    await a.coordinator.withWrite(async () => "x")

    let settled = false
    const write = a.coordinator.withWrite(async (target) => {
      a.liveness.confirmedAgo = LEASE_STOP_MS
      if (target.mode === "stamper") await target.ready?.()
      return "y"
    })
    const failure = expect(
      write.finally(() => (settled = true)),
    ).rejects.toThrow()
    await advance(0)
    expect(settled).toBe(false)

    // The connection is replaced, and a claim finds out before a confirmation.
    a.liveness.id = "a2"
    const next = expect(
      b.coordinator.withWrite(async () => "z"),
    ).rejects.toThrow()
    await advance(0)
    expect(settled).toBe(true)
    await failure
    b.coordinator.teardown()
    await next
  })

  it("leaves nothing waiting behind a stamp whose confirmation never came", async () => {
    const a = makeContext("a")
    await a.coordinator.withWrite(async () => "x")
    let waiting = 0
    const onConfirmed = a.lanes.onConfirmed.bind(a.lanes)
    vi.spyOn(a.lanes, "onConfirmed").mockImplementation((handler) => {
      waiting++
      const stop = onConfirmed(handler)
      return () => {
        waiting--
        stop()
      }
    })

    const write = a.coordinator.withWrite(async (target) => {
      a.liveness.confirmedAgo = LEASE_STOP_MS
      if (target.mode === "stamper") await target.ready?.()
      return "y"
    })
    const failure = expect(write).rejects.toThrow(/not confirmed/)
    await advance(0)
    expect(waiting).toBe(1)

    await advance(ROOM_CONFIRM_TIMEOUT_MS)
    await failure
    expect(waiting).toBe(0)
  })

  it("lets go of a stamp held back for a confirmation when the write is aborted", async () => {
    const a = makeContext("a")
    await a.coordinator.withWrite(async () => "x")

    const abort = new AbortController()
    const write = a.coordinator.withWrite(
      async (target) => {
        a.liveness.confirmedAgo = LEASE_STOP_MS
        if (target.mode === "stamper") await target.ready?.()
        return "y"
      },
      { signal: abort.signal },
    )
    const failure = expect(write).rejects.toThrow(/abort/i)
    await advance(1000)

    abort.abort()
    await advance(0)
    await failure
  })

  it("acknowledges an upload that ended with the confirmation overdue, once it arrives", async () => {
    const a = makeContext("a")
    await a.coordinator.withWrite(async () => "x")

    const write = a.coordinator.withWrite(async () => {
      a.liveness.confirmedAgo = LEASE_STOP_MS
      return "y"
    })
    await advance(1000)
    a.liveness.confirm(LEASE_STOP_MS)
    expect(await write).toBe("y")
    expect(a.coordinator.currentPartition).toBe(HOME)
  })
})

// A caller's timeout does not run while its write waits for the drive, so what
// counts as a wait decides whether a hung step can still time out.
describe("BatchWriteCoordinator — what a write hears of its wait", () => {
  it("hears nothing when its lane is already held", async () => {
    const a = makeContext("a")
    await a.coordinator.withWrite(async () => "x")
    const onWait = vi.fn()

    await a.coordinator.withWrite(async () => "y", { onWait })

    expect(onWait).not.toHaveBeenCalled()
  })

  it("hears one unbroken wait while it asks for a lane", async () => {
    const a = makeContext("a")
    a.liveness.absentFor = 0
    const heard: boolean[] = []
    const write = a.coordinator.withWrite(async () => "x", {
      onWait: (waiting) => heard.push(waiting),
    })
    await advance(0)
    heard.length = 0

    // The claim loop wakes many times over; none of them ends the wait.
    await advance(5000)
    expect(heard).toEqual([])

    a.liveness.absentFor = LEASE_WAIT_MS
    a.liveness.confirm()
    await advance(1000)
    expect(await write).toBe("x")
    expect(heard).toEqual([false])
  })

  it("does not count the read of the lane's counter, nor the write, as a wait", async () => {
    const a = makeContext("a")
    const heard: (boolean | string)[] = []
    laneState.duringResume = async () => {
      await new Promise((resolve) => setTimeout(resolve, 1))
      heard.push("resume")
    }

    const write = a.coordinator.withWrite(
      async () => {
        heard.push("op")
        return "x"
      },
      { onWait: (waiting) => heard.push(waiting) },
    )
    await advance(1)
    await write

    expect(heard.slice(-3)).toEqual([false, "resume", "op"])
  })

  it("hears the wait of an acquisition another write began", async () => {
    const a = makeContext("a")
    a.liveness.absentFor = 0
    const first = a.coordinator.withWrite(async () => "x")
    await advance(1000)

    const heard: boolean[] = []
    const second = a.coordinator.withWrite(async () => "y", {
      onWait: (waiting) => heard.push(waiting),
    })
    await advance(0)
    expect(heard).toEqual([true])

    a.liveness.absentFor = LEASE_WAIT_MS
    a.liveness.confirm()
    await advance(1000)
    await Promise.all([first, second])
    expect(heard).toEqual([true, false])
  })

  it("hears the wait for an overdue confirmation of the lane it holds", async () => {
    const a = makeContext("a")
    await a.coordinator.withWrite(async () => "x")
    a.liveness.confirmedAgo = LEASE_STOP_MS
    const heard: boolean[] = []

    const write = a.coordinator.withWrite(async () => "y", {
      onWait: (waiting) => heard.push(waiting),
    })
    await advance(1000)
    expect(heard).toEqual([true])

    a.liveness.confirm(LEASE_STOP_MS)
    expect(await write).toBe("y")
    expect(heard).toEqual([true, false])
  })

  it("stops waiting for a lane at once when it is aborted, and does not write", async () => {
    const a = makeContext("a")
    a.liveness.absentFor = 0
    const abort = new AbortController()
    const heard: boolean[] = []
    const op = vi.fn(async () => "x")
    const write = a.coordinator.withWrite(op, {
      signal: abort.signal,
      onWait: (waiting) => heard.push(waiting),
    })
    const failure = expect(write).rejects.toMatchObject({ code: "aborted" })
    await advance(1000)

    abort.abort()
    await advance(0)
    await failure
    expect(heard.at(-1)).toBe(false)
    const told = heard.length

    // The acquisition goes on for whoever else waits; this write is done.
    a.liveness.absentFor = LEASE_WAIT_MS
    a.liveness.confirm()
    await advance(1000)
    expect(op).not.toHaveBeenCalled()
    expect(heard).toHaveLength(told)
  })
})

describe("BatchWriteCoordinator — teardown", () => {
  it("takes the lane from an upload in flight, and does not acknowledge it (#1187)", async () => {
    const a = makeContext("a")
    await a.coordinator.withWrite(async () => "x")
    laneState.published = []
    a.calls.length = 0

    const write = a.coordinator.withWrite(async () => {
      a.coordinator.teardown()
      // Before the upload's next stamp, not once it is over.
      expect(a.calls).toEqual(["unbind"])
      return "y"
    })

    await expect(write).rejects.toThrow(/reclaimed/)
    expect(laneState.published).toEqual([])
  })

  it("gives its lane up without writing, so the next context is answered at once", async () => {
    const a = makeContext("a")
    const b = makeContext("b")
    await a.coordinator.withWrite(async () => "x")
    laneState.published = []
    a.calls.length = 0

    a.coordinator.teardown()

    expect(a.calls).toEqual(["unbind"])
    expect(laneState.published).toEqual([])
    expect(await b.coordinator.withWrite(async () => "y")).toBe("y")
    expect(b.coordinator.currentPartition).toBe(HOME)
  })

  it("does not acknowledge an upload whose counter was being published when it stopped", async () => {
    const a = makeContext("a")
    await a.coordinator.withWrite(async () => "x")

    const held: boolean[] = []
    laneState.duringPublish = async (stillHeld) => {
      a.coordinator.teardown()
      held.push(await stillHeld())
    }
    await expect(a.coordinator.withWrite(async () => "y")).rejects.toThrow()
    expect(held).toEqual([false])
  })

  it("never takes a lane again", async () => {
    const a = makeContext("a")
    a.coordinator.teardown()

    await expect(a.coordinator.withWrite(async () => "x")).rejects.toThrow(
      /torn down/,
    )
    a.coordinator.startLease()
    await advance(1000)
    expect(a.coordinator.currentPartition).toBeUndefined()
  })

  it("stops a write that was waiting for a lane", async () => {
    const a = makeContext("a")
    a.liveness.absentFor = 0
    const write = a.coordinator.withWrite(async () => "x")
    const failure = expect(write).rejects.toThrow()
    await advance(500)

    a.coordinator.teardown()
    await advance(500)

    await failure
    expect(a.stamper.bindPartition).not.toHaveBeenCalled()
  })

  it("stops an aborted write that was waiting for a lane", async () => {
    const a = makeContext("a")
    a.liveness.absentFor = 0
    const abort = new AbortController()
    let ran = false
    const write = a.coordinator.withWrite(async () => (ran = true), {
      signal: abort.signal,
    })
    const failure = expect(write).rejects.toThrow(/abort/i)
    await advance(500)

    abort.abort()
    await advance(0)

    await failure
    expect(ran).toBe(false)
  })

  it("can open the same lanes again in a new coordinator", async () => {
    const a = makeContext("a")
    await a.coordinator.withWrite(async () => "x")
    a.coordinator.teardown()

    const again = new BatchWriteCoordinator({
      bee: {} as BatchWriteCoordinatorDeps["bee"],
      batchId: BATCH_ID,
      stamper: a.stamper as unknown as BatchWriteCoordinatorDeps["stamper"],
      deviceId: DEVICE,
      accountId: ACCOUNT_ID,
      lanes: a.lanes,
      backupSigner: createTestSigner() as PrivateKey,
      swarmEncryptionKey: new Uint8Array(32),
      partitionCount: PARTITION_COUNT,
      mode: "oneshot",
    })

    expect(await again.withWrite(async () => "y")).toBe("y")
  })
})

// One context per browser and batch leads: it alone holds a lane, and the
// other ones upload on slots it assigns (#1178).
describe("BatchWriteCoordinator — two tabs of one browser", () => {
  const ADDRESS = new Uint8Array(32)
  const TICK_MS = 2000
  let browser: ReturnType<typeof makeBrowser>

  beforeEach(() => {
    browser = makeBrowser()
  })

  /** A tab of the browser; `frozen` ones neither hear nor say anything. */
  function makeTab(
    id: string,
    overrides: Partial<BatchWriteCoordinatorDeps> = {},
  ) {
    const state = { frozen: false }
    let opened: SlotChannel | undefined
    const tab = makeContext(id, {
      deviceId: DEVICE,
      browser: {
        locks: browser.locks,
        openChannel: (batchId) => {
          const channel = browser.openChannel(batchId)
          const gated: SlotChannel = (opened = {
            onmessage: null,
            postMessage: (message) => {
              if (!state.frozen) channel.postMessage(message)
            },
            close: () => channel.close(),
          })
          channel.onmessage = (event) => {
            if (!state.frozen) gated.onmessage?.(event)
          }
          return gated
        },
      },
      ...overrides,
    })
    return { ...tab, state, channel: () => opened! }
  }
  type Tab = ReturnType<typeof makeTab>

  /** The server's ticks reach `tabs` for `ms`. */
  async function tick(ms: number, ...tabs: Pick<Context, "liveness">[]) {
    for (let spent = 0; spent < ms; spent += TICK_MS) {
      await advance(TICK_MS)
      for (const tab of tabs) tab.liveness.confirm()
    }
    await advance(0)
  }

  /** An upload that stamps on demand, and ends when told to. */
  function upload(tab: Tab, opts?: WithWriteOptions) {
    let finish: () => void = () => {}
    let target: Extract<UploadTarget, { mode: "stamper" }> | undefined
    const done = tab.coordinator.withWrite(async (given) => {
      if (given.mode === "stamper") target = given
      await new Promise<void>((resolve) => (finish = resolve))
      return "uploaded"
    }, opts)
    const settled = vi.fn()
    done.then(settled, settled)
    return {
      done,
      settled,
      finish: () => finish(),
      started: () => target !== undefined,
      stamp: async () => target!.stamper.stamp(ADDRESS),
    }
  }

  /** A leads and has been in the room with B for long enough to be heard;
   *  B, or with `next` a third tab, is first in line to lead after it. */
  async function uploadingNextToLeader({
    next,
    ...opts
  }: WithWriteOptions & { next?: string } = {}) {
    const a = makeTab("a")
    const b = makeTab("b")
    const third = next === undefined ? undefined : makeTab(next)
    await a.coordinator.withWrite(async () => "x")
    third?.coordinator.startLease()
    const tabs = third ? [a, b, third] : [a, b]
    await tick(LEASE_WAIT_MS + TICK_MS, ...tabs)
    const second = upload(b, opts)
    await advance(0)
    return { a, b: { ...b, next: third }, second }
  }

  /** `tab` is gone without a word: from its browser, its locks and the room. */
  function crash(tab: Tab, ...others: Pick<Context, "liveness">[]) {
    tab.state.frozen = true
    const { id } = tab.liveness
    tab.liveness.id = undefined
    for (const { liveness } of others) {
      liveness.present.delete(id!)
      liveness.absentFor = 0
    }
    browser.dropLocks()
  }

  it("hold one lane between them, and leave the other to another device", async () => {
    const a = makeTab("a")
    const b = makeTab("b")
    const other = makeContext("c")

    await a.coordinator.withWrite(async () => "x")
    await b.coordinator.withWrite(async () => "y")
    await other.coordinator.withWrite(async () => "z")

    expect(a.coordinator.currentPartition).toBe(HOME)
    expect(b.coordinator.currentPartition).toBe(HOME)
    expect(b.stamper.bindPartition).not.toHaveBeenCalled()
    expect(other.coordinator.currentPartition).toBe(OTHER)
  })

  it("upload at the same time, on slots only the leader assigns", async () => {
    const a = makeTab("a")
    const b = makeTab("b")
    await a.coordinator.withWrite(async () => "x")
    const first = upload(a)
    const second = upload(b)
    await advance(0)
    expect([first.started(), second.started()]).toEqual([true, true])

    const slots = [await second.stamp(), await second.stamp()]

    expect(new Set(slots).size).toBe(2)
    expect(a.stamper.assignDataSlot).toHaveBeenCalledTimes(2)
    expect(b.stamper.assignDataSlot).not.toHaveBeenCalled()
    expect(b.stamper.stampAt).toHaveBeenCalledTimes(2)
    second.finish()
    expect(await second.done).toBe("uploaded")
    first.finish()
    expect(await first.done).toBe("uploaded")
  })

  // Past `LEASE_STOP_MS` without a confirmation the leader stops writing, and
  // another device may take the lane soon after.
  it("grants a slot for no longer than the leader's own confirmation lasts", async () => {
    const CONFIRMED_AGO_MS = 4000
    const a = makeTab("a")
    const b = makeTab("b")
    await a.coordinator.withWrite(async () => "x")
    const second = upload(b)
    await advance(0)
    a.liveness.confirmedAgo = CONFIRMED_AGO_MS

    await second.stamp()

    expect(browser.sent.filter(({ type }) => type === "granted")).toMatchObject(
      [{ validForMs: LEASE_STOP_MS - CONFIRMED_AGO_MS }],
    )
    a.liveness.confirm()
    second.finish()
    await second.done
  })

  it("asks for the slots of one task in one message", async () => {
    const a = makeTab("a")
    const b = makeTab("b")
    await a.coordinator.withWrite(async () => "x")
    const second = upload(b)
    await advance(0)

    await Promise.all([second.stamp(), second.stamp(), second.stamp()])

    expect(browser.sent.filter(({ type }) => type === "ask")).toHaveLength(1)
    second.finish()
    await second.done
  })

  it("acknowledges a follower's upload only once the leader has published", async () => {
    const a = makeTab("a")
    const b = makeTab("b")
    await a.coordinator.withWrite(async () => "x")
    laneState.published = []
    let publish: () => void = () => {}
    laneState.duringPublish = () =>
      new Promise<void>((resolve) => (publish = resolve))
    const second = upload(b)
    await advance(0)
    await second.stamp()
    second.finish()
    await advance(1000)
    expect(second.settled).not.toHaveBeenCalled()

    publish()
    await advance(0)
    expect(await second.done).toBe("uploaded")
    expect(laneState.published).toEqual([HOME])
  })

  it("goes on with a follower's upload when its leader closes, above the slots it used", async () => {
    const { a, b, second } = await uploadingNextToLeader()
    const used = [await second.stamp(), await second.stamp()]

    a.coordinator.teardown()
    const later = second.stamp()
    await tick(LEASE_STOP_MS + TICK_MS, b)
    await advance(REPORT_WAIT_MS)

    expect(b.coordinator.currentPartition).toBe(HOME)
    expect(used).toEqual([0, 1])
    expect(await later).toBe(2)
    second.finish()
    expect(await second.done).toBe("uploaded")
    expect(laneState.published).toEqual([HOME, HOME])
  })

  it("goes on when the leader vanished, once it has been absent for long enough", async () => {
    const { a, b, second } = await uploadingNextToLeader()
    expect(await second.stamp()).toBe(0)

    crash(a, b)
    const later = second.stamp()
    await tick(LEASE_WAIT_MS - TICK_MS, b)
    expect(b.coordinator.currentPartition).toBeUndefined()
    b.liveness.absentFor = LEASE_WAIT_MS
    await tick(TICK_MS, b)
    await advance(REPORT_WAIT_MS)

    expect(await later).toBe(1)
    second.finish()
    expect(await second.done).toBe("uploaded")
  })

  it("goes on under a third tab that leads next", async () => {
    const { a, b, second } = await uploadingNextToLeader({ next: "c" })
    expect(await second.stamp()).toBe(0)

    a.coordinator.teardown()
    const later = second.stamp()
    await tick(LEASE_STOP_MS + TICK_MS, b, b.next!)
    await advance(REPORT_WAIT_MS)

    expect(b.next!.stamper.bindPartition).toHaveBeenCalledTimes(1)
    expect(b.stamper.bindPartition).not.toHaveBeenCalled()
    expect(await later).toBe(1)
    second.finish()
    expect(await second.done).toBe("uploaded")
  })

  it("has an upload that had ended acknowledged by the next leader", async () => {
    const { a, b, second } = await uploadingNextToLeader()
    await second.stamp()
    laneState.duringPublish = () => new Promise<void>(() => {})
    second.finish()
    await advance(0)

    laneState.duringPublish = undefined
    crash(a, b)
    b.liveness.absentFor = LEASE_WAIT_MS
    await tick(TICK_MS, b)
    await advance(REPORT_WAIT_MS)

    expect(await second.done).toBe("uploaded")
  })

  it("says that an upload waits while nobody leads it", async () => {
    const heard: boolean[] = []
    const { a, b, second } = await uploadingNextToLeader({
      onWait: (waiting) => heard.push(waiting),
    })
    await second.stamp()
    heard.length = 0

    a.coordinator.teardown()
    await tick(LEASE_STOP_MS + TICK_MS, b)
    expect(heard[0]).toBe(true)
    await advance(REPORT_WAIT_MS)
    expect(heard).toEqual([true, false])
    second.finish()
    await second.done
  })

  it("ends the wait once the leader is heard again", async () => {
    const heard: boolean[] = []
    const { a, b, second } = await uploadingNextToLeader({
      onWait: (waiting) => heard.push(waiting),
    })
    await second.stamp()
    a.coordinator.teardown()
    await tick(LEASE_STOP_MS + TICK_MS, b)
    await advance(REPORT_WAIT_MS)
    heard.length = 0

    // B leads, and the server is late to confirm its connection.
    await advance(LEASE_WAIT_MS + TICK_MS)
    await tick(TICK_MS, b)
    expect(heard).toEqual([true, false])
    expect(await second.stamp()).toBe(1)
    second.finish()
    await second.done
  })

  it("fails the upload when another device held the lane in between", async () => {
    const { a, b, second } = await uploadingNextToLeader()
    await second.stamp()
    const failure = expect(second.done).rejects.toThrow(PartitionLeaseLostError)
    // It asks while A holds, and B answers "free". Its name wins the tie with
    // B once A is gone.
    const bus = join("0")
    const other = new BusLanes(bus).open(
      { accountId: ACCOUNT_ID, batchId: BATCH_ID, partition: HOME },
      { deviceId: "device-0", isBusy: () => false },
    )
    other.claim({ gentle: true })
    a.coordinator.teardown()
    await advance(LEASE_STOP_MS)
    bus.liveness.confirm()
    expect(other.holds()).toBe(true)
    other.release()

    await tick(TICK_MS, b)
    await advance(REPORT_WAIT_MS)
    second.finish()
    await failure
  })

  it("takes the lane it can go on with, though its home lane is free as well", async () => {
    // With this browser's home lane taken, A gets the other one.
    const holder = new BusLanes(join("0")).open(
      { accountId: ACCOUNT_ID, batchId: BATCH_ID, partition: HOME },
      { deviceId: "device-0", isBusy: () => true },
    )
    holder.claim()
    expect(holder.holds()).toBe(true)
    const { a, b, second } = await uploadingNextToLeader()
    expect(a.coordinator.currentPartition).toBe(OTHER)
    await second.stamp()
    holder.release()

    a.coordinator.teardown()
    await tick(LEASE_STOP_MS + TICK_MS, b)
    await advance(REPORT_WAIT_MS)
    expect(b.coordinator.currentPartition).toBe(OTHER)
    expect(await second.stamp()).toBe(1)
    second.finish()
    await second.done
  })

  it("goes on after a claim that another device gave up without the lane", async () => {
    const { a, b, second } = await uploadingNextToLeader()
    expect(await second.stamp()).toBe(0)
    const other = new BusLanes(join("0")).open(
      { accountId: ACCOUNT_ID, batchId: BATCH_ID, partition: HOME },
      { deviceId: "device-0", isBusy: () => false },
    )
    other.claim({ gentle: true })
    other.release()
    a.coordinator.teardown()
    await tick(LEASE_STOP_MS + TICK_MS, b)
    await advance(REPORT_WAIT_MS)
    expect(await second.stamp()).toBe(1)
    second.finish()
    await second.done
  })

  it("fails an upload that has not reported its slots in time", async () => {
    const { a, b, second } = await uploadingNextToLeader({ next: "c" })
    await second.stamp()
    b.state.frozen = true
    a.coordinator.teardown()
    await tick(LEASE_STOP_MS, b, b.next!)
    await advance(REPORT_WAIT_MS)
    expect(b.next!.coordinator.currentPartition).toBe(HOME)

    b.state.frozen = false
    await tick(TICK_MS, b, b.next!)
    await expect(second.stamp()).rejects.toThrow(PartitionLeaseLostError)
    second.finish()
    await expect(second.done).rejects.toThrow(PartitionLeaseLostError)
  })

  it("waits for a report that takes a while", async () => {
    const { a, b, second } = await uploadingNextToLeader({ next: "c" })
    await second.stamp()
    a.coordinator.teardown()
    await tick(LEASE_STOP_MS - TICK_MS, b, b.next!)
    // B hears nothing while C takes the lane and asks, and then all of it.
    const channel = b.channel()
    const hear = channel.onmessage
    const missed: MessageEvent[] = []
    channel.onmessage = (event) => missed.push(event)
    const asked = () => browser.sent.some(({ type }) => type === "take-over")
    for (let i = 0; i < 100 && !asked(); i++) {
      await advance(100)
      for (const tab of [b, b.next!]) tab.liveness.confirm()
    }
    expect(asked()).toBe(true)
    await advance(REPORT_WAIT_MS / 2)
    channel.onmessage = hear
    for (const event of missed) hear!(event)
    await advance(REPORT_WAIT_MS)

    expect(await second.stamp()).toBe(1)
    expect(b.next!.coordinator.currentPartition).toBe(HOME)
    second.finish()
    await second.done
  })

  it("fails the upload under a one-off leader, which is gone again in a moment", async () => {
    const a = makeTab("a")
    const once = makeTab("b", { mode: "oneshot" })
    const c = makeTab("c")
    await a.coordinator.withWrite(async () => "x")
    const next = upload(once)
    await tick(LEASE_WAIT_MS + TICK_MS, a, once, c)
    const second = upload(c)
    await advance(0)
    await second.stamp()
    const failure = expect(second.done).rejects.toThrow(PartitionLeaseLostError)

    next.finish()
    a.coordinator.teardown()
    await tick(LEASE_STOP_MS + TICK_MS, once, c)
    const own = once.coordinator.withWrite(async () => "y")
    await tick(LEASE_WAIT_MS, once, c)
    expect(await own).toBe("y")
    second.finish()
    await failure
  })

  /**
   * B next to a leader on the home lane, whose replies B does not hear: it
   * asks again on every announcement, so several questions are open.
   * `reply` hands it one.
   */
  async function askingUnheard() {
    const a = makeTab("a")
    const b = makeTab("b")
    await a.coordinator.withWrite(async () => "x")
    const hear = b.channel().onmessage
    b.channel().onmessage = (event) => {
      if (event.data.type !== "holding") hear?.(event)
    }
    await tick(LEASE_WAIT_MS + 2 * TICK_MS, a, b)
    const replies = browser.sent.filter(({ type }) => type === "holding")
    expect(replies.length).toBeGreaterThan(1)
    return {
      replies,
      reply: (data: SlotMessage) =>
        hear?.(new MessageEvent("message", { data })),
      continues: () =>
        b.lanes.canContinue({
          accountId: ACCOUNT_ID,
          batchId: BATCH_ID,
          partition: HOME,
        }),
    }
  }

  // A reply is read against what held when its question was asked. Against a
  // later question's, it would forget a claim that took the lane in between.
  it("takes the reply to its last question only, not one to a question before it", async () => {
    const { replies, reply, continues } = await askingUnheard()

    reply(replies[0])
    expect(continues()).toBe(false)

    reply(replies[replies.length - 1])
    expect(continues()).toBe(true)
  })

  it("takes no reply about another lane as the hold of the one it asked about", async () => {
    const { replies, reply, continues } = await askingUnheard()

    reply({ ...replies[replies.length - 1], partition: OTHER } as SlotMessage)

    expect(continues()).toBe(false)
  })

  it("is told nothing of the lane by a leader that may not write on it", async () => {
    const a = makeTab("a")
    await a.coordinator.withWrite(async () => "x")
    const b = makeTab("b")
    const question = { type: "who-holds", from: "b", request: 1 } as const
    const answers = () => browser.sent.filter(({ type }) => type === "holding")

    b.channel().postMessage(question)
    await advance(0)
    expect(answers()).toHaveLength(1)

    a.liveness.confirmedAgo = LEASE_STOP_MS
    b.channel().postMessage(question)
    await advance(0)
    expect(answers()).toHaveLength(1)
  })

  it("goes on with no upload that reports on another hold", async () => {
    const { a, b, second } = await uploadingNextToLeader()
    await second.stamp()
    a.coordinator.teardown()
    const asked = () => browser.sent.some(({ type }) => type === "take-over")
    for (let i = 0; i < 100 && !asked(); i++) {
      await advance(100)
      b.liveness.confirm()
    }
    makeTab("c")
      .channel()
      .postMessage({
        type: "report",
        upload: "stranger",
        hold: "other#1",
        buckets: [0],
        counters: [5],
      })
    await advance(REPORT_WAIT_MS)

    expect(await second.stamp()).toBe(1)
    second.finish()
    await second.done
  })

  it("fails the upload when the next leader gets no lane", async () => {
    const { a, b, second } = await uploadingNextToLeader()
    await second.stamp()
    const failure = expect(second.done).rejects.toThrow(PartitionLeaseLostError)
    crash(a, b)
    await tick(SLOT_WAIT_TIMEOUT_MS + TICK_MS, b)
    second.finish()
    await failure
  })

  // A leader that gets no lane says so, and its own uploads hear it. With its
  // connection unconfirmed it says nothing, and an upload would wait the whole
  // time it gives a leader to go on with it.
  it("fails the upload as soon as the next leader has no lane, though it cannot say so", async () => {
    const { a, b, second } = await uploadingNextToLeader()
    await second.stamp()
    const failure = expect(second.done).rejects.toThrow(PartitionLeaseLostError)
    crash(a, b)
    await advance(LEASE_WAIT_MS + 2 * TICK_MS)
    b.liveness.confirmedAgo = LEASE_STOP_MS
    expect(
      LEASE_WAIT_MS + 2 * TICK_MS + SLOT_WAIT_TIMEOUT_MS + TICK_MS,
    ).toBeLessThan(CONTINUE_WITHIN_MS)

    await advance(SLOT_WAIT_TIMEOUT_MS + TICK_MS)

    const stamped = vi.fn()
    second.stamp().then(stamped, stamped)
    await advance(0)
    expect(stamped).toHaveBeenCalledWith(expect.any(PartitionLeaseLostError))
    second.finish()
    await failure
  })

  it("takes over from a leader gone silent for an upload that is under way", async () => {
    const { a, b, second } = await uploadingNextToLeader()
    await second.stamp()
    a.state.frozen = true
    const later = second.stamp()
    await tick(LEASE_WAIT_MS + 2 * TICK_MS, b)
    await advance(REPORT_WAIT_MS)

    expect(b.coordinator.currentPartition).toBe(HOME)
    expect(a.coordinator.currentPartition).toBeUndefined()
    expect(await later).toBe(1)
    second.finish()
    expect(await second.done).toBe("uploaded")
  })

  it("does not hand its lane over while a follower uploads", async () => {
    const a = makeTab("a")
    const b = makeTab("b")
    const c = makeContext("c")
    const d = makeContext("d", { deviceId: "device-d-1" })
    await a.coordinator.withWrite(async () => "x")
    await c.coordinator.withWrite(async () => "z")
    const other = c.coordinator.withWrite(() => new Promise(() => {}))
    other.catch(() => {})
    const second = upload(b)
    await advance(0)
    await second.stamp()
    const waiting = d.coordinator.withWrite(async () => "d")
    // Longer than the slot can be stamped on, so the open upload alone keeps it.
    await tick(
      LEASE_STOP_MS + PEER_YIELD_MIN_IDLE_MS + 2 * NEXT_LANE_AFTER_MS,
      a,
      b,
      d,
    )
    expect(a.coordinator.currentPartition).toBe(HOME)

    second.finish()
    expect(await second.done).toBe("uploaded")
    await tick(LEASE_STOP_MS + PEER_YIELD_MIN_IDLE_MS, a, b, d)
    await advance(1000)
    expect(await waiting).toBe("d")
    expect(a.coordinator.currentPartition).toBeUndefined()
    expect(b.coordinator.currentPartition).toBeUndefined()
  })

  it("forgets a follower that went silent, once none of its slots can be stamped on", async () => {
    const a = makeTab("a")
    const b = makeTab("b")
    await a.coordinator.withWrite(async () => "x")
    const second = upload(b)
    await advance(0)
    await second.stamp()
    b.state.frozen = true
    await tick(UPLOAD_SILENT_MS + TICK_MS, a)

    b.state.frozen = false
    await expect(second.stamp()).rejects.toThrow(PartitionLeaseLostError)
    second.finish()
    await expect(second.done).rejects.toThrow(PartitionLeaseLostError)
  })

  // An upload that is open keeps the lane with its leader. One whose context
  // is gone says nothing any more, and must stop counting, or the lane is
  // never free again.
  it("hands its lane over once the context of an open upload has gone silent", async () => {
    const a = makeTab("a")
    const c = makeContext("c")
    const d = makeContext("d", { deviceId: "device-d-1" })
    await a.coordinator.withWrite(async () => "x")
    await c.coordinator.withWrite(async () => "z")
    const other = c.coordinator.withWrite(() => new Promise(() => {}))
    other.catch(() => {})
    // A context of A's browser opens an upload, and is closed without a word.
    browser
      .openChannel(BATCH_ID)
      .postMessage({ type: "open", upload: crypto.randomUUID(), wait: "block" })
    await advance(0)
    const waiting = d.coordinator.withWrite(async () => "d")
    const settled = vi.fn()
    waiting.then(settled, settled)

    await tick(PEER_YIELD_MIN_IDLE_MS + 2 * NEXT_LANE_AFTER_MS, a, d)
    expect(settled).not.toHaveBeenCalled()

    await tick(UPLOAD_SILENT_MS, a, d)
    await advance(1000)
    expect(await waiting).toBe("d")
    expect(a.coordinator.currentPartition).toBeUndefined()
  })

  it("leaves a slot unused that arrives after its deadline, and asks for another", async () => {
    const a = makeTab("a")
    const b = makeTab("b")
    await a.coordinator.withWrite(async () => "x")
    const second = upload(b)
    await advance(0)
    const { onmessage } = b.channel()
    const late: MessageEvent[] = []
    b.channel().onmessage = (event) => {
      if (event.data.type === "granted" && late.length === 0) late.push(event)
      else onmessage?.(event)
    }

    const stamped = second.stamp()
    await tick(LEASE_STOP_MS, a, b)
    onmessage?.(late[0])
    await advance(0)

    expect(late[0].data.slots).toEqual([0])
    expect(await stamped).toBe(1)
    second.finish()
    await second.done
  })

  it("keeps the lane on closing until no granted slot can be stamped on", async () => {
    const a = makeTab("a")
    const b = makeTab("b")
    await a.coordinator.withWrite(async () => "x")
    const second = upload(b)
    await advance(0)
    await second.stamp()
    const failure = expect(second.done).rejects.toThrow(PartitionLeaseLostError)
    // Gone without a word: A cannot know that nothing more is stamped.
    b.state.frozen = true
    b.coordinator.teardown()
    second.finish()
    await failure

    a.coordinator.teardown()
    const claimant = new BusLanes(join("z")).open(
      { accountId: ACCOUNT_ID, batchId: BATCH_ID, partition: HOME },
      { deviceId: "device-z", isBusy: () => false },
    )
    claimant.claim()
    await advance(LEASE_STOP_MS - 1)
    expect(claimant.holds()).toBe(false)

    await advance(1)
    claimant.release()
    claimant.claim()
    expect(claimant.holds()).toBe(true)
  })

  it("tells a follower why there is no lane", async () => {
    const a = makeTab("a")
    const b = makeTab("b")
    a.liveness.absentFor = 0
    a.coordinator.startLease()
    await advance(0)

    const write = b.coordinator.withWrite(async () => "y", { wait: "skip" })
    const failure = expect(write).rejects.toThrow(PartitionContendedError)
    await tick(SLOT_WAIT_TIMEOUT_MS, a, b)
    await failure
  })

  it("takes the lead from a leader that has gone silent, whose own upload then fails", async () => {
    const a = makeTab("a")
    const b = makeTab("b")
    await a.coordinator.withWrite(async () => "x")
    const first = upload(a)
    await advance(0)
    a.state.frozen = true

    const second = upload(b)
    await tick(LEASE_WAIT_MS - TICK_MS, b)
    expect(second.started()).toBe(false)
    await tick(2 * TICK_MS, b)
    await advance(1000)

    expect(second.started()).toBe(true)
    expect(b.stamper.bindPartition).toHaveBeenCalledTimes(1)
    expect(a.coordinator.currentPartition).toBeUndefined()
    first.finish()
    await expect(first.done).rejects.toThrow(PartitionLeaseLostError)
    second.finish()
    expect(await second.done).toBe("uploaded")
  })

  it("gives way to its own browser's claim before it hears that its lock is gone", async () => {
    // B's lock is another one, as if B had stolen A's while A slept: A gets
    // its own once, and never again.
    const { locks, openChannel } = makeBrowser()
    let granted = false
    const once: BrowserLocks = {
      request: (...args: unknown[]) => {
        if (granted) return new Promise(() => {})
        granted = true
        return Reflect.apply(locks!.request, locks, args)
      },
    }
    const a = {
      ...makeContext("a", { browser: { locks: once, openChannel } }),
      state: { frozen: false },
      channel: () => openChannel(BATCH_ID),
    }
    await a.coordinator.withWrite(async () => "x")
    const first = upload(a)
    await advance(0)

    const b = makeContext("b", { deviceId: DEVICE })
    expect(await b.coordinator.withWrite(async () => "y")).toBe("y")

    expect(b.coordinator.currentPartition).toBe(HOME)
    expect(a.coordinator.currentPartition).toBeUndefined()
    first.finish()
    await expect(first.done).rejects.toThrow(PartitionLeaseLostError)
  })

  it("leaves a leader alone that is connected and only waits for a lane", async () => {
    const a = makeTab("a")
    const b = makeTab("b")
    a.liveness.absentFor = 0
    b.liveness.absentFor = 0
    a.coordinator.startLease()

    const second = upload(b)
    await tick(2 * LEASE_WAIT_MS, a, b)
    expect(second.started()).toBe(false)

    a.liveness.absentFor = LEASE_WAIT_MS
    await tick(TICK_MS, a, b)
    await advance(1000)
    expect(second.started()).toBe(true)
    expect(b.stamper.bindPartition).not.toHaveBeenCalled()
    second.finish()
    await second.done
  })

  it("does not take the lead while its own connection is unconfirmed", async () => {
    const a = makeTab("a")
    const b = makeTab("b")
    await a.coordinator.withWrite(async () => "x")
    a.state.frozen = true
    b.liveness.confirmedAgo = Infinity

    const second = upload(b)
    const failure = expect(second.done).rejects.toThrow(
      AccountBusUnavailableError,
    )
    await advance(2 * LEASE_WAIT_MS)
    expect(a.coordinator.currentPartition).toBe(HOME)

    b.coordinator.teardown()
    await failure.catch(() => {})
  })

  it("does not wait on a one-off context for longer than it leads", async () => {
    const a = makeTab("a", { mode: "oneshot" })
    const b = makeTab("b")
    const first = upload(a)
    await advance(0)
    const second = upload(b)
    await advance(1000)
    expect(second.started()).toBe(false)

    first.finish()
    await first.done
    a.coordinator.teardown()
    await advance(1000)
    expect(second.started()).toBe(true)
    second.finish()
    expect(await second.done).toBe("uploaded")
  })

  it("stops waiting for the leader when the write is aborted", async () => {
    const a = makeTab("a")
    const b = makeTab("b")
    await a.coordinator.withWrite(async () => "x")
    a.state.frozen = true
    const abort = new AbortController()
    const heard: boolean[] = []
    const second = upload(b, {
      signal: abort.signal,
      onWait: (waiting) => heard.push(waiting),
    })
    const failure = expect(second.done).rejects.toMatchObject({
      code: "aborted",
    })
    await advance(0)
    abort.abort()
    await failure
    expect(heard).toEqual([true, false])
    expect(second.started()).toBe(false)
  })
})
