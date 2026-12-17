// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The side of a context that does not lead its batch (#1178): it asks the
 * leader for slots, then signs and uploads by itself.
 */

import { PartitionLeaseLostError } from "../utils/batch-utilization"
import { LEASE_WAIT_MS } from "./bus-lease"
import type { FailureReason, SlotMessage } from "./slot-messages"

/** How often a context with an upload looks after it. A hidden tab's timers
 *  run once a minute, so its connection's confirmations do it as well. */
const CHECK_EVERY_MS = 1000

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
  /** An upload waits to begin, and no leader has shown for `LEASE_WAIT_MS`
   *  that it is alive and connected. */
  onLeaderSilent(): void
}

/** One upload on the leader's slots. */
export class FollowedUpload {
  readonly id = crypto.randomUUID()
  /** The leader that opened it. Another one knows nothing of its slots. */
  leader: string | undefined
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
  ) {}

  get opened(): boolean {
    return this.leader !== undefined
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
    this.send({ type: "commit", upload: this.id })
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

  fail(error: Error): void {
    this.failure ??= error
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
      if (this.opened) return
      this.leader = message.leader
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
    answered.slots.forEach((slot, i) => slot.resolve(message.slots[i]))
  }

  private askForSlots(): void {
    if (this.unasked.length === 0) return
    const slots = this.unasked
    this.unasked = []
    const request = ++this.requests
    this.asked.set(request, { slots, askedAt: performance.now() })
    this.send({
      type: "ask",
      upload: this.id,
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
  begin(wait: "block" | "skip"): FollowedUpload {
    const upload = new FollowedUpload(wait, this.opts.send, (closed) => {
      this.uploads.delete(closed.id)
      if (this.uploads.size === 0) this.stop()
    })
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
    if (now - this.lastCheckAt >= LEASE_WAIT_MS) this.lastSignAt = now
    this.lastCheckAt = now
    const silent = now - this.lastSignAt >= LEASE_WAIT_MS
    if (silent) {
      for (const upload of [...this.uploads.values()]) {
        if (upload.opened) upload.fail(new PartitionLeaseLostError())
      }
      if ([...this.uploads.values()].some((upload) => !upload.opened)) {
        this.opts.onLeaderSilent()
      }
    }
    for (const upload of this.uploads.values()) upload.ask()
  }

  /** This context leads now: the leader before it is gone. */
  ledHere(): void {
    for (const upload of [...this.uploads.values()]) {
      if (upload.opened) upload.fail(new PartitionLeaseLostError())
    }
    this.leader = undefined
    this.setLane(undefined, false)
  }

  receive(message: SlotMessage): void {
    switch (message.type) {
      case "leading": {
        this.lastSignAt = performance.now()
        if (this.leader !== message.leader) {
          this.leader = message.leader
          for (const upload of [...this.uploads.values()]) {
            if (!upload.opened) upload.ask()
            else if (upload.leader !== message.leader) {
              upload.fail(new PartitionLeaseLostError())
            }
          }
        }
        this.setLane(message.partition, message.readOnly)
        return
      }
      case "opened":
      case "granted":
      case "committed":
        this.uploads.get(message.upload)?.receive(message)
        return
      case "failed":
        this.uploads
          .get(message.upload)
          ?.fail(this.opts.errorOf(message.reason, message.message))
        return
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
