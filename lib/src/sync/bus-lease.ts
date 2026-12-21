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
 * an iframe, for as long as its socket lasts. Every context answers claims,
 * and of one browser only the leading one makes them (`batch-leadership.ts`).
 * A context that reconnects is a new participant, holding nothing.
 *
 * - A context writes only while it holds the lane AND its own connection was
 *   confirmed within `LEASE_STOP_MS` (`Holds`).
 * - To take the lane it asks everyone (`StartClaim`). It may take it once
 *   everybody except the contexts that answered "free" for THIS claim has
 *   been absent for `LEASE_WAIT_MS` (`Acquire`).
 * - Two contexts claiming at once: the lower id wins.
 * - A browser has one lane of a batch at a time (#1178): a claim names the
 *   claimant's browser, and a holder in the same one gives its lane up,
 *   whichever lane is claimed (`LeaderTabs.tla`).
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
import { KnownHolds, type HoldQuestion } from "./known-holds"
import { LEASE_STOP_MS, LEASE_WAIT_MS } from "./timing-constants"

export { LEASE_STOP_MS, LEASE_WAIT_MS }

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
  /** For how long one context has been gone; 0 while it is there. */
  absentForMs(id: string): number
  onConfirmed(handler: (unconfirmedForMs: number) => void): () => void
  /** Start a round trip with the server now, without waiting for its beat.
   *  The check it returns holds once that round trip has completed. */
  requestConfirmation(): (() => boolean) | undefined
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
  /** The claim `round` is over, having `held` the lane or not; to everyone. */
  | { kind: "over"; from: string; round: string; held: boolean }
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

/**
 * The newest of the pointers. Two that do not name the same state for one
 * entry leave its number alone: two entries can carry one number, Bee serves
 * one of them, and which is only known by reading it. A pointer with no state
 * wins every later tie at its number, so the state does not come back. Of two
 * that agree, the one named as exact.
 */
const newest = (...pointers: (LanePointer | undefined)[]): LanePointer =>
  pointers.reduce<LanePointer>(
    (best, pointer) => {
      if (!pointer || pointer.seq < best.seq) return best
      if (pointer.seq > best.seq) return pointer
      if (pointer.referenceHex !== best.referenceHex) return { seq: best.seq }
      return pointer.exact && !best.exact ? pointer : best
    },
    { seq: 0 },
  )

/** An entry the holder is waiting for the room to know (`settle`). */
interface Settling {
  seq: number
  referenceHex: string
  /** Whether a round trip with the server begun after the entry was
   *  announced has completed; undefined when none could begin. */
  confirmed: (() => boolean) | undefined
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
  /** Another context of this browser claims a lane of the batch while this
   *  one holds: it leads now. Stop writing, and `release()` once nothing
   *  can be stamped on the lane any more. */
  onSuperseded?(): void
  /** Override for tests; a fresh value per claim. */
  newRound?: () => string
}

type Mode = "idle" | "claiming" | "holding"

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
      const entry: Settling = {
        seq,
        referenceHex,
        confirmed: undefined,
        known: new Set(),
        resolve,
        reject,
      }
      this.settling.add(entry)
      if (this.mode === "holding") {
        this.sendEntry(seq, referenceHex)
        entry.confirmed = this.opts.liveness.requestConfirmation()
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
    this.sendOver()
    this.mode = "idle"
    this.acks.clear()
    this.refusals.clear()
    this.trySettle()
  }

  /**
   * Another context of this browser claims a lane of the batch, this one or
   * another. A browser has one lane of a batch at a time, so a holder gives
   * its lane up, and of two claimants the lower id goes on, whichever lanes
   * they claim. True once this lane is out of the way.
   */
  yieldTo(claimant: string): boolean {
    if (this.mode === "holding") this.opts.onSuperseded?.()
    if (this.mode === "claiming" && claimant < this.self) {
      this.release()
      this.stoodDown = true
    }
    return this.mode === "idle"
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
    // Kept by whoever answered that claim (`BusLanes`).
    if (message.kind === "over") return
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

  /** Before the mode changes: say that the claim, or the hold it led to, is
   *  over. Nobody is told on another connection: there it never counted. */
  private sendOver(): void {
    if (this.mode === "idle" || this.self !== this.opts.liveness.selfId()) {
      return
    }
    this.opts.send({
      kind: "over",
      from: this.self,
      round: this.round,
      held: this.mode === "holding",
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
      // The room as the server showed it after the entry was announced: the
      // round trip asked for then, not one the clocks would have to place.
      if (entry.confirmed?.() && liveness.absentExceptMs(entry.known) > 0) {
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
        this.handOver(claimant, round)
        return
    }
  }

  private handOver(claimant: string, round: string): void {
    this.sendOver()
    this.mode = "idle"
    this.acks.clear()
    this.opts.onLost?.()
    this.trySettle()
    // `onLost` may have started a claim, and "free" would then be untrue; the
    // claimant asks again.
    if (this.mode === "idle") this.sendFree(claimant, round, true)
  }

  private lapse(): void {
    const wasWriting = this.mode === "holding"
    this.sendOver()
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
    {
      key: LaneKey
      deviceId?: string
      published?: () => LanePointer | undefined
    }
  >()
  /** Which holds of a lane this context may continue. */
  private readonly holds: KnownHolds
  /** The connection the room was last told on. */
  private toldAs: string | undefined
  private stopListening: () => void
  private stopTelling: () => void

  constructor(private readonly bus: LaneBus) {
    // ponytail: told once per connection, and only what this context holds
    // in memory. Sent again on a later confirmation if a holder can miss it;
    // read from the stamper's store if a reloaded page should tell too.
    this.holds = new KnownHolds(bus)
    this.stopTelling = bus.onConfirmed(() => {
      this.holds.settled()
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
        message.type !== "lane-over" &&
        message.type !== "lane-seq" &&
        message.type !== "lane-seq-known"
      )
        return
      // Named by the transport as someone else: not what it says it is.
      if (from !== undefined && from !== message.from) return
      if (message.type === "lane-claim" && !this.yieldsTo(message)) return
      const name = laneName(message)
      const lane = this.lanes.get(name)
      if (message.type === "lane-over") {
        this.holds.over(name, message.from, message.round, message.held)
        return
      }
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
      this.holds.answered(name, message.from, message.round)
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

  /** Whether a claim may be answered: one from another context of this
   *  browser not while a lane of that batch is held or claimed here. */
  private yieldsTo(
    claim: Extract<BusMessage, { type: "lane-claim" }>,
  ): boolean {
    if (claim.from === this.bus.selfId()) return true
    const rivals = [...this.lanes].filter(([name]) => {
      const { key, deviceId } = this.known.get(name) ?? {}
      return (
        deviceId === claim.device &&
        key?.accountId === claim.accountId &&
        key.batchId === claim.batchId
      )
    })
    // Each is asked: the first that stays must not spare the rest.
    return rivals
      .map(([, lane]) => lane.yieldTo(claim.from))
      .every((idle) => idle)
  }

  /**
   * Whether asking the context that says it holds the lane, in `hold`, can
   * tell this one anything; and the question, to keep until the reply.
   */
  askWhoHolds(key: LaneKey, hold: string): HoldQuestion | undefined {
    const name = laneName(key)
    return this.holds.shouldAsk(name, hold) ? this.holds.ask(name) : undefined
  }

  /** The reply to the last question: `peer` holds the lane, in `hold`. */
  learnHold(
    key: LaneKey,
    question: HoldQuestion,
    holder: { peer: string; hold: string },
  ): void {
    this.holds.learn(laneName(key), question, holder)
  }

  /** Whether this context could go on with the last hold of the lane. */
  canContinue(key: LaneKey): boolean {
    return this.holds.continues(laneName(key)) !== undefined
  }

  /** This context's name on its current connection. */
  selfId(): string | undefined {
    return this.bus.selfId()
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
    {
      deviceId,
      onAcquired,
      ...hooks
    }: Pick<
      BusLaneOptions,
      "isBusy" | "published" | "onLost" | "onSuperseded"
    > & {
      /** `continued` is the hold nobody has followed: this one may go on with
       *  its uploads. */
      onAcquired?(continued: string | undefined): void
      /** This context's browser, named on its claims. */
      deviceId: string
    },
  ): BusLane {
    const name = laneName(key)
    if (this.lanes.has(name)) throw new Error(`Lane ${name} is already open`)
    const lane = new BusLane({
      ...hooks,
      liveness: this.bus,
      heard: () => this.heard.get(name),
      onAcquired: () => onAcquired?.(this.holds.take(name)),
      send: (message) => {
        if (message.kind === "over") {
          this.bus.publish({
            type: "lane-over",
            ...key,
            from: message.from,
            round: message.round,
            held: message.held,
          })
          return
        }
        if (message.kind === "free") {
          this.holds.answered(name, message.to, message.round)
        }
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
            device: deviceId,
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
    this.known.set(name, { key, deviceId, published: hooks.published })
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
