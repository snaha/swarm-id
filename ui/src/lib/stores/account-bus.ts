// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * The SwarmID tab's account bus (docs/Account-Bus.md, `account-delta`).
 *
 * This tab is where a revoke happens, and a partitioned iframe cannot see
 * shared storage: without a message, a revoked Safari session would keep its
 * hydrated account view — every stamp's signer key — until the page closed.
 * This is the `account-delta` publisher.
 *
 * **Signaling transport only.** The contexts a `BroadcastChannel` would reach —
 * other SwarmID tabs, an unpartitioned iframe on this origin — already converge
 * through `storage` events. The one context that cannot is the partitioned
 * iframe, which is in another storage partition, and only a server round trip
 * crosses that.
 *
 * Both halves live here now: this tab publishes its own changes, and folds a
 * peer's into shared storage (`$lib/stores/account-delta`), which is how a
 * change made on ANOTHER DEVICE reaches this device's unpartitioned contexts
 * at all — they read storage, and no storage event crosses a device boundary.
 */
import { withTimeout } from '@snaha/swarm-id'
import {
  AccountBus,
  BusLanes,
  PRESENCE_INTERVAL_MS,
  PresenceTracker,
  SignalingTransport,
  accountDeltaSnapshot,
  deriveBusContext,
  getOrCreateDeviceId,
  sleep,
} from '@snaha/swarm-id/internal'
import type { LaneEntry, SyncedAccount } from '@snaha/swarm-id/internal'

import { busSignalingUrl } from '$lib/bus-signaling-url'
import { applyAccountDelta } from '$lib/stores/account-delta'

/** The newest entry of a drive's lane, as its holder announced it */
export interface DriveLaneEntry extends LaneEntry {
  batchId: string
}

/**
 * Coalesce a burst of mutations into one publish. Far shorter than the 2 s
 * Swarm-sync debounce: that one batches feed writes, this one carries a revoke,
 * and a revoke the user is watching for should not wait on a batching window.
 */
export const PUBLISH_DEBOUNCE_MS = 300

/** How long a closing page waits for a room to reach (see `publishBeforeClose`). */
export const CLOSE_PUBLISH_TIMEOUT_MS = 5000
const PEER_POLL_MS = 100
/**
 * After the publish has reached the socket, before the window goes: the
 * send is buffered, and a closing window takes its socket with it.
 */
const CLOSE_SEND_GRACE_MS = 500

let bus: AccountBus | undefined
/** This tab's part in who writes which partition. It answers every claim in
 *  the room, also while this tab writes nothing: a claimant waits for an
 *  answer from everyone present. */
let lanes: BusLanes | undefined
/** The room's transport, read for its peer count by `publishBeforeClose`. */
let transport: SignalingTransport | undefined
/** Who else is live in the room, from their `presence` beats — the same
 *  tracker the proxy keeps, so the dev device list can say "online" without
 *  any Swarm read. Rebuilt per room; never persisted. */
const presence = new PresenceTracker()
let presenceTimer: ReturnType<typeof setInterval> | undefined
/** Who hears of the joined account's lane entries (`onLaneEntry`), across rooms */
const laneEntryListeners = new Set<(entry: DriveLaneEntry) => void>()
/** Detaches the delta consumer; the bus outlives no join, but a stale handler
 *  folding another account's room would. */
let unsubscribe: (() => void) | undefined
/** Detaches the departure handler; same reason as the one above. */
let unsubscribePeerLeft: (() => void) | undefined
/** The account this tab is committed to, set the moment `join()` is called
 *  rather than when the transport comes up: a publish landing during the
 *  derivation belongs to this account and must be held, not dropped. */
let joinedKey: string | undefined
/** The in-flight join, so a publish can wait for it instead of racing it. */
let attaching: Promise<void> | undefined
let publishTimer: ReturnType<typeof setTimeout> | undefined
let pending: SyncedAccount | undefined
/** Bumped by every join and leave, so a join whose key derivation is still in
 *  flight can tell it has been superseded — an account switch mid-derivation
 *  must not put this tab in the previous account's room. */
let generation = 0

function closeBus(): void {
  if (presenceTimer !== undefined) {
    clearInterval(presenceTimer)
    presenceTimer = undefined
  }
  presence.clear()
  unsubscribe?.()
  unsubscribe = undefined
  unsubscribePeerLeft?.()
  unsubscribePeerLeft = undefined
  lanes?.closeAll()
  lanes = undefined
  bus?.close()
  bus = undefined
  transport = undefined
  joinedKey = undefined
  attaching = undefined
}

async function attach(account: SyncedAccount, forGeneration: number): Promise<void> {
  const url = busSignalingUrl()
  // No bus server for this build: nothing to join, and nothing a publish could
  // reach. The proxy side reaches the same conclusion independently.
  if (!url) return

  const context = await deriveBusContext(account.derivationKey)
  if (forGeneration !== generation) return

  transport = new SignalingTransport({
    url,
    topic: context.topic,
    encryptionKey: context.encryptionKey,
    createPeerConnection:
      typeof RTCPeerConnection !== 'undefined' ? () => new RTCPeerConnection() : undefined,
  })
  bus = new AccountBus([transport])
  lanes = new BusLanes(bus)
  // The account this room belongs to, captured rather than read back: the fold
  // below must be scoped to the join it was attached for, not to whatever this
  // tab has selected by the time a message lands.
  const joinedAccountId = account.id.toHex()
  // The receive half (#608). A peer's delta is folded into shared storage
  // here, which is the only way a change made on another device reaches this
  // device's UNpartitioned contexts — they read storage, and no storage event
  // crosses a device boundary. `applyAccountDelta` commits with `skipSync`, so
  // this never publishes back.
  const deviceId = getOrCreateDeviceId()
  unsubscribePeerLeft = bus.onPeerLeft((peerId) => presence.forgetPeer(peerId))
  unsubscribe = bus.subscribe((message, from) => {
    if (message.type === 'presence') {
      // Our own id is this device's unpartitioned proxy, not a peer.
      if (message.accountId !== joinedAccountId || message.fromDeviceId === deviceId) return
      presence.observe(message.fromDeviceId, Date.now(), from)
      return
    }
    if (message.type === 'lane-seq') {
      if (message.accountId !== joinedAccountId) return
      const { batchId, partition, seq, referenceHex } = message
      for (const listener of laneEntryListeners) {
        listener({ batchId, partition, pointer: { seq, referenceHex } })
      }
      return
    }
    if (message.type !== 'account-delta') return
    // A delta naming a different account did not come from this room's scope.
    // The topic is derived from THIS account's key, so this is belt and braces
    // — the same check, and the same reasoning, as the proxy's. Without it a
    // peer holding only this account's room keys could rename, tombstone or
    // add stamps to a DIFFERENT account co-resident on this device, which is
    // the one thing the room encryption is there to prevent.
    if (message.snapshot.accountId !== joinedAccountId) return
    applyAccountDelta(message.snapshot)
  })
  // "This device is live", now and every interval. Captured, not read back:
  // a beat belongs to the room it was armed for, and `closeBus` clears the
  // timer before any other room is joined.
  const room = bus
  const beat = () =>
    room.publish({ type: 'presence', accountId: joinedAccountId, fromDeviceId: deviceId })
  beat()
  presenceTimer = setInterval(beat, PRESENCE_INTERVAL_MS)
}

function publishNow(account: SyncedAccount): void {
  // A superseded or failed join leaves no bus, and `leave()` clears the key.
  if (!bus || account.derivationKey !== joinedKey) return
  // No default-stamp gate: that is the FEED write's precondition (it is paid
  // for by the stamp), not a bus message's. An account with no drives still has
  // apps to revoke and partitioned sessions that hear about it only here.
  bus.publish({ type: 'account-delta', snapshot: accountDeltaSnapshot(account) })
}

/** Wait out a join still deriving its topic, then publish. Without the wait a
 *  revoke committed right after an account is selected is dropped, and nothing
 *  re-sends it — the next mutation is the earliest a peer hears anything. */
async function flush(account: SyncedAccount): Promise<void> {
  await attaching
  publishNow(account)
}

export const accountBusStore = {
  /**
   * Join the account's room. Idempotent per account; switching accounts leaves
   * the previous room first, so this tab never sits in two.
   */
  join(account: SyncedAccount): void {
    if (joinedKey === account.derivationKey) return
    closeBus()
    joinedKey = account.derivationKey
    const forGeneration = ++generation
    attaching = attach(account, forGeneration).catch((error: unknown) => {
      console.error('[AccountBus] Failed to join the account room:', error)
    })
  },

  /**
   * Device ids heard live in the joined room within the presence window. Not
   * reactive — this is a plain module, not a rune store — so a view reads it
   * on its own clock (the dev device list already re-derives on a tick).
   */
  liveDeviceIds(): string[] {
    return presence.liveDeviceIds(Date.now())
  },

  /**
   * Hear of every state entry published on a lane of the joined account's
   * drives, in any room joined from here on as well. Returns the way to stop.
   */
  onLaneEntry(listener: (entry: DriveLaneEntry) => void): () => void {
    laneEntryListeners.add(listener)
    return () => void laneEntryListeners.delete(listener)
  },

  /** This tab's lanes in the joined room; undefined while it is in none. */
  lanes(): BusLanes | undefined {
    return lanes
  },

  /**
   * Publish `account` from a page about to close (#711). The debounce would
   * die with the window, a page that just opened is still joining, and the
   * room has no mailbox — so wait for the join and for a peer to be in the
   * room, publish at once, wait for the send to reach the socket, and give
   * it a moment to leave. With no bus configured there is nothing to wait
   * for, and the page closes at once.
   *
   * ponytail: a heuristic with two known ceilings, both bounded by
   * CLOSE_PUBLISH_TIMEOUT_MS. "A peer" is any peer, not provably the app's
   * iframe — though the iframe joined the room when its session was
   * hydrated, so it is normally the one already there — and `settled()` says
   * the delta left this window, not that the iframe applied it. Past the
   * bound the delta is published anyway, reaching whoever is there, and a
   * peer that missed it learns of the change from the next delta or the
   * Swarm feed. Proving delivery needs a receipt from the iframe: a new bus
   * message kind, if this shows up on a real device.
   */
  async publishBeforeClose(account: SyncedAccount): Promise<void> {
    if (!busSignalingUrl()) return
    accountBusStore.join(account)
    if (publishTimer !== undefined) {
      clearTimeout(publishTimer)
      publishTimer = undefined
    }
    pending = undefined
    const deadline = Date.now() + CLOSE_PUBLISH_TIMEOUT_MS
    await withTimeout(attaching ?? Promise.resolve(), CLOSE_PUBLISH_TIMEOUT_MS, 'bus join').catch(
      () => undefined,
    )
    while ((transport?.peerCount ?? 0) === 0 && Date.now() < deadline) {
      await sleep(PEER_POLL_MS)
    }
    if (!bus) return
    publishNow(account)
    await transport?.settled()
    await sleep(CLOSE_SEND_GRACE_MS)
  },

  /** Leave the room (sign-out, account cleared, page teardown). */
  leave(): void {
    generation += 1
    if (publishTimer !== undefined) {
      clearTimeout(publishTimer)
      publishTimer = undefined
    }
    pending = undefined
    closeBus()
  },

  /**
   * Announce this account's state to its other live contexts. Debounced, and
   * a no-op for an account this tab has not joined — one room per account, so
   * publishing account B into account A's room is the cross-account leak the
   * derived topic exists to prevent.
   */
  publish(account: SyncedAccount): void {
    // Refused HERE, not at publish time: the debounce holds one account, so an
    // unjoined one accepted now evicts the joined one's pending delta and is
    // then dropped on its way out — losing a revoke rather than ignoring a
    // stranger.
    if (account.derivationKey !== joinedKey) return
    pending = account
    if (publishTimer !== undefined) clearTimeout(publishTimer)
    publishTimer = setTimeout(() => {
      publishTimer = undefined
      const account = pending
      pending = undefined
      if (account) void flush(account)
    }, PUBLISH_DEBOUNCE_MS)
  },
}
