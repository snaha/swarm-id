// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The leader's side of the uploads that other contexts of its browser run on
 * its slots (#1178): who has one open, and until when a slot granted to it
 * can still be stamped on.
 */

import { LEASE_STOP_MS } from "./bus-lease"
import type { FailureReason, SlotMessage } from "./slot-messages"

/**
 * How long an upload counts while its context says nothing. Longer than a
 * grant lasts, so nothing is stamped on its slots once it no longer counts.
 */
export const UPLOAD_SILENT_MS = LEASE_STOP_MS + 4000

export interface SlotGrantsOptions {
  send(message: SlotMessage): void
  /** This leader's name to the others. */
  leader: string
  /** What this leader calls `hold` to the others. */
  nameOf(hold: number): string
  /** Whether a hold so called is or was this leader's. */
  isOwn(name: string): boolean
  /** Have a lane to write on. Resolves with the hold the upload begins in. */
  begin(wait: "block" | "skip"): Promise<number>
  /** The next slot in each of `buckets`, and how long this context may still
   *  write; rejects when `hold` is over. */
  assign(
    hold: number,
    buckets: number[],
  ): Promise<{ slots: number[]; counters: number[]; validForMs: number }>
  commit(hold: number): Promise<void>
  reasonOf(error: unknown): { reason: FailureReason; message: string }
  /** An upload ended. */
  onEnd(): void
}

interface OpenUpload {
  hold: number | undefined
  failed: boolean
  lastHeardAt: number
  /** `performance.now()` until when a granted slot may be stamped on. */
  grantedUntil: number
}

export class SlotGrants {
  private uploads = new Map<string, OpenUpload>()

  constructor(private readonly opts: SlotGrantsOptions) {}

  /** Uploads that hold the lane for themselves. */
  get active(): number {
    return [...this.uploads.values()].filter(
      ({ failed, hold }) => !failed && hold !== undefined,
    ).length
  }

  /** For how long some context may still stamp on a slot granted here. */
  outstandingMs(): number {
    const now = performance.now()
    return Math.max(
      0,
      ...[...this.uploads.values()].map((upload) => upload.grantedUntil - now),
    )
  }

  receive(message: SlotMessage): void {
    switch (message.type) {
      case "open":
        void this.open(message.upload, message.wait)
        return
      case "ask":
        void this.serve(message, async (hold, upload) => {
          const { slots, counters, validForMs } = await this.opts.assign(
            hold,
            message.buckets,
          )
          upload.grantedUntil = performance.now() + validForMs
          this.opts.send({
            type: "granted",
            upload: message.upload,
            request: message.request,
            slots,
            counters,
            validForMs,
          })
        })
        return
      case "commit":
        void this.serve(message, async (hold) => {
          await this.opts.commit(hold)
          this.opts.send({ type: "committed", upload: message.upload })
        })
        return
      case "alive": {
        const upload = this.uploads.get(message.upload)
        if (upload) upload.lastHeardAt = performance.now()
        return
      }
      case "close":
        if (this.uploads.delete(message.upload)) this.opts.onEnd()
        return
    }
  }

  /** Stop counting the uploads whose context has gone silent. */
  dropSilent(): void {
    const now = performance.now()
    for (const [id, upload] of [...this.uploads]) {
      if (now - upload.lastHeardAt < UPLOAD_SILENT_MS) continue
      this.uploads.delete(id)
      this.opts.onEnd()
    }
  }

  /** Grant nothing more, and tell everyone. An upload is remembered until its
   *  context has said that it stopped. */
  failAll(error: unknown): void {
    for (const [id, upload] of this.uploads) this.fail(id, upload, error)
  }

  /** Grant nothing more, and leave the uploads to the next leader. What was
   *  granted still counts until it can no longer be stamped on. */
  abandon(): void {
    for (const upload of this.uploads.values()) upload.failed = true
  }

  /** Forget every upload. */
  clear(): void {
    this.uploads.clear()
  }

  /** Go on with an upload of the leader before, in `hold`. */
  takeOver(id: string, hold: number): void {
    this.uploads.set(id, {
      hold,
      failed: false,
      lastHeardAt: performance.now(),
      grantedUntil: 0,
    })
    this.sendOpened(id, hold)
  }

  private async open(id: string, wait: "block" | "skip"): Promise<void> {
    const known = this.uploads.get(id)
    if (known) {
      known.lastHeardAt = performance.now()
      if (known.hold !== undefined) {
        this.sendOpened(id, known.hold)
      }
      return
    }
    const upload: OpenUpload = {
      hold: undefined,
      failed: false,
      lastHeardAt: performance.now(),
      grantedUntil: 0,
    }
    this.uploads.set(id, upload)
    try {
      const hold = await this.opts.begin(wait)
      if (this.uploads.get(id) !== upload || upload.failed) return
      upload.hold = hold
      this.sendOpened(id, hold)
    } catch (error) {
      this.fail(id, upload, error)
    }
  }

  private sendOpened(upload: string, hold: number): void {
    const name = this.opts.nameOf(hold)
    this.opts.send({ type: "opened", upload, hold: name })
  }

  private async serve(
    { upload: id, hold }: { upload: string; hold: string },
    work: (hold: number, upload: OpenUpload) => Promise<void>,
  ): Promise<void> {
    const upload = this.uploads.get(id)
    if (!upload || upload.failed || upload.hold === undefined) {
      // Of a leader before this one: it is told when this one has a lane.
      if (!this.opts.isOwn(hold)) return
      // Dropped for its silence.
      this.opts.send({
        type: "failed",
        upload: id,
        leader: this.opts.leader,
        reason: "lane-lost",
        message: "",
      })
      return
    }
    upload.lastHeardAt = performance.now()
    try {
      await work(upload.hold, upload)
    } catch (error) {
      this.fail(id, upload, error)
    }
  }

  private fail(id: string, upload: OpenUpload, error: unknown): void {
    if (upload.failed) return
    upload.failed = true
    this.opts.send({
      type: "failed",
      upload: id,
      leader: this.opts.leader,
      ...this.opts.reasonOf(error),
    })
  }
}
