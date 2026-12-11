// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Who may write on one lane — a (batch, partition) — decided between the
 * contexts of an account over the account bus. The core is the protocol of
 * `models/bus-lease` (`BusLease.tla`), and a name in backticks in a comment
 * is the model's action. The "held" answer, gentle claims and `insist()` are
 * not in the model. They add no way to take a lane: a "held" answer and a
 * gentle claim only ever leave a holder where it is. Nor is the `seq` on a
 * "free" answer: no lane rule reads it.
 *
 * A participant (the model's "device") is one context's connection: a tab or
 * an iframe, for as long as its socket lasts. Two tabs of one browser are two
 * participants, and a context that reconnects is a new one, holding nothing.
 *
 * - A context writes only while it holds the lane AND its own connection was
 *   confirmed within `LEASE_STOP_MS` (`Holds`).
 * - To take the lane it asks everyone (`StartClaim`). It may take it once
 *   everybody except the contexts that answered "free" for THIS claim has
 *   been absent for `LEASE_WAIT_MS` (`Acquire`).
 * - Two contexts claiming at once: the lower id wins.
 * - A holder that is asked hands over when idle and keeps the lane when busy.
 *   It then says so ("held"). No rule reads that answer: it only tells the
 *   claimant that waiting will not free this lane, so that it knows when
 *   asking someone to move is the only way left.
 *
 * Messages may be lost, late, repeated or reordered. Nothing here stores or
 * reads Swarm. The holder publishes the lane's counter after each upload
 * (`lane-state.ts`), so a handover has nothing left to write: `BusLanes.open`
 * passes no `beforeHandover`. What a handover does carry is the number of the
 * newest entry the holder published (`seq`) and the state it points at
 * (`referenceHex`), so the next holder knows what it resumes from and where
 * to read it, however long the entry itself takes to become readable (#1169).
 * A holder that hands over also says that nothing follows that entry
 * (`exact`), and the next holder then reads no pointer entry at all.
 *
 * The same goes for a lane taken unanswered, as far as the room can make it
 * so: the holder tells everyone of each entry it publishes, and `settle()`
 * ends once a round trip with the server, made after the entry was written,
 * shows nobody in the room who has not said it knows the entry. An upload is
 * acknowledged only then (`batch-write-coordinator.ts`). A holder cut off
 * from the server acknowledges nothing, and a context that was in the room
 * does not resume below what it heard. A context also tells the room the
 * newest entry it knows of each lane once on every connection, and a holder
 * told of one newer than any it knows stops holding: it took the lane before
 * whoever knows that entry was there to say so, and takes it again from that
 * entry (#1172). What is left is a context that joins a room where nobody
 * knows the lane's newest entry, and stays alone in it: it has only Swarm to
 * ask.
 */

import type { BusMessage, BusMessageInput } from "../bus/messages"
import { uint8ArrayToHex } from "../utils/hex"

/** How long a holder may go without a confirmed connection (`TStop`). */
export const LEASE_STOP_MS = 6000

/**
 * How long everyone else must have been absent before a lane is taken without
 * their answer (`Wait`). The model needs `Wait >= TStop` when clocks keep
 * time, and `3 * Wait >= 4 * TStop` when one may run up to a third faster than
 * another: 8000 / 6000 meets that exactly, with no slack.
 *
 * It is also the least time an acknowledged pointer entry has had to become
 * readable when a context that joined the room after it was acknowledged
 * takes the lane unanswered, and nothing enforces that it is enough. A
 * context that was in the room, or is answered, knows the entry by number
 * (`settle()`; `docs/decisions.md`, 2026-12-10).
 */
export const LEASE_WAIT_MS = 8000

const ROUND_BYTES = 8

/** What the lanes need from the account bus (`AccountBus` is one). */
export interface LaneBus extends LaneLiveness {
  publish(message: BusMessageInput, options?: { to?: string }): void
  subscribe(handler: (message: BusMessage, from?: string) => void): () => void
}

/** A lane: one partition of one batch of one account. */
export interface LaneKey {
  accountId: string
  batchId: string
  partition: number
}

/** The two questions a lane asks about liveness (`BusTransport`). */
export interface LaneLiveness {
  /** This context's name for its current connection; undefined without one. */
  selfId(): string | undefined
  confirmedAgoMs(): number
  absentExceptMs(ids: ReadonlySet<string>): number
  onConfirmed(handler: (unconfirmedForMs: number) => void): () => void
  /** Start a round trip with the server now, without waiting for its beat. */
  requestConfirmation?(): void
}

export type LaneMessage =
  | { kind: "claim"; from: string; round: string; gentle?: boolean }
  | {
      kind: "free"
      from: string
      to: string
      round: string
      seq?: number
      referenceHex?: string
      exact?: boolean
    }
  | { kind: "held"; from: string; to: string; round: string }
  /** `from` knows of entry `seq`, pointing at `referenceHex`: the holder that
   *  just published it, or a context that joined; to everyone. */
  | { kind: "entry"; from: string; seq: number; referenceHex: string }
  /** `from` knows of entry `seq`; to the holder that announced it. */
  | { kind: "known"; from: string; to: string; seq: number }

/** An entry of a lane's state pointer, with the state it points at when
 *  whoever named it said so. `seq: 0` stands for none. */
export interface LanePointer {
  seq: number
  referenceHex?: string
  /**
   * There is no entry after this one: whoever named it held the lane until
   * it said so, and wrote nothing it does not know to have ended. Whoever
   * takes the lane from it resumes without looking for a newer entry.
   */
  exact?: boolean
}

/** The highest entry; of two with one number, the one named as exact. */
const newest = (...pointers: (LanePointer | undefined)[]): LanePointer =>
  pointers.reduce<LanePointer>(
    (best, pointer) =>
      pointer &&
      (pointer.seq > best.seq ||
        (pointer.seq === best.seq && pointer.exact === true && !best.exact))
        ? pointer
        : best,
    { seq: 0 },
  )

/** An entry the holder is waiting for the room to know (`settle`). */
interface Settling {
  seq: number
  referenceHex: string
  /** When the wait began, on `performance.now()`. */
  since: number
  known: Set<string>
  resolve(): void
  reject(error: Error): void
}

export interface BusLaneOptions {
  liveness: LaneLiveness
  /** Best effort, to every context on the account. */
  send(message: LaneMessage): void
  /**
   * Should a holder keep the lane when asked for it? True while a write is in
   * progress. A `gentle` claim asks only whether the lane is held at all, so
   * a holder keeps the lane however idle it is.
   */
  isBusy(gentle: boolean): boolean
  /**
   * Runs before the lane is handed to a claimant, and must leave on Swarm
   * what the next holder reads. A rejection keeps the lane.
   */
  beforeHandover?(): Promise<void>
  /**
   * The newest entry of the lane's state pointer this context has read or
   * written, sent along with every "free" answer. Undefined when it knows of
   * none.
   */
  published?(): LanePointer | undefined
  /**
   * The newest entry a holder of this lane announced while this context was
   * in the room.
   */
  heard?(): LanePointer | undefined
  onAcquired?(): void
  /** The lane was held and no longer is: handed over, or the connection went
   *  unconfirmed for too long. Not called for `release()`. */
  onLost?(): void
  /** Override for tests; a fresh value per claim. */
  newRound?: () => string
}

type Mode = "idle" | "claiming" | "holding" | "yielding"

function randomRound(): string {
  return uint8ArrayToHex(crypto.getRandomValues(new Uint8Array(ROUND_BYTES)))
}

export class BusLane {
  private mode: Mode = "idle"
  /** The name this context claimed or holds under. A different name now
   *  means the connection it was made on is gone. */
  private self = ""
  /** The current claim; an answer counts only if it names it (`MatchRound`). */
  private round = ""
  /** The current claim takes the lane only if nobody holds it. */
  private gentle = false
  private acks = new Set<string>()
  /** Who answered the current claim "held". */
  private refusals = new Set<string>()
  /** The newest entry a "free" answer to the current claim named. */
  private named: LanePointer = { seq: 0 }
  /** Stood down for a lower id: no new claim before the next confirmation.
   *  Asking again at once knocks the winner's other rivals down in turn. */
  private stoodDown = false
  private settling = new Set<Settling>()
  private stopListening: () => void

  constructor(private readonly opts: BusLaneOptions) {
    this.stopListening = opts.liveness.onConfirmed(() => {
      this.stoodDown = false
      // A new connection holds nothing. A late confirmation of the same one
      // ends nothing: this device stayed in the room and freed no claim.
      if (this.mode === "holding") this.holds()
      // An announcement may have been lost, or sent before a context joined.
      for (const [seq, referenceHex] of new Map(
        [...this.settling].map((s) => [s.seq, s.referenceHex]),
      )) {
        this.sendEntry(seq, referenceHex)
      }
      this.trySettle()
      if (this.mode === "claiming") {
        // Claimed on a connection that is gone: nothing is sent under its
        // name, which a path that names no sender would take at its word.
        if (this.self !== this.opts.liveness.selfId()) {
          this.release()
          return
        }
        // The claim may have been lost; asking again is harmless.
        this.sendClaim()
        this.tryAcquire()
      }
    })
  }

  /** May this device write on the lane right now (`Holds`)? */
  holds(): boolean {
    if (this.mode !== "holding") return false
    if (this.self !== this.opts.liveness.selfId()) {
      this.lapse()
      return false
    }
    return this.confirmed()
  }

  /**
   * Holding, but not allowed to write until the connection is confirmed
   * again. Claims go unanswered meanwhile; the hold ends only when the
   * connection is replaced.
   */
  get suspended(): boolean {
    return (
      this.mode === "holding" &&
      this.self === this.opts.liveness.selfId() &&
      !this.confirmed()
    )
  }

  get claiming(): boolean {
    return this.mode === "claiming"
  }

  /**
   * The newest state-pointer entry this context heard a holder announce, or
   * anyone who answered the last claim knows of; 0 for none. Whoever takes
   * the lane must not resume below it.
   */
  get floorSeq(): number {
    return this.floor.seq
  }

  /** That entry, with the state it points at when whoever named it said. */
  get floor(): LanePointer {
    return newest(this.named, this.opts.heard?.())
  }

  /**
   * Tell the room that entry `seq` is published, and wait until everyone in
   * it knows: a round trip with the server begun after this call has
   * completed, and nobody is in the room who has not answered. Rejects when
   * the lane is not held, or stops being held first. It does not give up by
   * itself: a context that stays in the room and never answers is waited for
   * until the server drops it.
   */
  settle(seq: number, referenceHex: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.settling.add({
        seq,
        referenceHex,
        since: performance.now(),
        known: new Set(),
        resolve,
        reject,
      })
      if (this.mode === "holding") {
        this.sendEntry(seq, referenceHex)
        this.opts.liveness.requestConfirmation?.()
      }
      this.trySettle()
    })
  }

  /**
   * Ask for the lane (`StartClaim`). False when it cannot be asked for now.
   * A `gentle` claim leaves a holder where it is; `insist()` turns it into
   * one a holder that is not writing hands over for.
   */
  claim(options?: { gentle?: boolean }): boolean {
    const self = this.opts.liveness.selfId()
    if (
      this.mode !== "idle" ||
      self === undefined ||
      this.stoodDown ||
      !this.confirmed()
    ) {
      return false
    }
    this.self = self
    this.gentle = options?.gentle === true
    this.refusals.clear()
    this.mode = "claiming"
    this.round = (this.opts.newRound ?? randomRound)()
    this.acks.clear()
    this.named = { seq: 0 }
    this.sendClaim()
    this.tryAcquire()
    return true
  }

  /**
   * Somebody answered the current claim "held" and is still there: the lane
   * will not come to this context by waiting.
   */
  get knownHeld(): boolean {
    return (
      this.mode === "claiming" &&
      this.refusals.size > 0 &&
      this.opts.liveness.absentExceptMs(this.acks) === 0
    )
  }

  /** Ask a holder to hand over, for a claim that began gentle. */
  insist(): void {
    if (this.mode !== "claiming" || !this.gentle) return
    if (this.self !== this.opts.liveness.selfId()) {
      this.release()
      return
    }
    this.gentle = false
    this.sendClaim()
  }

  /** Stop holding, or give up a claim (`StandDown`). */
  release(): void {
    this.mode = "idle"
    this.acks.clear()
    this.refusals.clear()
    this.trySettle()
  }

  receive(message: LaneMessage): void {
    const self = this.opts.liveness.selfId()
    if (self === undefined || message.from === self) return
    if (message.kind === "claim") {
      this.answerClaim(message.from, message.round, message.gentle === true)
      return
    }
    // Answered by whoever keeps what this context heard (`BusLanes`).
    if (message.kind === "entry") {
      // Newer than what this hold started from or wrote: the lane's state
      // was read before whoever knows this entry could name it.
      const knows = newest(this.opts.published?.(), this.floor).seq
      if (this.mode === "holding" && message.seq > knows) this.lapse()
      return
    }
    if (message.kind === "known") {
      if (message.to !== this.self) return
      for (const entry of this.settling) {
        if (message.seq >= entry.seq) entry.known.add(message.from)
      }
      this.trySettle()
      return
    }
    if (
      this.mode !== "claiming" ||
      message.to !== this.self ||
      message.round !== this.round
    )
      return
    if (message.kind === "held") {
      // It holds the lane now, whatever it answered before.
      this.acks.delete(message.from)
      this.refusals.add(message.from)
      return
    }
    // `HandleFree`
    this.refusals.delete(message.from)
    this.acks.add(message.from)
    this.named = newest(this.named, {
      seq: message.seq ?? 0,
      referenceHex: message.referenceHex,
      ...(message.exact ? { exact: true } : {}),
    })
    this.tryAcquire()
  }

  close(): void {
    this.stopListening()
    this.release()
  }

  private confirmed(): boolean {
    return this.opts.liveness.confirmedAgoMs() < LEASE_STOP_MS
  }

  private sendClaim(): void {
    this.opts.send({
      kind: "claim",
      from: this.self,
      round: this.round,
      ...(this.gentle ? { gentle: true } : {}),
    })
  }

  /** `handedOver`: this context held the lane until now. */
  private sendFree(to: string, round: string, handedOver = false): void {
    const from = this.opts.liveness.selfId()
    if (from === undefined) return
    const published = this.opts.published?.()
    const pointer = newest(published, this.opts.heard?.())
    const { seq, referenceHex } = pointer
    // Only the holder knows that nothing follows its entry, and only of the
    // entry it wrote or resumed from itself.
    const exact = handedOver && pointer === published && published.exact
    this.opts.send({
      kind: "free",
      from,
      to,
      round,
      ...(seq ? { seq } : {}),
      ...(seq && referenceHex ? { referenceHex } : {}),
      ...(seq && referenceHex && exact ? { exact: true } : {}),
    })
  }

  private sendEntry(seq: number, referenceHex: string): void {
    this.opts.send({ kind: "entry", from: this.self, seq, referenceHex })
  }

  /** End every wait of `settle()` that can end now. */
  private trySettle(): void {
    if (this.settling.size === 0) return
    // A hold whose connection was replaced ends here.
    if (this.mode === "holding") this.holds()
    const { liveness } = this.opts
    for (const entry of [...this.settling]) {
      if (this.mode !== "holding") {
        this.settling.delete(entry)
        entry.reject(new Error("The lane is no longer held"))
        continue
      }
      // The room as the server showed it after the entry was written: a
      // confirmation is dated by when its ping was sent.
      const confirmedSince =
        liveness.confirmedAgoMs() <= performance.now() - entry.since
      if (confirmedSince && liveness.absentExceptMs(entry.known) > 0) {
        this.settling.delete(entry)
        entry.resolve()
      }
    }
  }

  /** `Acquire`: everybody but the devices that answered has been gone long
   *  enough, and our own connection is confirmed. */
  private tryAcquire(): void {
    if (this.mode !== "claiming" || !this.confirmed()) return
    if (this.self !== this.opts.liveness.selfId()) {
      // Claimed on a connection that is gone; its answers name nobody.
      this.release()
      return
    }
    if (this.opts.liveness.absentExceptMs(this.acks) < LEASE_WAIT_MS) return
    this.mode = "holding"
    this.opts.onAcquired?.()
  }

  /** `HandleClaim` */
  private answerClaim(claimant: string, round: string, gentle: boolean): void {
    // Overdue, on the same connection: say nothing. The claimant asks again
    // with every confirmation, and takes the lane unanswered only from a
    // context that has left the room. (`holds()` ends it on a new connection.)
    if (this.mode === "holding" && !this.holds() && this.suspended) return

    switch (this.mode) {
      case "idle":
        this.sendFree(claimant, round)
        return
      case "claiming":
        // Both claiming: the lower id wins, the other stands down.
        if (claimant < this.self) {
          this.release()
          this.stoodDown = true
          this.sendFree(claimant, round)
        }
        return
      case "holding":
        if (this.opts.isBusy(gentle)) {
          const from = this.opts.liveness.selfId()
          if (from !== undefined) {
            this.opts.send({ kind: "held", from, to: claimant, round })
          }
          return
        }
        void this.handOver(claimant, round)
        return
      case "yielding":
        // Already handing over; this claimant asks again and is answered then.
        return
    }
  }

  private async handOver(claimant: string, round: string): Promise<void> {
    this.mode = "yielding"
    try {
      await this.opts.beforeHandover?.()
    } catch (error) {
      console.warn("[BusLane] Handover not completed; keeping the lane:", error)
      if (this.mode === "yielding") this.mode = "holding"
      return
    }
    const handedOver = this.mode === "yielding"
    if (handedOver) {
      this.mode = "idle"
      this.acks.clear()
      this.opts.onLost?.()
    }
    this.trySettle()
    // After a lapse during the handover this device may be claiming again, and
    // "free" would then be untrue; the claimant asks again.
    if (this.mode === "idle") this.sendFree(claimant, round, handedOver)
  }

  private lapse(): void {
    const wasWriting = this.mode === "holding" || this.mode === "yielding"
    this.mode = "idle"
    this.acks.clear()
    this.refusals.clear()
    if (wasWriting) this.opts.onLost?.()
    this.trySettle()
  }
}

function laneName(key: LaneKey): string {
  return `${key.accountId}:${key.batchId}:${key.partition}`
}

/**
 * A context's lanes on one account bus, and its answer to every claim.
 *
 * Every context in the room must have one, whether it writes or not: a
 * claimant waits for an answer from everyone present, so a context that never
 * answers keeps every lane from being taken for as long as it stays. A claim
 * of a lane this context has not opened is answered "free" from here.
 *
 * It also keeps the newest entry it heard a holder announce on each lane,
 * opened here or not, and tells the holder so: a holder waits for that from
 * everyone present too (`BusLane.settle`).
 */
export class BusLanes {
  private lanes = new Map<string, BusLane>()
  private heard = new Map<string, LanePointer>()
  /** Every lane this context may know an entry of, and what it published. */
  private known = new Map<
    string,
    { key: LaneKey; published?: () => LanePointer | undefined }
  >()
  /** The connection the room was last told on. */
  private toldAs: string | undefined
  private stopListening: () => void
  private stopTelling: () => void

  constructor(private readonly bus: LaneBus) {
    // ponytail: told once per connection, and only what this context holds
    // in memory. Sent again on a later confirmation if a holder can miss it;
    // read from the stamper's store if a reloaded page should tell too.
    this.stopTelling = bus.onConfirmed(() => {
      const self = bus.selfId()
      if (self === undefined || self === this.toldAs) return
      this.toldAs = self
      for (const [name, { key, published }] of this.known) {
        const { seq, referenceHex } = newest(
          published?.(),
          this.heard.get(name),
        )
        if (!seq || referenceHex === undefined) continue
        bus.publish({ type: "lane-seq", ...key, from: self, seq, referenceHex })
      }
    })
    this.stopListening = bus.subscribe((message, from) => {
      if (
        message.type !== "lane-claim" &&
        message.type !== "lane-free" &&
        message.type !== "lane-held" &&
        message.type !== "lane-seq" &&
        message.type !== "lane-seq-known"
      )
        return
      // Named by the transport as someone else: not what it says it is.
      if (from !== undefined && from !== message.from) return
      const name = laneName(message)
      const lane = this.lanes.get(name)
      if (message.type === "lane-seq") {
        const self = bus.selfId()
        if (self === undefined || self === message.from) return
        // Before it counts as heard: the lane compares it with what it knew.
        lane?.receive({
          kind: "entry",
          from: message.from,
          seq: message.seq,
          referenceHex: message.referenceHex,
        })
        this.heard.set(
          name,
          newest(this.heard.get(name), {
            seq: message.seq,
            referenceHex: message.referenceHex,
          }),
        )
        if (!this.known.has(name)) {
          this.known.set(name, {
            key: {
              accountId: message.accountId,
              batchId: message.batchId,
              partition: message.partition,
            },
          })
        }
        bus.publish(
          {
            type: "lane-seq-known",
            accountId: message.accountId,
            batchId: message.batchId,
            partition: message.partition,
            from: self,
            to: message.from,
            seq: message.seq,
          },
          { to: message.from },
        )
        return
      }
      if (message.type === "lane-seq-known") {
        lane?.receive({
          kind: "known",
          from: message.from,
          to: message.to,
          seq: message.seq,
        })
        return
      }
      if (lane) {
        lane.receive(
          message.type === "lane-claim"
            ? {
                kind: "claim",
                from: message.from,
                round: message.round,
                gentle: message.gentle,
              }
            : message.type === "lane-free"
              ? {
                  kind: "free",
                  from: message.from,
                  to: message.to,
                  round: message.round,
                  seq: message.seq,
                  referenceHex: message.referenceHex,
                  exact: message.exact,
                }
              : {
                  kind: "held",
                  from: message.from,
                  to: message.to,
                  round: message.round,
                },
        )
        return
      }
      if (message.type !== "lane-claim") return
      const self = bus.selfId()
      if (self === undefined || self === message.from) return
      const { seq, referenceHex } = this.heard.get(name) ?? { seq: 0 }
      bus.publish(
        {
          type: "lane-free",
          accountId: message.accountId,
          batchId: message.batchId,
          partition: message.partition,
          from: self,
          to: message.from,
          round: message.round,
          ...(seq ? { seq } : {}),
          ...(seq && referenceHex ? { referenceHex } : {}),
        },
        { to: message.from },
      )
    })
  }

  /** How long ago this context's connection was confirmed. */
  confirmedAgoMs(): number {
    return this.bus.confirmedAgoMs()
  }

  onConfirmed(handler: (unconfirmedForMs: number) => void): () => void {
    return this.bus.onConfirmed(handler)
  }

  /** Take part in a lane. One per lane; `close` it to stop. */
  open(
    key: LaneKey,
    hooks: Pick<
      BusLaneOptions,
      "isBusy" | "published" | "onAcquired" | "onLost"
    >,
  ): BusLane {
    const name = laneName(key)
    if (this.lanes.has(name)) throw new Error(`Lane ${name} is already open`)
    const lane = new BusLane({
      ...hooks,
      liveness: this.bus,
      heard: () => this.heard.get(name),
      send: (message) => {
        if (message.kind === "entry") {
          this.bus.publish({
            type: "lane-seq",
            ...key,
            from: message.from,
            seq: message.seq,
            referenceHex: message.referenceHex,
          })
          return
        }
        if (message.kind === "known") {
          this.bus.publish(
            {
              type: "lane-seq-known",
              ...key,
              from: message.from,
              to: message.to,
              seq: message.seq,
            },
            { to: message.to },
          )
          return
        }
        if (message.kind === "claim") {
          this.bus.publish({
            type: "lane-claim",
            ...key,
            from: message.from,
            round: message.round,
            gentle: message.gentle,
          })
          return
        }
        // An answer is for the claimant alone: sent to the whole room, every
        // claim would cost a message per pair of contexts.
        this.bus.publish(
          {
            type: message.kind === "free" ? "lane-free" : "lane-held",
            ...key,
            from: message.from,
            to: message.to,
            round: message.round,
            ...(message.kind === "free" && message.seq
              ? { seq: message.seq }
              : {}),
            ...(message.kind === "free" && message.referenceHex
              ? { referenceHex: message.referenceHex }
              : {}),
            ...(message.kind === "free" && message.exact
              ? { exact: true }
              : {}),
          },
          { to: message.to },
        )
      },
    })
    this.lanes.set(name, lane)
    this.known.set(name, { key, published: hooks.published })
    return lane
  }

  /** Stop taking part in a lane: held or claimed, it is given up. */
  close(key: LaneKey): void {
    const name = laneName(key)
    this.lanes.get(name)?.close()
    this.lanes.delete(name)
  }

  closeAll(): void {
    this.stopListening()
    this.stopTelling()
    for (const lane of this.lanes.values()) lane.close()
    this.lanes.clear()
  }
}
