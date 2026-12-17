// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/** The Web Locks this needs; a test passes its own. */
export type BrowserLocks = Pick<LockManager, "request">

/**
 * Which context of this browser leads a batch: the one holding the Web Lock
 * `swarm-write-<batchId>`, for as long as it leads (#1178). The leader alone
 * claims a lane of the batch and assigns its slots.
 *
 * The lock only picks who claims. Nothing is written on its word: a context
 * that was frozen can learn late, or never, that another one stole the lock,
 * and what stops it from writing is the bus lease (`bus-lease.ts`).
 *
 * Without Web Locks (Node) every context leads.
 */
export class BatchLeadership {
  private current:
    | { leading: boolean; leaveQueue: AbortController; letGo: () => void }
    | undefined

  constructor(
    private readonly opts: {
      batchId: string
      locks: BrowserLocks | undefined
      onLead: () => void
      /** Another context stole the lock. Not called for `resign()`. */
      onStolen: () => void
    },
  ) {}

  get leading(): boolean {
    return this.current?.leading === true
  }

  /** Queue to lead. It takes effect when every earlier context is gone. */
  lead(): void {
    if (this.current) return
    this.request(false)
  }

  /** Lead now, whoever leads. The caller has made sure it should. */
  steal(): void {
    if (this.leading) return
    this.resign()
    this.request(true)
  }

  /** Stop leading, or leave the queue. */
  resign(): void {
    const left = this.current
    this.current = undefined
    left?.leaveQueue.abort()
    left?.letGo()
  }

  private request(steal: boolean): void {
    const mine = {
      leading: false,
      leaveQueue: new AbortController(),
      letGo: () => {},
    }
    this.current = mine
    const { locks, batchId, onLead, onStolen } = this.opts
    if (!locks) {
      mine.leading = true
      onLead()
      return
    }
    const ended = () => {
      if (this.current !== mine) return
      this.current = undefined
      if (mine.leading) onStolen()
    }
    locks
      .request(
        `swarm-write-${batchId}`,
        // The API takes no `signal` together with `steal`.
        steal ? { steal } : { signal: mine.leaveQueue.signal },
        () => {
          if (this.current !== mine) return undefined
          mine.leading = true
          const held = new Promise<void>((resolve) => (mine.letGo = resolve))
          onLead()
          return held
        },
      )
      .then(ended, ended)
  }
}
