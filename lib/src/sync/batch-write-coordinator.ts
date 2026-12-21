// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * `BatchWriteCoordinator` — the write path for one account+batch.
 *
 * Owns everything needed to **write to a shared postage batch as the holder of
 * one of its lanes**, and nothing about client communication:
 *   - taking a lane over the account bus (`bus-lease.ts`),
 *   - resuming and publishing the lane's counter (`lane-state.ts`),
 *   - which context of the browser leads the batch (`batch-leadership.ts`),
 *     and the uploads of the ones that do not.
 *
 * Two consumers share it:
 *   - the proxy iframe — long-lived (`mode: "persistent"`): eager
 *     `startLease()`; an upload that cannot get a lane waits for one and then
 *     throws.
 *   - `sync-account` — one-off (`mode: "oneshot"`): a write waits only as long
 *     as a context alone in the room needs, and throws
 *     `PartitionContendedError` so the caller skips.
 *
 * One context per browser and batch leads (#1178): it alone claims a lane,
 * assigns its slots and publishes its counter. The others ask it for slots
 * (`batch-follower.ts`, `slot-grants.ts`), then sign and upload by
 * themselves, at the same time as it does. Which context leads is decided by
 * a Web Lock; whether it may write is not, that is the bus lease's. Nothing
 * is stored on Swarm to say who holds a lane. See
 * `docs/BatchWriteCoordinator.md`.
 *
 * ## Losing the lane during an upload
 *
 * The lane can go while an upload is mid-`stamp()`: the connection went
 * unconfirmed for too long. The stamper carries a deadline, moved forward by
 * every confirmation, past which `stamp()` throws `PartitionLeaseLostError`,
 * so the upload stops by itself; and the hold is checked again before the
 * upload is acknowledged. A handover never lands mid-upload: a holder with a
 * write in flight, its own or another context's, answers a claim `lane-held`
 * and keeps the lane.
 *
 * An upload on a leader's slots can outlive that leader. The next one goes on
 * with it if nobody else can have held the lane in between
 * (`known-holds.ts`): it asks which slots were used and starts above them.
 * Otherwise the upload fails.
 */

import { Bee, BatchId, PrivateKey } from "@ethersphere/bee-js"
import { keccak256 } from "@ethersphere/core-sdk"
import {
  PartitionLeaseLostError,
  UtilizationAwareStamper,
  toBucket,
} from "../utils/batch-utilization"
import { abortedError } from "../errors"
import { TimeoutError, sleep, withTimeout } from "../utils/promise"
import {
  LEASE_STOP_MS,
  LEASE_WAIT_MS,
  type BusLane,
  type BusLanes,
} from "./bus-lease"
import { BatchFollower, type FollowedUpload } from "./batch-follower"
import { BatchLeadership, type BrowserLocks } from "./batch-leadership"
import { LaneState } from "./lane-state"
import { SlotGrants } from "./slot-grants"
import {
  SlotMessageSchema,
  openSlotChannel,
  type FailureReason,
  type SlotChannel,
  type SlotMessage,
  type SlotReport,
} from "./slot-messages"
import { SYNC_READ_TIMEOUT_MS } from "./timing-constants"
import type { HoldQuestion } from "./known-holds"
import type { UploadTarget } from "../proxy/upload"
import type { StampWorkerPool } from "../proxy/stamp-worker-pool"

/** Hard cap on getting a lane: the wait for one, then `LANE_RESUME_TIMEOUT_MS`. */
export const LANE_ACQUIRE_TIMEOUT_MS = 120000
/**
 * How long an upload waits on the account's other contexts: for the
 * connection to them to be confirmed, and for them to confirm its entry.
 */
export const ROOM_CONFIRM_TIMEOUT_MS = 45000
/**
 * Read limits the read of a lane's published counter may take. The search for
 * its newest entry waits for a miss in every round, up to ten limits each
 * (`partition-state.ts`): one round for a lane nothing was published on, five
 * for a lane with up to 4095 entries. Fifteen limits cover a round at its
 * slowest and the public gateway's usual misses (about 2 s) in the others.
 */
const LANE_RESUME_READ_LIMITS = 15
/**
 * How long the read of a lane's published counter may take. The lane is
 * answered "held" meanwhile, so a read that never ends must not keep it.
 * Inside `LANE_ACQUIRE_TIMEOUT_MS`.
 */
export const LANE_RESUME_TIMEOUT_MS =
  LANE_RESUME_READ_LIMITS * SYNC_READ_TIMEOUT_MS
/** How often a lane's state is read before the write is failed, and how long
 *  apart. All of them fit in `LANE_RESUME_TIMEOUT_MS`. */
export const LANE_RESUME_ATTEMPTS = 3
export const LANE_RESUME_RETRY_MS = 3000
/** How long a blocking write waits for a lane to be handed over. */
export const SLOT_WAIT_TIMEOUT_MS = 30000
/**
 * How long a one-off write waits. A context that has just joined must see
 * everyone else absent for `LEASE_WAIT_MS` before it may take a lane nobody
 * answers for, so anything shorter would never succeed on a fresh page.
 */
const ONESHOT_WAIT_TIMEOUT_MS = LEASE_WAIT_MS + 2000
/**
 * Every lane is asked for gently first: one nobody holds is taken, and a
 * holder is left alone. Only when every lane has answered "held" is the
 * holder of the device's home lane asked to hand over, and after each such
 * step the holder of the next lane as well.
 */
export const NEXT_LANE_AFTER_MS = 1500
/** How long a new leader waits for the uploads of the one before it to say
 *  which slots they used. One that is later than that fails. */
export const REPORT_WAIT_MS = 1000
/** How often a pending claim is looked at when nothing else wakes it. */
const CLAIM_POLL_MS = 250
/** A write that finds its lane gone before it starts asks again this often. */
const MAX_WRITE_ATTEMPTS = 3

/**
 * Minimum idle time before a holder hands its lane to a context that asks.
 * Non-zero so a holder between two uploads of a burst does not give the lane
 * away and ask for it back.
 */
export const PEER_YIELD_MIN_IDLE_MS = 3000

/**
 * Thrown by `withWrite` when no lane could be taken: every lane is held by a
 * context that is writing, or this context has no confirmed connection to the
 * account bus. `sync-account` catches it and skips the publish — distinct
 * from an operational error (missing stamper, a failed read), which
 * propagates so it can be logged as an error rather than as contention.
 */
export class PartitionContendedError extends Error {
  constructor(
    message = "All partitions are held by other devices.",
    readonly accountId?: string,
  ) {
    super(message)
    this.name = "PartitionContendedError"
  }
}

/**
 * No lane could be asked for: this context has no confirmed connection to
 * the account's other devices, or none at all (a build with no signaling
 * server). Nobody is holding it up, so waiting or trying another lane does
 * not help; a contended lane it is all the same to a caller that skips.
 */
export class AccountBusUnavailableError extends PartitionContendedError {
  constructor(accountId?: string) {
    super(
      "This context is not connected to the account's other devices, so it cannot write to a shared batch.",
      accountId,
    )
    this.name = "AccountBusUnavailableError"
  }
}

/** Long-lived (proxy) vs one-off (`sync-account`) behaviour. */
export type CoordinatorMode = "persistent" | "oneshot"

/** Per-transition snapshot handed to `onLeaseChange`. */
export interface LeaseChangeInfo {
  currentPartition: number | undefined
  isReadOnly: boolean
}

export interface WithWriteOptions {
  useWorkers?: boolean
  workerCount?: number
  /** Override the mode default: persistent → "block", oneshot → "skip". */
  wait?: "block" | "skip"
  /**
   * A write aborted while it waited (for a lane, the leading context or a
   * confirmation) stops there. A lane being taken for it is still taken.
   */
  signal?: AbortSignal
  /**
   * Hears `true` as the write starts waiting for its drive (for a lane, for an
   * overdue confirmation before one can be taken, or for the context that
   * leads to have one) and `false` as that wait ends. Reading the lane's
   * published counter here and the write itself are not waits.
   */
  onWait?: (waiting: boolean) => void
}

/** A lane acquisition in progress, shared by everyone waiting for it. */
interface Acquisition {
  done: Promise<void>
  /** `Date.now()` at which to stop asking. Each write that joins gets its
   *  own full wait. */
  deadline: number
  /** In a wait right now, as opposed to reading the lane's state. */
  waiting: boolean
  listeners: Set<(waiting: boolean) => void>
}

export interface BatchWriteCoordinatorDeps {
  bee: Bee
  /** Postage batch id (hex): what the browser's contexts share a leader for. */
  batchId: string
  /** Already created + account-bound by the caller; the coordinator only
   *  binds/unbinds the held partition on it. */
  stamper: UtilizationAwareStamper
  /** This device's identity: which lane is asked for first. */
  deviceId: string
  accountId: string
  /**
   * This context's lanes on the account bus. Without them a batch that is
   * split into partitions cannot be written: there is nobody to ask.
   */
  lanes?: BusLanes
  /** Owns the lane's published state (derived from the account key). */
  backupSigner: PrivateKey
  swarmEncryptionKey: Uint8Array
  partitionCount: number
  mode: CoordinatorMode
  /** Flush stamper bucket state after a write (proxy: `saveStamperState`). */
  flushStamperState?: () => Promise<void>
  /** Build/reuse a parallel-signing worker pool (proxy: `getOrCreateWorkerPool`). */
  getWorkerPool?: (count?: number) => Promise<StampWorkerPool | undefined>
  /** Fired on every partition / read-only transition. */
  onLeaseChange?: (info: LeaseChangeInfo) => void
  /** Fired when a lane is taken and its counter bound. */
  onLeaseAcquired?: (partition: number) => void
  /** The browser's locks and the batch's channel in it; a test stands in for
   *  a browser of its own. */
  browser?: {
    locks: BrowserLocks | undefined
    openChannel: (batchId: string) => SlotChannel
  }
}

/** This browser's, where it has them; Node has no Web Locks before 24. */
const THIS_BROWSER: NonNullable<BatchWriteCoordinatorDeps["browser"]> = {
  get locks() {
    return typeof navigator === "undefined" ? undefined : navigator.locks
  },
  openChannel: openSlotChannel,
}

/**
 * The lane a device asks for first: a fixed function of its id, so devices
 * spread over the lanes and one device keeps coming back to the same one.
 */
export function deviceHomePartition(
  deviceId: string,
  partitionCount: number,
): number {
  const hash = keccak256(new TextEncoder().encode(deviceId))
  const n = ((hash[0] << 24) | (hash[1] << 16) | (hash[2] << 8) | hash[3]) >>> 0
  return n % partitionCount
}

/**
 * `work`, or a rejection as soon as `signal` aborts. `work` goes on: it may be
 * shared with other callers.
 */
function orAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  if (signal.aborted) return Promise.reject(abortedError(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortedError(signal))
    signal.addEventListener("abort", onAbort, { once: true })
    work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort))
  })
}

function failureOf(error: unknown): { reason: FailureReason; message: string } {
  return {
    reason:
      error instanceof PartitionLeaseLostError
        ? "lane-lost"
        : error instanceof AccountBusUnavailableError
          ? "not-connected"
          : error instanceof PartitionContendedError
            ? "contended"
            : "other",
    message: error instanceof Error ? error.message : String(error),
  }
}

export class BatchWriteCoordinator {
  private readonly deps: BatchWriteCoordinatorDeps

  /** This batch's lanes this context takes part in, opened on first use. */
  private lanes = new Map<number, BusLane>()
  private states = new Map<number, LaneState>()
  /** The lane whose counter is bound on the stamper. */
  private held: number | undefined
  /** Counts holds: every bind and every loss of the bound lane. An upload
   *  is acknowledged only under the hold it began with. */
  private hold = 0
  /** A lane just taken whose published counter is still being read. */
  private resuming: number | undefined
  private readOnly: boolean = false
  /** Wall-clock ms of the last upload activity. */
  private lastActivityAt: number = 0
  /** Uploads currently executing; a holder with one does not hand over. */
  private activeUploadCount: number = 0
  /** The one lane acquisition in progress, shared by everyone waiting. */
  private acquiring: Acquisition | undefined
  /** Counts acquisitions, so one that outlived its timeout binds nothing. */
  private acquireRun = 0
  /** Cuts the claim loop's sleep short: a lane was taken or lost. */
  private wakeClaim: (() => void) | undefined
  private stopConfirmed: (() => void) | undefined
  /** Set by `teardown()`. A disposed coordinator never takes a lane again: an
   *  in-flight `withWrite` can outlive a disconnect or sign-out. */
  private disposed: boolean = false
  /** Ends every wait for a confirmation: teardown, an abort, a lost lane. */
  private confirmWaiters = new Set<() => void>()

  /** This context's name among those of its browser. */
  private readonly id = crypto.randomUUID()
  private readonly channel: SlotChannel
  private readonly leadership: BatchLeadership
  private readonly follower: BatchFollower
  private readonly grants: SlotGrants
  /** Writes waiting to learn who leads, woken when this context does. */
  private leadWaiters = new Set<() => void>()
  /** Giving the lane up, until no slot granted on it can be stamped on. */
  private leaving:
    | {
        timer: ReturnType<typeof setTimeout> | undefined
        done: Promise<void>
        finish: () => void
      }
    | undefined
  /** The hold before the one just begun, if its uploads may go on. */
  private continues: string | undefined
  /** The uploads of that hold that have reported, by id. */
  private reports: Map<string, SlotReport> | undefined
  /** The last time it asked the leader whether it holds the lane. */
  private asked:
    | { request: number; partition: number; question: HoldQuestion }
    | undefined
  private questions = 0
  /** The channel is closed: nothing more is said or heard. */
  private closed = false
  /** The publish under way, and the one that starts when it ends. */
  private publishing: Promise<void> = Promise.resolve()
  private nextPublish: Promise<void> | undefined

  constructor(deps: BatchWriteCoordinatorDeps) {
    this.deps = deps
    const browser = deps.browser ?? THIS_BROWSER
    this.channel = browser.openChannel(deps.batchId)
    this.channel.onmessage = (event) => this.receive(event.data)
    this.leadership = new BatchLeadership({
      batchId: deps.batchId,
      locks: browser.locks,
      onLead: () => this.onLead(),
      onStolen: () => this.stepDown(),
    })
    this.follower = new BatchFollower({
      // An upload that began under another leader can go on under this one.
      send: (message) => {
        if (!this.leadership.leading) this.send(message)
        else if (message.type !== "open") {
          queueMicrotask(() => this.grants.receive(message))
        }
      },
      errorOf: (reason, message) => this.errorOf(reason, message),
      onLeaderChange: () => this.emitLeaseChange(),
      // Only a context that could claim a lane itself gains by leading.
      onLeaderSilent: () => {
        if (this.leadership.leading) return true
        if (!this.connected()) return false
        this.leadership.steal()
        return true
      },
    })
    this.grants = new SlotGrants({
      send: (message) => {
        this.send(message)
        this.follower.receive(message)
      },
      leader: this.id,
      nameOf: (hold) => this.holdName(hold),
      isOwn: (name) => name.startsWith(this.holdName("")),
      begin: (wait) => this.holdFor(wait),
      assign: (hold, buckets) => this.assignSlots(hold, buckets),
      commit: (hold) => this.commitAndFlush(hold),
      reasonOf: failureOf,
      onEnd: () => {
        this.lastActivityAt = Date.now()
        if (this.leaving) this.letGo()
      },
    })
    this.stopConfirmed = deps.lanes?.onConfirmed(() => {
      this.syncStampDeadline()
      this.grants.dropSilent()
      this.announce()
      this.follower.check()
    })
  }

  /** The partition this browser writes on, taken here or by the context that
   *  leads; undefined while it has none. */
  get currentPartition(): number | undefined {
    return this.held ?? this.follower.partition
  }

  /** True when the last attempt to take a lane failed, here or there. */
  get isReadOnly(): boolean {
    return this.readOnly || this.follower.readOnly
  }

  /** The account this coordinator (and its batch) was built for — exposed so
   *  the proxy can refuse to publish a snapshot assembled for a different
   *  account through this coordinator's batch. */
  get accountId(): string {
    return this.deps.accountId
  }

  get batchId(): string {
    return this.deps.batchId
  }

  // ---- write entry point --------------------------------------------------

  /**
   * The single write entry point. Makes sure this browser holds a lane, here
   * or in the context that leads, runs `op` against a stamper upload target,
   * and has the counter published. Writes run side by side, in one context
   * and across them. Subsidised mode is NOT a coordinator concern — the proxy
   * only calls this in stamper mode.
   */
  async withWrite<T>(
    op: (target: UploadTarget) => Promise<T>,
    opts?: WithWriteOptions,
  ): Promise<T> {
    const wait =
      opts?.wait ?? (this.deps.mode === "persistent" ? "block" : "skip")
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
      if (opts?.signal?.aborted) throw abortedError(opts.signal)
      const followed = await this.leadOrFollow(wait, opts)
      if (followed) return this.followedWrite(followed, op, opts)
      await this.ensureLane(wait, opts)
      if (opts?.signal?.aborted) throw abortedError(opts.signal)
      if (!this.mayWrite()) continue
      // Counted with no await since the check above: from here a claim is
      // not answered, so the lane cannot be handed over under the upload.
      this.activeUploadCount++
      this.lastActivityAt = Date.now()
      const hold = this.hold
      try {
        const target = await this.buildStamperTarget(opts)
        const result = await op(target)
        await this.commit(hold)
        return result
      } finally {
        this.activeUploadCount--
        this.lastActivityAt = Date.now()
        await this.deps.flushStamperState?.()
      }
    }
    throw new PartitionContendedError(
      "The partition was handed to another device before the upload could start.",
      this.deps.accountId,
    )
  }

  /** `op` on slots the leading context assigns. */
  private async followedWrite<T>(
    upload: FollowedUpload,
    op: (target: UploadTarget) => Promise<T>,
    opts?: WithWriteOptions,
  ): Promise<T> {
    const { bee, stamper } = this.deps
    const assignSlot = (address: Uint8Array) =>
      upload.assignSlot(toBucket(address))
    try {
      const result = await op({
        mode: "stamper",
        bee,
        stamper: {
          stamp: async (address) =>
            stamper.stampAt(address, await assignSlot(address)),
        },
        workerPool: await this.workerPool(opts),
        assignSlot,
      })
      await orAbort(upload.commit(), opts?.signal)
      return result
    } finally {
      upload.close()
    }
  }

  /**
   * Find out who leads the batch in this browser. Undefined once this context
   * does; otherwise an upload the leader has opened, with a lane to write on.
   */
  private async leadOrFollow(
    wait: "block" | "skip",
    { signal, onWait }: Pick<WithWriteOptions, "signal" | "onWait"> = {},
  ): Promise<FollowedUpload | undefined> {
    if (this.disposed) {
      throw new Error("BatchWriteCoordinator has been torn down.")
    }
    await this.leaving?.done
    if (this.leadership.leading) return undefined
    const upload = this.follower.begin(wait, onWait)
    let led = () => {}
    const leads = new Promise<"leads">((resolve) => {
      led = () => resolve("leads")
      this.leadWaiters.add(led)
    })
    onWait?.(true)
    let followed = false
    try {
      this.leadership.lead()
      const opened = upload.open().then(() => "opened" as const)
      const outcome = await withTimeout(
        orAbort(Promise.race([leads, opened]), signal),
        wait === "block" ? LANE_ACQUIRE_TIMEOUT_MS : ONESHOT_WAIT_TIMEOUT_MS,
        "The tab that writes to this drive did not answer in time",
      ).catch((error: unknown) => {
        if (!(error instanceof TimeoutError)) throw error
        throw this.connected()
          ? new PartitionContendedError(error.message, this.deps.accountId)
          : new AccountBusUnavailableError(this.deps.accountId)
      })
      followed = outcome === "opened"
      return followed ? upload : undefined
    } finally {
      onWait?.(false)
      this.leadWaiters.delete(led)
      if (!followed) upload.close()
    }
  }

  // ---- leading ------------------------------------------------------------

  private send(message: SlotMessage): void {
    if (!this.closed) this.channel.postMessage(message)
  }

  private holdName(hold: number | ""): string {
    return `${this.id}#${hold}`
  }

  private receive(data: unknown): void {
    const { success, data: message } = SlotMessageSchema.safeParse(data)
    if (!success || this.closed) return
    if (this.leaving) {
      // Only who has stopped stamping matters now. The next leader hears what
      // the uploads ask for: they ask again.
      if (message.type === "close") this.grants.receive(message)
      if (this.leadership.leading) return
    }
    if (!this.leadership.leading) {
      this.follow(message)
      return
    }
    if (message.type === "who-holds") {
      this.answerWhoHolds(message.from, message.request)
      return
    }
    if (message.type === "report") {
      if (message.hold === this.continues) {
        this.reports?.set(message.upload, message)
      }
      return
    }
    // A one-off context is gone again in a moment, and its uploads with it:
    // the others wait for the next leader.
    if (message.type === "open" && this.deps.mode === "oneshot") {
      this.announce()
      return
    }
    this.grants.receive(message)
  }

  /** What a leader says, to a context that does not lead. */
  private follow(message: SlotMessage): void {
    switch (message.type) {
      case "leading":
        this.follower.receive(message)
        if (message.partition !== undefined && message.hold !== undefined) {
          this.askWhoHolds(message.partition, message.hold)
        }
        return
      case "holding": {
        const { asked } = this
        if (message.to !== this.id || message.request !== asked?.request) return
        this.asked = undefined
        if (message.partition !== asked.partition) return
        this.deps.lanes?.learnHold(
          this.laneKey(asked.partition),
          asked.question,
          message,
        )
        return
      }
      case "take-over":
        for (const report of this.follower.report(message.hold)) {
          this.send(report)
        }
        return
      default:
        this.follower.receive(message)
    }
  }

  /** Every context that may lead next must hear from the leader itself that
   *  it holds the lane, or it cannot go on with its uploads. */
  private askWhoHolds(partition: number, hold: string): void {
    // A one-off context is gone again in a moment: it takes nothing over.
    if (this.deps.mode !== "persistent") return
    const question = this.deps.lanes?.askWhoHolds(this.laneKey(partition), hold)
    if (!question) return
    const request = ++this.questions
    this.asked = { request, partition, question }
    this.send({ type: "who-holds", from: this.id, request })
  }

  private answerWhoHolds(to: string, request: number): void {
    const peer = this.deps.lanes?.selfId()
    const { held: partition } = this
    if (partition === undefined || peer === undefined || !this.mayWrite()) {
      return
    }
    const hold = this.holdName(this.hold)
    this.send({ type: "holding", to, request, hold, partition, peer })
  }

  /** The slots used by the uploads this leader may go on with. */
  private async collectReports(): Promise<SlotReport[]> {
    const { continues: hold } = this
    if (hold === undefined) return []
    const reports = new Map(
      this.follower.report(hold).map((report) => [report.upload, report]),
    )
    this.reports = reports
    this.send({ type: "take-over", hold })
    await sleep(REPORT_WAIT_MS)
    if (this.reports === reports) this.reports = undefined
    return [...reports.values()]
  }

  private onLead(): void {
    this.readOnly = false
    this.follower.ledHere(this.id)
    this.announce()
    for (const wake of [...this.leadWaiters]) wake()
    // Not for a write only: the next one should not have to wait.
    if (this.deps.mode === "persistent") this.warmUp()
  }

  /** Tell the browser's other contexts that this one leads, and is alive. */
  private announce(): void {
    if (!this.mayClaim || !this.connected()) return
    const { readOnly } = this
    const hold = this.held === undefined ? undefined : this.holdName(this.hold)
    this.send({
      type: "leading",
      leader: this.id,
      ...(hold === undefined ? {} : { partition: this.held, hold }),
      readOnly,
    })
    this.follower.leads({ hold, readOnly })
  }

  private connected(): boolean {
    return (this.deps.lanes?.confirmedAgoMs() ?? Infinity) < LEASE_STOP_MS
  }

  /**
   * Another context of this browser leads, or this one is done: stop writing
   * at once, give the lane up, then the lock.
   */
  private stepDown(): void {
    if (this.leaving) return
    let finish = () => {}
    const done = new Promise<void>((resolve) => (finish = resolve))
    this.leaving = { timer: undefined, done, finish }
    this.grants.abandon()
    const held = this.held !== undefined
    this.dropHeld()
    this.wakeConfirmWaiters()
    this.wakeClaim?.()
    if (held) this.emitLeaseChange()
    this.letGo()
  }

  /** Give up every lane, as soon as no slot granted on one can be stamped on. */
  private letGo(): void {
    const { leaving } = this
    if (!leaving) return
    clearTimeout(leaving.timer)
    const outstandingMs = this.grants.outstandingMs()
    if (outstandingMs > 0) {
      leaving.timer = setTimeout(() => this.letGo(), outstandingMs)
      return
    }
    for (const [partition, lane] of this.lanes) {
      lane.release()
      if (this.disposed) this.deps.lanes?.close(this.laneKey(partition))
    }
    this.grants.clear()
    this.leadership.resign()
    this.leaving = undefined
    if (this.disposed) {
      this.lanes.clear()
      this.closed = true
      this.channel.close()
    } else if (this.deps.mode === "persistent") {
      this.leadership.lead()
    }
    leaving.finish()
  }

  /** Whether this context may ask for a lane, and bind one it was given. */
  private get mayClaim(): boolean {
    return (
      !this.disposed && this.leaving === undefined && this.leadership.leading
    )
  }

  /** A lane for another context's upload. Resolves with the hold it is in. */
  private async holdFor(wait: "block" | "skip"): Promise<number> {
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
      await this.ensureLane(wait)
      if (this.mayWrite()) return this.hold
    }
    throw new PartitionContendedError(undefined, this.deps.accountId)
  }

  private async assignSlots(
    hold: number,
    buckets: number[],
  ): Promise<{ slots: number[]; counters: number[]; validForMs: number }> {
    await this.confirmed()
    if (this.hold !== hold || !this.mayWrite()) {
      throw new PartitionLeaseLostError()
    }
    const { stamper, lanes } = this.deps
    this.lastActivityAt = Date.now()
    const slots = buckets.map((bucket) => stamper.assignDataSlot(bucket))
    const counter = stamper.getLocalCounter()
    return {
      slots,
      counters: buckets.map((bucket) => counter?.[bucket] ?? 0),
      validForMs: LEASE_STOP_MS - (lanes?.confirmedAgoMs() ?? Infinity),
    }
  }

  private async commitAndFlush(hold: number): Promise<void> {
    try {
      await this.commit(hold)
    } finally {
      await this.deps.flushStamperState?.()
    }
  }

  private errorOf(reason: FailureReason, message: string): Error {
    switch (reason) {
      case "lane-lost":
        return new PartitionLeaseLostError()
      case "contended":
        return new PartitionContendedError(message, this.deps.accountId)
      case "not-connected":
        return new AccountBusUnavailableError(this.deps.accountId)
      case "other":
        return new Error(message)
    }
  }

  /**
   * Commit-ordered ack: an upload is reported durable only after the lane's
   * counter, which reserves its slots, is published under the hold the upload
   * began with (`hold`).
   *  1. That hold must still stand. A lane lost and taken again is another
   *     hold, with a counter that knows nothing of this upload's stamps.
   *  2. Publish the counter. The publish asks once more just before it writes
   *     the pointer entry, the one write the next holder acts on.
   *  3. Everyone in the room must know the entry by number, so that whoever
   *     takes the lane next waits for it however long Swarm takes to serve
   *     it (`BusLane.settle`). A context that stays in the room and does not
   *     answer fails the upload after `ROOM_CONFIRM_TIMEOUT_MS`.
   *  4. The hold must still stand when all that is done: the next holder
   *     may have read the lane before the entry landed.
   * A throw propagates → the upload is reported failed, never acked (chunks
   * are content-addressed → a retry is safe).
   */
  private async commit(hold: number): Promise<void> {
    if (this.hold !== hold) throw new PartitionLeaseLostError()
    // One publish at a time. Uploads that end while one runs share the next:
    // the counter it publishes covers them all.
    this.nextPublish ??= this.publishing
      .catch(() => {})
      .then(() => {
        this.nextPublish = undefined
        this.publishing = this.publishCounter(this.hold)
        return this.publishing
      })
    await this.nextPublish
    if (this.hold !== hold) throw new PartitionLeaseLostError()
  }

  private async publishCounter(hold: number): Promise<void> {
    const stillHeld = () => this.hold === hold && this.mayWrite()
    const confirmed = () => this.confirmed()
    await confirmed()
    const partition = this.held
    if (!stillHeld() || partition === undefined) {
      throw new PartitionLeaseLostError()
    }
    // A copy: other uploads go on taking slots while it is published.
    const localCounter = this.deps.stamper.getLocalCounter()?.slice()
    if (localCounter === undefined) {
      // Acking here would ack an upload whose slot reservation never reached
      // Swarm. Fail loudly instead.
      throw new Error(
        `[BatchWriteCoordinator] Held partition ${partition} but the stamper ` +
          "exposed no local counter — cannot publish the slot reservation " +
          "(ack-after-publish); failing the upload.",
      )
    }
    // Asked again just before the pointer entry is written. A confirmation
    // that is overdue at that moment is waited for, as a stamp waits: the
    // lane is not gone until the connection is.
    await this.state(partition).publish(localCounter, async () => {
      await confirmed()
      return stillHeld()
    })
    await confirmed()
    const published = this.state(partition).publishedPointer
    const lane = this.lanes.get(partition)
    if (!stillHeld() || published === undefined || !lane) {
      throw new PartitionLeaseLostError()
    }
    try {
      await withTimeout(
        lane.settle(published.seq, published.referenceHex),
        ROOM_CONFIRM_TIMEOUT_MS,
        "The account's other devices did not confirm the upload",
      )
    } catch (error) {
      if (!stillHeld()) throw new PartitionLeaseLostError()
      throw error
    }
    if (!stillHeld()) throw new PartitionLeaseLostError()
  }

  /** Persistent mode: lead when no other context of this browser does, with a
   *  lane taken in the background so the first upload does not pay for it. */
  startLease(): void {
    if (this.disposed || this.deps.mode !== "persistent") return
    if (this.leadership.leading) this.warmUp()
    else this.leadership.lead()
  }

  private warmUp(): void {
    void this.ensureLane("block").catch((err) => {
      if (this.disposed || !this.leadership.leading) return
      // No lane: what waited for this context to go on with it fails.
      this.follower.leads({ readOnly: true })
      console.warn(
        "[BatchWriteCoordinator] Background lane warm-up failed:",
        err,
      )
    })
  }

  /**
   * Give up the lane, stop leading and stop. Used on sign-out / disconnect.
   * Never throws. Nothing is written: the counter was published with the last
   * upload, and a context that asks for the lane from now on is answered
   * "free", once no slot granted on it can be stamped on.
   */
  teardown(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopConfirmed?.()
    this.stopConfirmed = undefined
    this.follower.stop()
    this.readOnly = false
    this.stepDown()
    this.emitLeaseChange()
  }

  // ---- lanes --------------------------------------------------------------

  private laneKey(partition: number) {
    return {
      accountId: this.deps.accountId,
      batchId: this.deps.batchId,
      partition,
    }
  }

  private lane(partition: number, lanes: BusLanes): BusLane {
    let lane = this.lanes.get(partition)
    if (!lane) {
      lane = lanes.open(this.laneKey(partition), {
        deviceId: this.deps.deviceId,
        isBusy: (gentle) =>
          this.leaving !== undefined ||
          this.resuming === partition ||
          this.grants.outstandingMs() > 0 ||
          (this.held === partition &&
            (gentle ||
              this.activeUploadCount > 0 ||
              this.grants.active > 0 ||
              Date.now() - this.lastActivityAt < PEER_YIELD_MIN_IDLE_MS)),
        published: () => this.states.get(partition)?.publishedPointer,
        onAcquired: (continued) => {
          this.continues = continued
          // One lane at a time: the claims of the others end in this step.
          for (const [other, claimed] of this.lanes) {
            if (other !== partition) claimed.release()
          }
          this.wakeClaim?.()
        },
        onSuperseded: () => this.stepDown(),
        onLost: () => {
          if (this.held === partition) {
            // `ui/tests/devices-rig.ts` reads this line as "a lane was lost
            // other than by a disconnect"; reword it there too.
            console.info(
              `[BatchWriteCoordinator] Partition ${partition} is no longer held; will ask again on the next write.`,
            )
            this.dropHeld()
            this.grants.failAll(new PartitionLeaseLostError())
            this.emitLeaseChange()
            this.wakeConfirmWaiters()
          }
          this.wakeClaim?.()
        },
      })
      this.lanes.set(partition, lane)
    }
    return lane
  }

  private state(partition: number): LaneState {
    let state = this.states.get(partition)
    if (!state) {
      state = new LaneState({
        bee: this.deps.bee,
        batchId: new BatchId(this.deps.batchId),
        partition,
        backupSigner: this.deps.backupSigner,
        swarmEncryptionKey: this.deps.swarmEncryptionKey,
        stamper: this.deps.stamper,
      })
      this.states.set(partition, state)
    }
    return state
  }

  /** May this context stamp right now? */
  private mayWrite(): boolean {
    return (
      !this.disposed &&
      this.held !== undefined &&
      this.lanes.get(this.held)?.holds() === true
    )
  }

  /**
   * Stop stamping on the held lane. An upload in flight fails at its next
   * stamp: a stamper that is bound to no lane refuses.
   */
  private dropHeld(): void {
    if (this.held === undefined) return
    this.held = undefined
    this.hold++
    this.deps.stamper.unbindPartition()
  }

  /**
   * Tell the stamper until when it may stamp: `LEASE_STOP_MS` after the last
   * confirmation of this context's connection. Past it the lane is no longer
   * held, whether or not anything has noticed yet.
   */
  private syncStampDeadline(): void {
    const lanes = this.deps.lanes
    if (this.held === undefined || !lanes) return
    // Monotonic, as the stamper's own clock is: a wall clock set back would
    // otherwise let it stamp past the hold.
    this.deps.stamper.setLeaseValidUntil(
      performance.now() - lanes.confirmedAgoMs() + LEASE_STOP_MS,
    )
  }

  /** Make sure a lane is held, taking one if not. */
  private async ensureLane(
    wait: "block" | "skip",
    { signal, onWait }: Pick<WithWriteOptions, "signal" | "onWait"> = {},
  ): Promise<void> {
    if (this.disposed) {
      throw new Error("BatchWriteCoordinator has been torn down.")
    }
    if (this.mayWrite()) return
    this.acquiring ??= this.startAcquiring()
    this.acquiring.deadline = Math.max(
      this.acquiring.deadline,
      Date.now() +
        (wait === "block" ? SLOT_WAIT_TIMEOUT_MS : ONESHOT_WAIT_TIMEOUT_MS),
    )
    const { done, listeners, waiting } = this.acquiring
    let heardWaiting = false
    const listener = (now: boolean) => {
      if (now === heardWaiting) return
      heardWaiting = now
      onWait?.(now)
    }
    // Joining an acquisition that is already waiting.
    listener(waiting)
    listeners.add(listener)
    try {
      await orAbort(done, signal)
    } finally {
      listeners.delete(listener)
      listener(false)
    }
  }

  private startAcquiring(): Acquisition {
    const acquisition: Acquisition = {
      done: Promise.resolve(),
      deadline: 0,
      waiting: false,
      listeners: new Set(),
    }
    const onWait = (waiting: boolean) => {
      acquisition.waiting = waiting
      for (const listener of [...acquisition.listeners]) listener(waiting)
    }
    const take = async () => {
      onWait(true)
      try {
        await this.confirmedAgain()
      } finally {
        onWait(false)
      }
      if (!this.mayWrite()) await this.acquire(acquisition, onWait)
    }
    acquisition.done = withTimeout(
      take(),
      LANE_ACQUIRE_TIMEOUT_MS,
      `Taking a partition timed out after ${LANE_ACQUIRE_TIMEOUT_MS}ms`,
    ).finally(() => {
      this.acquiring = undefined
      this.emitLeaseChange()
    })
    return acquisition
  }

  /**
   * The held lane's confirmation is overdue (a busy tab answers the server
   * late): wait for the next one. It keeps the lane, or the connection turns
   * out to be a new one and the lane is gone. Ends early on teardown, on a
   * lost lane and on `signal`, so a caller must check what it may do after.
   */
  private async confirmedAgain(signal?: AbortSignal): Promise<void> {
    const lanes = this.deps.lanes
    while (
      lanes &&
      !this.disposed &&
      !signal?.aborted &&
      this.held !== undefined &&
      this.lanes.get(this.held)?.suspended
    ) {
      await new Promise<void>((resolve) => {
        const done = () => {
          stop()
          this.confirmWaiters.delete(done)
          signal?.removeEventListener("abort", done)
          resolve()
        }
        const stop = lanes.onConfirmed(done)
        this.confirmWaiters.add(done)
        signal?.addEventListener("abort", done)
      })
    }
  }

  /** `confirmedAgain`, bounded: a confirmation that never comes fails. */
  private async confirmed(signal?: AbortSignal): Promise<void> {
    // Ends the wait itself on the timeout, so no loop goes on behind it.
    const ended = new AbortController()
    try {
      await withTimeout(
        this.confirmedAgain(
          signal ? AbortSignal.any([signal, ended.signal]) : ended.signal,
        ),
        ROOM_CONFIRM_TIMEOUT_MS,
        "The connection to the account's other devices was not confirmed",
      )
    } finally {
      ended.abort()
    }
  }

  private wakeConfirmWaiters(): void {
    for (const wake of [...this.confirmWaiters]) wake()
  }

  /** Take a lane, read its published counter and bind it on the stamper. */
  private async acquire(
    acquisition: Acquisition,
    onWait: (waiting: boolean) => void,
  ): Promise<void> {
    const { stamper, partitionCount, lanes } = this.deps
    if (!lanes) {
      this.readOnly = true
      throw new AccountBusUnavailableError(this.deps.accountId)
    }
    const run = ++this.acquireRun
    const home = deviceHomePartition(this.deps.deviceId, partitionCount)
    const order = Array.from(
      { length: partitionCount },
      (_, i) => (home + i) % partitionCount,
    )

    for (;;) {
      onWait(true)
      let partition: number | undefined
      try {
        partition = await this.claimAny(order, lanes, acquisition)
      } finally {
        onWait(false)
      }
      if (partition === undefined) {
        // Another context leads now: the write goes to it.
        if (!this.mayClaim && !this.disposed) return
        if (!this.disposed) this.readOnly = true
        // Nobody answered because nobody was asked: a claim cannot start
        // while the connection is unconfirmed.
        if (lanes.confirmedAgoMs() >= LEASE_STOP_MS) {
          throw new AccountBusUnavailableError(this.deps.accountId)
        }
        throw new PartitionContendedError(
          "No partition available — all slots are held by other devices.",
          this.deps.accountId,
        )
      }
      const lane = this.lane(partition, lanes)
      let localCounter: Uint32Array | undefined
      let reports: SlotReport[] = []
      this.resuming = partition
      try {
        const reporting = this.collectReports()
        // A read that did not settle usually does a few seconds later: a
        // node that was slow to say an address is empty says so at once the
        // next time.
        const readBy = performance.now() + LANE_RESUME_TIMEOUT_MS
        for (let attempt = 1; ; attempt++) {
          const floor = lane.floor
          localCounter = await withTimeout(
            this.state(partition).resume(
              floor.seq,
              floor.referenceHex,
              floor.exact,
            ),
            readBy - performance.now(),
            `Partition ${partition}'s published state could not be read in time`,
          )
          if (
            localCounter !== undefined ||
            attempt === LANE_RESUME_ATTEMPTS ||
            performance.now() + LANE_RESUME_RETRY_MS >= readBy ||
            this.disposed ||
            !lane.holds()
          ) {
            break
          }
          await sleep(LANE_RESUME_RETRY_MS)
          if (this.disposed || !lane.holds()) break
        }
        reports = await reporting
      } catch (error) {
        lane.release()
        throw error
      } finally {
        this.resuming = undefined
      }
      // The lane can go while its counter is read: the connection lapsed, or
      // a context that joined named a newer entry (#1172). Ask again.
      if (!this.disposed && localCounter === undefined && !lane.holds()) {
        lane.release()
        continue
      }
      if (localCounter === undefined) {
        // The lane has a published counter that could not be read. Stamping
        // from a guess would re-issue used slots: give the lane back.
        lane.release()
        this.readOnly = true
        throw new Error(
          `Partition ${partition}'s published state could not be read; not writing.`,
        )
      }
      // The lane can go while its counter is read (the connection lapsed).
      if (!this.mayClaim || !lane.holds()) {
        if (!this.leaving) lane.release()
        continue
      }
      // Timed out meanwhile, and a later acquisition is at work on these
      // lanes: the lane is its to bind.
      if (run !== this.acquireRun) return
      // Above every slot that an upload of the hold before has used.
      for (const { buckets, counters } of reports) {
        buckets.forEach((bucket, i) => {
          localCounter[bucket] = Math.max(localCounter[bucket], counters[i])
        })
      }
      stamper.bindPartition({ partition, partitionCount, localCounter })
      this.held = partition
      this.hold++
      this.readOnly = false
      for (const { upload } of reports) this.grants.takeOver(upload, this.hold)
      this.syncStampDeadline()
      this.lastActivityAt = Date.now()
      this.deps.onLeaseAcquired?.(partition)
      return
    }
  }

  /**
   * Ask for the lanes in `order` until one is held; the claims of the others
   * are then dropped. For a while only for the lane whose last hold this
   * context can continue, if there is one. Gently for all at first; once
   * every lane is known to be held, insisting on one more every
   * `NEXT_LANE_AFTER_MS`. Undefined when none was held by the acquisition's
   * deadline.
   */
  private async claimAny(
    order: number[],
    lanes: BusLanes,
    acquisition: Acquisition,
  ): Promise<number | undefined> {
    const standDown = (except?: number) => {
      for (const partition of order) {
        if (partition !== except) this.lanes.get(partition)?.release()
      }
    }
    /** Since when every lane is known to be held by someone. */
    let allHeldSince: number | undefined
    const preferUntil = Date.now() + ONESHOT_WAIT_TIMEOUT_MS
    for (;;) {
      if (!this.mayClaim) return undefined
      const preferred =
        Date.now() < preferUntil
          ? order.find(
              (partition) =>
                lanes.canContinue(this.laneKey(partition)) &&
                !this.lanes.get(partition)?.knownHeld,
            )
          : undefined
      const held = () =>
        order.find((partition) => this.lanes.get(partition)?.holds())
      // A claim cannot start while the connection is unconfirmed; the next
      // round asks again.
      for (const partition of order) {
        if (held() !== undefined) break
        if (preferred !== undefined && partition !== preferred) continue
        const lane = this.lane(partition, lanes)
        if (!lane.holds() && !lane.claiming) lane.claim({ gentle: true })
      }
      // Nobody is asked to move while a lane may still come by itself: one
      // nobody holds, one whose last holder has just gone, or one a context
      // that has just joined has not answered for yet.
      const allHeld = order.every(
        (partition) => this.lanes.get(partition)?.knownHeld,
      )
      if (!allHeld) allHeldSince = undefined
      else {
        allHeldSince ??= Date.now()
        const insisted =
          1 + Math.floor((Date.now() - allHeldSince) / NEXT_LANE_AFTER_MS)
        for (const partition of order.slice(0, insisted)) {
          this.lanes.get(partition)?.insist()
        }
      }
      const partition = held()
      if (partition !== undefined) {
        standDown(partition)
        return partition
      }
      if (Date.now() >= acquisition.deadline) {
        standDown()
        return undefined
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, CLAIM_POLL_MS)
        this.wakeClaim = () => {
          clearTimeout(timer)
          resolve()
        }
      })
      this.wakeClaim = undefined
    }
  }

  // ---- helpers ------------------------------------------------------------

  private async buildStamperTarget(
    opts?: WithWriteOptions,
  ): Promise<UploadTarget> {
    const workerPool = await this.workerPool(opts)
    return {
      mode: "stamper",
      bee: this.deps.bee,
      stamper: this.deps.stamper,
      workerPool,
      // A stamp that is due while the confirmation is overdue waits for it:
      // the stamper would refuse, and the upload fail, with the lane kept.
      // The wait is bounded and ends on teardown and abort.
      ready: async () => {
        if (this.held === undefined || !this.lanes.get(this.held)?.suspended) {
          return
        }
        const { signal } = opts ?? {}
        await this.confirmed(signal)
        if (signal?.aborted) throw abortedError(signal)
        if (!this.mayWrite()) throw new PartitionLeaseLostError()
      },
    }
  }

  private async workerPool(
    opts?: WithWriteOptions,
  ): Promise<StampWorkerPool | undefined> {
    return opts?.useWorkers
      ? this.deps.getWorkerPool?.(opts.workerCount)
      : undefined
  }

  private emitLeaseChange(): void {
    this.announce()
    this.deps.onLeaseChange?.({
      currentPartition: this.currentPartition,
      isReadOnly: this.isReadOnly,
    })
  }
}
