// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The side of a context that does not lead its batch (#1178): it asks the
 * leader for slots, then signs and uploads by itself.
 *
 * When the leader goes, an upload stops asking for slots and waits. The next
 * leader asks for the slots it used, if it may go on with it, and assigns
 * others from above them; otherwise the upload fails.
 */

import { PartitionLeaseLostError } from "../utils/batch-utilization"
import { LEASE_WAIT_MS } from "./bus-lease"
import type { FailureReason, SlotMessage, SlotReport } from "./slot-messages"

/** How often a context with an upload looks after it. A hidden tab's timers
 *  run once a minute, so its connection's confirmations do it as well. */
const CHECK_EVERY_MS = 1000

/** How long an upload waits for a leader that goes on with it. */
export const CONTINUE_WITHIN_MS = 60000

interface PendingSlot {
  bucket: number
  resolve(slot: number): void
  reject(error: Error): void
}

export interface BatchFollowerOptions {
  send(message: SlotMessage): void
  /** Rebuilds the error a leader named. */
  errorOf(reason: FailureReason, message: string): Error
  /** The leader's lane, or whether it has one, changed. */
  onLeaderChange(): void
  /** There is an upload, and no leader has shown for `LEASE_WAIT_MS` that it
   *  is alive and connected. Returns whether this context leads from now. */
  onLeaderSilent(): boolean
}

/** One upload on the leader's slots. */
export class FollowedUpload {
  readonly id = crypto.randomUUID()
  /** The hold its slots come from; undefined until a leader opens it. */
  hold: string | undefined
  /** When a leader last said it is in that hold. */
  lastHeldAt = performance.now()
  /** Told the next leader its slots: it uses no other of that hold. */
  private reported = false
  private waiting = false
  private committing = false
  /** Per bucket, the lane's counter after the last slot it was given. */
  private used = new Map<number, number>()
  private failure: Error | undefined
  private closed = false
  /** Slots to ask for, collected until the current task ends. */
  private unasked: PendingSlot[] = []
  private asked = new Map<number, { slots: PendingSlot[]; askedAt: number }>()
  private requests = 0
  private settle: { resolve(): void; reject(error: Error): void } | undefined

  constructor(
    private readonly wait: "block" | "skip",
    private readonly send: (message: SlotMessage) => void,
    private readonly onClose: (upload: FollowedUpload) => void,
    private readonly onWait?: (waiting: boolean) => void,
  ) {}

  get opened(): boolean {
    return this.hold !== undefined
  }

  /** Resolves once the leader holds a lane for this upload. */
  open(): Promise<void> {
    const opened = this.untilAnswered()
    this.ask()
    return opened
  }

  /** The slot of the next chunk in `bucket`. */
  assignSlot(bucket: number): Promise<number> {
    if (this.failure) return Promise.reject(this.failure)
    return new Promise((resolve, reject) => {
      if (this.unasked.length === 0) queueMicrotask(() => this.askForSlots())
      this.unasked.push({ bucket, resolve, reject })
    })
  }

  /** Resolves once the leader has published a counter that covers every slot
   *  it granted this upload. */
  commit(): Promise<void> {
    if (this.failure) return Promise.reject(this.failure)
    const committed = this.untilAnswered()
    this.committing = true
    this.askToCommit()
    return committed
  }

  /** Nothing is stamped on this upload's slots from here. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.fail(new PartitionLeaseLostError())
    this.send({ type: "close", upload: this.id })
    this.onClose(this)
  }

  /** Tell the leader the upload goes on, or ask again for one to begin. */
  ask(): void {
    this.send(
      this.opened
        ? { type: "alive", upload: this.id }
        : { type: "open", upload: this.id, wait: this.wait },
    )
  }

  /** A leader is in its hold. */
  held(): void {
    this.lastHeldAt = performance.now()
    if (!this.reported) this.resume()
  }

  /** Nobody assigns it slots for now. */
  pause(): void {
    if (this.waiting || this.failure) return
    this.waiting = true
    this.onWait?.(true)
  }

  /** What it used of `hold`, if that is its hold. It takes no slot of that
   *  hold after this, not even one that is on its way. */
  report(hold: string): SlotReport | undefined {
    if (this.hold !== hold || this.failure) return undefined
    this.pause()
    this.reported = true
    this.unasked.unshift(
      ...[...this.asked.values()].flatMap(({ slots }) => slots),
    )
    this.asked.clear()
    return {
      type: "report",
      upload: this.id,
      hold,
      buckets: [...this.used.keys()],
      counters: [...this.used.values()],
    }
  }

  fail(error: Error): void {
    this.failure ??= error
    this.resume()
    const waiting = [
      ...this.unasked,
      ...[...this.asked.values()].flatMap(({ slots }) => slots),
    ]
    this.unasked = []
    this.asked.clear()
    for (const slot of waiting) slot.reject(this.failure)
    this.settle?.reject(this.failure)
    this.settle = undefined
  }

  receive(
    message: Extract<SlotMessage, { type: "opened" | "granted" | "committed" }>,
  ): void {
    if (message.type === "opened") {
      if (this.opened && !this.reported) return
      this.hold = message.hold
      this.lastHeldAt = performance.now()
      const goesOn = this.reported
      this.reported = false
      this.resume()
      if (goesOn) {
        this.askForSlots()
        this.askToCommit()
        return
      }
    }
    if (message.type !== "granted") {
      this.settle?.resolve()
      this.settle = undefined
      return
    }
    const answered = this.asked.get(message.request)
    if (!answered) return
    this.asked.delete(message.request)
    // The leader may itself write only until then. Past it the slots may be
    // another device's: they are left unused, and others asked for.
    if (performance.now() >= answered.askedAt + message.validForMs) {
      this.unasked.push(...answered.slots)
      this.askForSlots()
      return
    }
    answered.slots.forEach(({ bucket, resolve }, i) => {
      const counter = message.counters[i]
      this.used.set(bucket, Math.max(this.used.get(bucket) ?? 0, counter))
      resolve(message.slots[i])
    })
  }

  private resume(): void {
    if (!this.waiting) return
    this.waiting = false
    this.onWait?.(false)
  }

  private askToCommit(): void {
    if (!this.committing || this.reported || this.hold === undefined) return
    this.send({ type: "commit", upload: this.id, hold: this.hold })
  }

  private askForSlots(): void {
    if (this.unasked.length === 0 || this.reported) return
    if (this.hold === undefined) return
    const slots = this.unasked
    this.unasked = []
    const request = ++this.requests
    this.asked.set(request, { slots, askedAt: performance.now() })
    this.send({
      type: "ask",
      upload: this.id,
      hold: this.hold,
      request,
      buckets: slots.map(({ bucket }) => bucket),
    })
  }

  private untilAnswered(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.settle = { resolve, reject }
    })
  }
}

export class BatchFollower {
  private uploads = new Map<string, FollowedUpload>()
  private timer: ReturnType<typeof setInterval> | undefined
  private leader: string | undefined
  private lastSignAt = -Infinity
  private lastCheckAt = -Infinity
  /** The lane the leader says it holds. */
  partition: number | undefined
  /** Whether the leader says it could not get one. */
  readOnly = false

  constructor(private readonly opts: BatchFollowerOptions) {}

  /** A new upload. `open()` it, and `close()` it whatever becomes of it. */
  begin(
    wait: "block" | "skip",
    /** Hears it wait for a leader that goes on with it. */
    onWait?: (waiting: boolean) => void,
  ): FollowedUpload {
    const upload = new FollowedUpload(
      wait,
      this.opts.send,
      (closed) => {
        this.uploads.delete(closed.id)
        if (this.uploads.size === 0) this.stop()
      },
      onWait,
    )
    if (this.uploads.size === 0) {
      this.lastSignAt = performance.now()
      this.lastCheckAt = performance.now()
      this.timer = setInterval(() => this.check(), CHECK_EVERY_MS)
    }
    this.uploads.set(upload.id, upload)
    return upload
  }

  /** Look after the uploads: say they go on, and notice a silent leader. */
  check(): void {
    if (this.uploads.size === 0) return
    const now = performance.now()
    // This context was asleep itself: what the leader said meanwhile is
    // still on its way in.
    if (now - this.lastCheckAt >= LEASE_WAIT_MS) {
      this.lastSignAt = now
      for (const upload of this.uploads.values()) upload.lastHeldAt = now
    }
    this.lastCheckAt = now
    if (now - this.lastSignAt >= LEASE_WAIT_MS) {
      const leads = this.opts.onLeaderSilent()
      for (const upload of this.openUploads()) {
        if (leads) upload.pause()
        else upload.fail(new PartitionLeaseLostError())
      }
    }
    for (const upload of this.openUploads()) {
      if (now - upload.lastHeldAt < CONTINUE_WITHIN_MS) continue
      upload.fail(new PartitionLeaseLostError())
    }
    for (const upload of this.uploads.values()) upload.ask()
  }

  /** This context, `self` to the others, leads now: the leader before it is
   *  gone. */
  ledHere(self: string): void {
    for (const upload of this.openUploads()) upload.pause()
    this.leader = self
    this.setLane(undefined, false)
  }

  /** The leader, here or elsewhere, is alive, and in `hold` if it has a lane.
   *  It has taken over what it could by the time it says so. */
  leads({ hold, readOnly }: { hold?: string; readOnly: boolean }): void {
    this.lastSignAt = performance.now()
    for (const upload of this.openUploads()) {
      if (upload.hold === hold) upload.held()
      else if (hold !== undefined || readOnly) {
        upload.fail(new PartitionLeaseLostError())
      }
    }
  }

  /** The slots each upload of `hold` used. */
  report(hold: string): SlotReport[] {
    return this.openUploads().flatMap((upload) => upload.report(hold) ?? [])
  }

  private openUploads(): FollowedUpload[] {
    return [...this.uploads.values()].filter((upload) => upload.opened)
  }

  receive(message: SlotMessage): void {
    switch (message.type) {
      case "leading": {
        if (this.leader !== message.leader) {
          this.leader = message.leader
          for (const upload of this.uploads.values()) {
            if (upload.opened) upload.pause()
            else upload.ask()
          }
        }
        this.leads(message)
        this.setLane(message.partition, message.readOnly)
        return
      }
      case "opened":
      case "granted":
      case "committed":
        this.uploads.get(message.upload)?.receive(message)
        return
      case "failed": {
        const upload = this.uploads.get(message.upload)
        // A leader that was frozen can answer for an upload after another
        // opened it, before it hears that it no longer leads. Until one has,
        // any leader's word counts: one that is not connected says "failed"
        // once, and never that it leads.
        if (
          upload?.opened &&
          this.leader !== undefined &&
          message.leader !== this.leader
        ) {
          return
        }
        upload?.fail(this.opts.errorOf(message.reason, message.message))
        return
      }
    }
  }

  /** Fail and close every upload. */
  stop(): void {
    clearInterval(this.timer)
    this.timer = undefined
    for (const upload of [...this.uploads.values()]) upload.close()
  }

  private setLane(partition: number | undefined, readOnly: boolean): void {
    if (this.partition === partition && this.readOnly === readOnly) return
    this.partition = partition
    this.readOnly = readOnly
    this.opts.onLeaderChange()
  }
}
