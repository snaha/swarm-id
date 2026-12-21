// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The published counter of one lane, as the context that holds the lane sees
 * it: what it resumed from, and what it has published since.
 *
 * A context that takes a lane calls `resume()` to learn the slots already
 * used, and after each upload `publish()` to make its own durable before the
 * upload is acknowledged. Who may do either is decided elsewhere
 * (`bus-lease.ts`); nothing here asks.
 */

import type { BatchId, Bee, PrivateKey, Stamper } from "@ethersphere/bee-js"
import type { CounterFrame } from "./counter-codec"
import {
  NUM_BUCKETS,
  PartitionLeaseLostError,
  UtilizationAwareStamper,
} from "../utils/batch-utilization"
import {
  readPartitionState,
  readStatePointer,
  writePartitionState,
  type StatePointer,
  type StatePointerLookup,
} from "./partition-state"
import { SYNC_READ_TIMEOUT_MS } from "./timing-constants"
import { withTimeout } from "../utils/promise"

/** Read limits a publish may spend looking for the lane's newest entry. */
const PUBLISH_LOOKUP_READ_LIMITS = 10
/**
 * How long a publish may look for the lane's newest entry. It holds the
 * drive's write meanwhile, so it gets what one read of an entry may take and
 * no more: a search that needs a second slow round fails the publish.
 */
const PUBLISH_LOOKUP_TIMEOUT_MS =
  PUBLISH_LOOKUP_READ_LIMITS * SYNC_READ_TIMEOUT_MS

export interface LaneStateOptions {
  bee: Bee
  batchId: BatchId
  partition: number
  backupSigner: PrivateKey
  swarmEncryptionKey: Uint8Array
  stamper: Stamper
}

export class LaneState {
  /**
   * The newest published state this context's counter is in sync with: the
   * one it last read or wrote ITSELF. `seq: 0` with no reference stands for a
   * lane nothing was published on. Another context of this browser may have
   * published since, with a counter this one never saw, so the pointer the
   * stamper keeps in shared storage is a place to start searching and an
   * entry not to resume below, and never a counter to reuse.
   */
  private published: { seq: number; referenceHex?: string } | undefined
  /**
   * A publish failed part-way, so its pointer entry may or may not have been
   * written. The next publish looks before it writes: an entry is never
   * written twice.
   */
  private publishUnsettled = false
  /**
   * Whether `published` is the newest entry there is: this context wrote it,
   * or resumed it from a holder that said so. Not one it searched for: a
   * search ends below an entry a node reports absent.
   */
  private newest = false
  /**
   * The newest published state as this context read or wrote it: its leaf
   * refs, its frame and EXACTLY the counter they encode, so the next publish
   * re-uploads only the leaves that changed. Exactly, because a retained leaf
   * goes out under an exception list computed from the new counter, and a
   * leaf that encodes some other counter is one no reader can decode.
   */
  private publishedReferences: Uint8Array[] | undefined
  private publishedCounter: Uint32Array | undefined
  private publishedFrame: CounterFrame | undefined

  /**
   * Counts reads and publishes. One that finds a later one started since is
   * out of date: the coordinator gives up on a read after a while and reads
   * again, and a lane can go and be taken again while its entry is being
   * written. What such a run learnt is dropped, so the baseline is always
   * that of the latest one.
   */
  private run = 0

  constructor(private readonly opts: LaneStateOptions) {}

  private get owner() {
    return this.opts.backupSigner.publicKey().address()
  }

  private get known(): StatePointer | undefined {
    const { seq, referenceHex } = this.published ?? { seq: 0 }
    return referenceHex === undefined ? undefined : { seq, referenceHex }
  }

  /**
   * The newest entry this context has read or written itself; undefined when
   * it knows of none. A context that hands the lane over tells the next
   * holder (`bus-lease.ts`).
   */
  get publishedSeq(): number | undefined {
    return this.published?.seq || undefined
  }

  /**
   * That entry with the state it points at, for the same telling. `exact`
   * when it is the newest there is, and no publish of this context may have
   * written an entry after it.
   */
  get publishedPointer(): (StatePointer & { exact: boolean }) | undefined {
    const known = this.known
    return known && { ...known, exact: this.newest && !this.publishUnsettled }
  }

  /**
   * Read the lane's published counter, for a context that has just taken the
   * lane. Returns the counter to stamp from, or `undefined` when the lane may
   * have a published state that could not be read: stamping from a guess
   * would re-issue used slots, so the caller must not write.
   *
   * `floor` is the newest entry whoever let the lane go said it published. An
   * entry can be on Swarm before this context's node can read it, and that
   * one is acknowledged: the lane is not resumed until it is found. Told its
   * `referenceHex` as well, this context reads the state from there and does
   * not need the entry itself; it still looks for entries after it, unless
   * the entry was named by the holder that handed the lane over as the
   * newest there is (`exact`): then no pointer entry is read at all. Every
   * such read asks a node for addresses that later entries land on, and a
   * Bee node goes on answering "not there" for an address for up to a minute
   * after it was asked for in vain (`docs/decisions.md`, 2026-12-11).
   */
  async resume(
    floor = 0,
    referenceHex?: string,
    exact = false,
  ): Promise<Uint32Array | undefined> {
    const { bee, batchId, partition, swarmEncryptionKey, stamper } = this.opts
    const cached = stamper instanceof UtilizationAwareStamper
    const trusted = this.known
    const run = ++this.run
    // What the browser remembers is an entry too, though not one whose
    // counter this context has: from before a reload, or published since by
    // another context of this browser, which this one may not have heard.
    const shared = cached
      ? await stamper.getSyncedPointer(partition)
      : undefined
    const remembered =
      (shared?.seq ?? 0) > (trusted?.seq ?? 0) ? shared : (trusted ?? shared)
    const settled =
      exact && referenceHex !== undefined && floor >= (remembered?.seq ?? 1)
    const named =
      referenceHex !== undefined && (settled || floor > (remembered?.seq ?? 0))
        ? { seq: floor, referenceHex }
        : undefined
    const lookup: StatePointerLookup = settled
      ? { pointer: named, inconclusive: false }
      : await readStatePointer({
          bee,
          owner: this.owner,
          swarmEncryptionKey,
          batchId,
          partition,
          known: named ?? remembered,
          knownIsCurrent: named !== undefined,
        })
    // Not having looked, this context still does not know whether a publish
    // of its own that failed part-way wrote its entry.
    const publishUnsettled = settled && this.publishUnsettled
    const state = await readPartitionState(
      {
        bee,
        owner: this.owner,
        swarmEncryptionKey,
        batchId,
        partition,
        prefetchedPointer: lookup,
      },
      trusted,
    )
    if (state.readFailed || run !== this.run) return undefined
    // The newest entry is never below one that was read or written before:
    // entries are only added. Bee answers "not found" for a retrieval that
    // failed some other way too, so a lookup that ends below is a misread,
    // not news. Ending at or above it is fine with the entry itself gone: a
    // later entry can replace one that is off its search path.
    const publishedSeq = Math.max(remembered?.seq ?? 0, floor)
    if ((lookup.pointer?.seq ?? 0) < publishedSeq) {
      console.warn(
        `[LaneState] partition ${partition}: entry ${publishedSeq} was ` +
          `published, and the newest found is ${lookup.pointer?.seq ?? 0}; ` +
          "not resuming below it.",
      )
      return undefined
    }
    // The read takes a while, and another context of this browser may have
    // published in it. A node can report that entry absent: not below it.
    const since = cached ? await stamper.getSyncedPointer(partition) : undefined
    if (run !== this.run) return undefined
    if ((since?.seq ?? 0) > (lookup.pointer?.seq ?? 0)) return undefined

    if (state.unchanged) {
      // Nothing was published since this context last read or wrote the
      // lane, so the baseline it kept is still the newest state. Not the
      // stamper's counter: it serves every lane this context takes and holds
      // the one bound last. Stamps of an upload that was never acknowledged
      // are not in the baseline, and their slots are used again.
      this.publishUnsettled = publishUnsettled
      this.newest = settled
      if (this.publishedCounter === undefined) {
        throw new Error(
          `[LaneState] partition ${partition}: no counter kept for the state it is in sync with.`,
        )
      }
      return this.publishedCounter.slice()
    }

    const localCounter = state.localCounter ?? new Uint32Array(NUM_BUCKETS)
    if (state.referenceHex !== undefined && state.seq !== undefined && cached) {
      await stamper.setSyncedPointer(partition, {
        seq: state.seq,
        referenceHex: state.referenceHex,
      })
    }
    if (run !== this.run) return undefined

    // The publish baseline is the state just read, so the first publish is
    // incremental. `publishedCounter` must be a COPY: the stamper mutates the
    // bound counter as it stamps, which would empty the diff.
    this.published = { seq: state.seq ?? 0, referenceHex: state.referenceHex }
    this.publishUnsettled = publishUnsettled
    this.newest = settled
    this.publishedReferences = state.references
    this.publishedFrame = state.frame
    this.publishedCounter = localCounter.slice()
    return localCounter
  }

  /**
   * Publish `localCounter` as the lane's next state: the commit point that
   * makes an upload's slots durable before it is acknowledged. Whoever takes
   * the lane next resumes at exactly this counter.
   */
  async publish(
    localCounter: Uint32Array,
    stillHeld: () => boolean | Promise<boolean> = () => true,
  ): Promise<void> {
    const { bee, batchId, partition, swarmEncryptionKey, stamper } = this.opts
    // The next entry is one past the newest. Not knowing the newest for sure
    // (a publish failed after it may have written its entry), look before
    // writing: writing an entry a second time is the one thing the sequence
    // must never do.
    const run = ++this.run
    const superseded = () => {
      // Its entry may be on Swarm all the same: the next publish looks.
      this.publishUnsettled = true
      return new PartitionLeaseLostError()
    }
    if (this.published === undefined || this.publishUnsettled) {
      const known = this.known
      const { pointer, inconclusive } = await withTimeout(
        readStatePointer({
          bee,
          owner: this.owner,
          swarmEncryptionKey,
          batchId,
          partition,
          known,
        }),
        PUBLISH_LOOKUP_TIMEOUT_MS,
        `Partition ${partition}'s newest state entry could not be found in time`,
      )
      if (run !== this.run) throw superseded()
      // Ending below an entry this context knows of is a misread (`resume`).
      if (inconclusive || (known && (pointer?.seq ?? 0) < known.seq)) {
        throw new Error(
          `[LaneState] partition ${partition}: could not tell which state ` +
            "pointer entry is the newest; not publishing over it.",
        )
      }
      this.published = pointer ?? { seq: 0 }
      this.publishUnsettled = false
    }
    this.publishUnsettled = true
    let published: Awaited<ReturnType<typeof writePartitionState>>
    try {
      published = await writePartitionState({
        bee,
        stamper,
        batchId,
        partition,
        localCounter,
        backupSigner: this.opts.backupSigner,
        swarmEncryptionKey,
        seq: this.published.seq + 1,
        previousReferences: this.publishedReferences,
        previousCounter: this.publishedCounter,
        previousFrame: this.publishedFrame,
        previousReferenceHex: this.published.referenceHex,
        // The entry is what the next holder acts on: not written for a lane
        // that went while the leaves were uploaded.
        beforePointer: async () => {
          if (run !== this.run || !(await stillHeld())) {
            throw new PartitionLeaseLostError()
          }
        },
      })
    } catch (error) {
      if (run !== this.run) throw superseded()
      throw error
    }
    if (run !== this.run) throw superseded()
    this.publishUnsettled = false
    this.newest = true
    this.publishedReferences = published.references
    this.publishedCounter = published.publishedCounter
    this.publishedFrame = published.frame
    this.published = {
      seq: published.seq,
      referenceHex: published.referenceHex,
    }
    if (stamper instanceof UtilizationAwareStamper) {
      const { seq, referenceHex } = published
      await stamper.setSyncedPointer(partition, { seq, referenceHex })
    }
  }
}
