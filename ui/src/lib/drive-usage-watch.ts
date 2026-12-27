// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * Keeps how full each drive is shown up to date while the site is open: apps
 * fill drives from their own iframes, and none of them writes the figure to
 * the account record.
 */
import type { DriveUsageReader, DriveUsageSource } from '@snaha/swarm-id/internal'

import type { DriveLaneEntry } from '$lib/stores/account-bus'
import type { Account } from '$lib/stores/accounts.svelte'

/**
 * When to look for published entries a second time. A Bee node that was asked
 * for an entry before it was written goes on reporting it absent for a minute
 * (`docs/decisions.md`, 2026-12-11), so a page opened right after an upload
 * can miss it.
 */
export const SECOND_LOOK_MS = 75_000

type WatchedAccount = Pick<Account, 'stamps' | 'toSyncedRecord' | 'updateStampUtilization'>

/** What says that a drive was written to. Each returns the way to stop. */
export interface DriveUsageSignals {
  /** The counters of a batch were saved in this browser. */
  onSaved(handler: (batchId: string) => void): () => void
  /** A lane's holder published an entry. */
  onLaneEntry(handler: (entry: DriveLaneEntry) => void): () => void
  /**
   * Whether apps in this browser keep their storage apart, so that the entries
   * are all that tells of their uploads (`createDriveUsageReader`).
   */
  appsHaveOwnStorage(): boolean
}

const keyOf = (source: DriveUsageSource) => (typeof source === 'string' ? source : source.partition)
const seqOf = (source: DriveUsageSource) => (typeof source === 'string' ? 0 : source.pointer.seq)

/**
 * Read how full every live drive of `account()` is now, and again each time
 * one is written to. Returns a stop function.
 */
export function watchDriveUsage(
  account: () => WatchedAccount | undefined,
  read: DriveUsageReader,
  signals: DriveUsageSignals,
): () => void {
  let stopped = false
  /**
   * The reads each drive waits for, one per kind and one per lane with a newer
   * entry (`keyOf`).
   */
  const waiting = new Map<string, Map<string | number, DriveUsageSource>>()
  const running = new Map<string, Promise<void>>()

  async function readDrive(batchId: string, source: DriveUsageSource): Promise<void> {
    const target = account()
    const stamp = target?.stamps.find(({ batchID }) => batchID.toHex() === batchId)
    if (!target || !stamp) return
    try {
      const utilization = await read(target.toSyncedRecord(), stamp, source)
      if (stopped) return
      account()?.updateStampUtilization(stamp.batchID, utilization, stamp.depth)
    } catch (error) {
      console.warn(`[DriveUsage] Drive ${batchId} not read:`, error)
    }
  }

  async function drain(batchId: string): Promise<void> {
    const reads = waiting.get(batchId)
    for (const [key, source] of reads ?? []) {
      if (stopped) break
      // Taken off first: a signal during the read asks for one more.
      reads?.delete(key)
      await readDrive(batchId, source)
    }
    waiting.delete(batchId)
    running.delete(batchId)
  }

  /** Read the drive once more, after the read of it under way if there is one. */
  function request(batchId: string, source: DriveUsageSource): Promise<void> {
    const reads = waiting.get(batchId) ?? new Map<string | number, DriveUsageSource>()
    waiting.set(batchId, reads)
    const known = reads.get(keyOf(source))
    if (!known || seqOf(source) > seqOf(known)) reads.set(keyOf(source), source)
    const current = running.get(batchId)
    if (current) return current
    const run = drain(batchId)
    running.set(batchId, run)
    return run
  }

  async function readAll(): Promise<void> {
    for (const { batchID } of account()?.stamps ?? []) {
      if (stopped) return
      await request(batchID.toHex(), 'everywhere')
    }
  }

  const stops = [
    signals.onSaved((batchId) => void request(batchId, 'saved')),
    signals.onLaneEntry(({ batchId, ...entry }) => {
      if (signals.appsHaveOwnStorage()) void request(batchId, entry)
    }),
  ]
  void readAll()
  const secondLook = setTimeout(() => {
    if (signals.appsHaveOwnStorage()) void readAll()
  }, SECOND_LOOK_MS)

  return () => {
    stopped = true
    clearTimeout(secondLook)
    for (const stop of stops) stop()
  }
}
