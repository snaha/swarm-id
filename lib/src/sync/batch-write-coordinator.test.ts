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
      _counter: Uint32Array,
      stillHeld: () => Promise<boolean>,
    ): Promise<void> {
      if (laneState.publishError) throw laneState.publishError
      await laneState.duringPublish?.(stillHeld)
      laneState.published.push(this.opts.partition)
      laneState.publishedSeq = (laneState.publishedSeq ?? 0) + 1
    }
  },
}))

// The write lock is per browser. The contexts of these tests stand for
// different browsers sharing one process, so each gets a lock of its own:
// where the runtime has Web Locks, one context's upload in flight would
// otherwise hold up another's on a different lane.
vi.mock("../utils/batch-write-lock", () => ({
  withBatchWriteLock: vi.fn(
    <T>(_batchId: string, op: () => Promise<T>): Promise<T> => op(),
  ),
}))

import {
  AccountBusUnavailableError,
  BatchWriteCoordinator,
  LANE_RESUME_ATTEMPTS,
  LANE_RESUME_RETRY_MS,
  ROOM_CONFIRM_TIMEOUT_MS,
  LANE_RESUME_TIMEOUT_MS,
  NEXT_LANE_AFTER_MS,
  PEER_YIELD_MIN_IDLE_MS,
  PartitionContendedError,
  SLOT_WAIT_TIMEOUT_MS,
  deviceHomePartition,
  type BatchWriteCoordinatorDeps,
} from "./batch-write-coordinator"
import { BusLanes, LEASE_STOP_MS, LEASE_WAIT_MS } from "./bus-lease"
import { makeRoom, type FakeLiveness } from "./bus-lease-test-utils"
import { withBatchWriteLock } from "../utils/batch-write-lock"
import { createTestSigner } from "../proxy/feeds/epochs/test-utils"

// Chosen so the home lane at two partitions is lane 0.
const DEVICE = "device-alpha-1"
const BATCH_ID = "ab".repeat(32)
const ACCOUNT_ID = "aa".repeat(20)
const PARTITION_COUNT = 2
const HOME = 0
const OTHER = 1
const WALL_CLOCK_STEP_MS = 60_000

/** A controllable stand-in for the bound stamper, recording call order. */
function makeStamper(calls: string[]) {
  return {
    unbindPartition: vi.fn(() => calls.push("unbind")),
    bindPartition: vi.fn((bound: { partition: number }) =>
      calls.push(`bind ${bound.partition}`),
    ),
    setLeaseValidUntil: vi.fn(),
    getLocalCounter: (): Uint32Array | undefined => new Uint32Array(8),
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
    deviceId: DEVICE,
    accountId: ACCOUNT_ID,
    lanes,
    backupSigner: createTestSigner() as PrivateKey,
    swarmEncryptionKey: new Uint8Array(32),
    partitionCount: PARTITION_COUNT,
    mode: "persistent",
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
    expect(laneState.published).toEqual([HOME, HOME, HOME])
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

  // The write lock is held for as long as the op runs: a stamp that waits
  // forever keeps every other writer of the batch in this browser waiting.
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
  it("queues for the write lock with the write's signal and onWait", async () => {
    const a = makeContext("a")
    const { signal } = new AbortController()
    const onWait = vi.fn()

    await a.coordinator.withWrite(async () => "x", { signal, onWait })

    expect(withBatchWriteLock).toHaveBeenLastCalledWith(
      BATCH_ID,
      expect.any(Function),
      signal,
      onWait,
    )
  })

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
    laneState.duringResume = () => {
      heard.push("resume")
    }

    await a.coordinator.withWrite(
      async () => {
        heard.push("op")
        return "x"
      },
      { onWait: (waiting) => heard.push(waiting) },
    )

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
