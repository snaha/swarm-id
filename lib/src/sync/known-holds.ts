// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * What a context knows of who held a lane, so that it can tell whether nobody
 * has since: only then may it go on with the uploads of that hold (#1178).
 * The rules are those of `LeaderTabs.tla`, where they are proved.
 *
 * Taking a lane needs an answer from everyone in the room. So nobody has
 * taken it since a context heard the holder say that it holds the lane, if
 * that context has been in the room throughout and no claim that it answered
 * "free" took it.
 */

import type { LaneLiveness } from "./bus-lease"
import { LEASE_STOP_MS, LEASE_WAIT_MS } from "./timing-constants"

/** A "free" answer this context gave. */
interface Answer {
  claimant: string
  round: string
  /** The claim took the lane, and has let it go since. */
  over: boolean
}

/** What held when the holder was asked; its reply is worth no more. */
export interface HoldQuestion {
  self: string
  answers: Answer[]
  /** Those whose claim could no longer take the lane. */
  over: Answer[]
}

export class KnownHolds {
  private answers = new Map<string, Answer[]>()
  private known = new Map<string, { self: string; hold: string }>()
  private session: { self: string; since: number } | undefined

  constructor(private readonly liveness: LaneLiveness) {
    this.settled()
  }

  /** This context answered a claim "free". */
  answered(lane: string, claimant: string, round: string): void {
    const answers = this.answersOn(lane)
    if (answers.some((a) => a.claimant === claimant && a.round === round)) {
      return
    }
    this.answers.set(lane, [...answers, { claimant, round, over: false }])
  }

  /** The claimant says that its claim is over; `held` if it took the lane. */
  over(lane: string, claimant: string, round: string, held: boolean): void {
    this.answers.set(
      lane,
      this.answersOn(lane).flatMap((answer) => {
        if (answer.claimant !== claimant || answer.round !== round) {
          return [answer]
        }
        if (!held) return []
        answer.over = true
        return [answer]
      }),
    )
  }

  /** Whether asking the holder of `hold` can tell this context anything. */
  shouldAsk(lane: string, hold: string): boolean {
    return this.knownOn(lane) !== hold || this.answersOn(lane).length > 0
  }

  /** Call as the question is sent. Undefined while the answer would not
   *  count: others may not know yet that this context is in the room. */
  ask(lane: string): HoldQuestion | undefined {
    const { liveness } = this
    const self = liveness.selfId()
    if (
      !this.settled() ||
      self === undefined ||
      liveness.confirmedAgoMs() >= LEASE_STOP_MS
    ) {
      return undefined
    }
    const answers = this.answersOn(lane)
    return {
      self,
      answers,
      over: answers.filter(
        ({ over, claimant }) =>
          over || liveness.absentForMs(claimant) >= LEASE_WAIT_MS,
      ),
    }
  }

  /** The context `peer` held the lane, in `hold`, after `question` was asked.
   *  Only for the reply to the last question. */
  learn(
    lane: string,
    question: HoldQuestion,
    { peer, hold }: { peer: string; hold: string },
  ): void {
    if (this.liveness.selfId() !== question.self) return
    this.known.set(lane, { self: question.self, hold })
    this.answers.set(
      lane,
      this.answersOn(lane).filter(
        (answer) =>
          !question.over.includes(answer) &&
          !(answer.claimant === peer && question.answers.includes(answer)),
      ),
    )
  }

  /** The hold this context may continue if it takes the lane now: nobody has
   *  held the lane since. */
  continues(lane: string): string | undefined {
    return this.answersOn(lane).length === 0 ? this.knownOn(lane) : undefined
  }

  /** The same, as this context takes the lane. */
  take(lane: string): string | undefined {
    const hold = this.continues(lane)
    this.known.delete(lane)
    return hold
  }

  private answersOn(lane: string): Answer[] {
    return this.answers.get(lane) ?? []
  }

  private knownOn(lane: string): string | undefined {
    const known = this.known.get(lane)
    return known?.self === this.liveness.selfId() ? known?.hold : undefined
  }

  /** Call it on every confirmation too, so that the time runs from then. */
  settled(): boolean {
    const self = this.liveness.selfId()
    if (self === undefined) return false
    if (this.session?.self !== self) {
      this.session = { self, since: performance.now() }
    }
    return performance.now() - this.session.since >= LEASE_WAIT_MS
  }
}
