// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { type Bee, PrivateKey } from "@ethersphere/bee-js"
import type { PostageStamp, SyncedAccount } from "../schemas"
import type { UtilizationStoreDB } from "../storage/utilization-store"
import {
  PARTITION_COUNT,
  calculateUtilization,
  loadUtilizationState,
} from "../utils/batch-utilization"
import { hexToUint8Array } from "../utils/hex"
import {
  BACKUP_KEY_LABEL,
  deriveSecret,
  deriveSwarmEncryptionKey,
} from "../utils/key-derivation"
import { withTimeout } from "../utils/promise"
import type { StatePointer } from "./partition-state"
import {
  PUBLISHED_COUNTER_READ_TIMEOUT_MS,
  readPublishedCounter,
  type PublishedCounter,
} from "./published-counter"

/** The newest entry of a lane, as its holder announced it (`lane-seq`) */
export interface LaneEntry {
  partition: number
  pointer: StatePointer
}

/**
 * What to read besides the counters saved in this browser, where apps keep
 * theirs apart: the newest entry of every lane, which has to be looked for;
 * one announced entry; or nothing.
 */
export type DriveUsageSource = "everywhere" | "saved" | LaneEntry

/** How full a drive is, from 0 to 1 at the depth of `stamp`. */
export type DriveUsageReader = (
  account: SyncedAccount,
  stamp: PostageStamp,
  source: DriveUsageSource,
) => Promise<number>

export interface DriveUsageReaderOptions {
  bee: () => Bee
  utilizationStore: UtilizationStoreDB
  /**
   * Whether apps in this browser keep their storage apart from this page's
   * (Safari). Their uploads then leave no counters here, so a drive's used
   * share is also read from what its lanes published (#1215). Looking for
   * what a lane published last takes seconds on a real network: no other
   * browser pays for it.
   */
  appsHaveOwnStorage: () => boolean
}

/**
 * A reader of how full a drive is: its fullest bucket, by the counters saved
 * in this browser and, where apps' are not among them, by the published ones.
 */
export function createDriveUsageReader({
  bee,
  utilizationStore,
  appsHaveOwnStorage,
}: DriveUsageReaderOptions): DriveUsageReader {
  /** Each lane's published counter as it was last read, per batch */
  const published = new Map<string, (PublishedCounter | undefined)[]>()

  async function savedCounters({
    batchID,
    depth,
  }: PostageStamp): Promise<Uint32Array[]> {
    try {
      const { dataCounters } = await loadUtilizationState(batchID, depth, {
        cache: utilizationStore,
      })
      return [dataCounters]
    } catch (error) {
      console.warn("[DriveUsage] Saved counters not read:", error)
      return []
    }
  }

  async function publishedCounters(
    account: SyncedAccount,
    { batchID }: PostageStamp,
    source: Exclude<DriveUsageSource, "saved">,
  ): Promise<Uint32Array[]> {
    const encryptionKey = await deriveSwarmEncryptionKey(account.derivationKey)
    const backupSigner = new PrivateKey(
      await deriveSecret(encryptionKey, BACKUP_KEY_LABEL),
    )
    const lanes = published.get(batchID.toHex()) ?? []
    published.set(batchID.toHex(), lanes)
    const entry = source === "everywhere" ? undefined : source
    const partitions = entry
      ? [entry.partition]
      : Array.from({ length: PARTITION_COUNT }, (_, partition) => partition)

    await Promise.all(
      partitions.map(async (partition) => {
        try {
          const read = await withTimeout(
            readPublishedCounter(
              {
                bee: bee(),
                backupSigner,
                swarmEncryptionKey: hexToUint8Array(encryptionKey),
                batchId: batchID,
                partition,
                newest: entry?.pointer,
              },
              lanes[partition],
            ),
            PUBLISHED_COUNTER_READ_TIMEOUT_MS,
            "Reading how full the drive is timed out.",
          )
          // A node reports an entry absent at times, and published counters
          // only grow: a read that found less keeps what was read before.
          const keptSeq = lanes[partition]?.pointer?.seq ?? 0
          if (read && (read.pointer?.seq ?? 0) >= keptSeq) {
            lanes[partition] = read
          }
        } catch (error) {
          console.warn(
            `[DriveUsage] Lane ${partition}'s published counter not read:`,
            error,
          )
        }
      }),
    )
    return lanes.flatMap((lane) => (lane ? [lane.dataCounters] : []))
  }

  return async (account, stamp, source) => {
    const counters = await Promise.all([
      savedCounters(stamp),
      source !== "saved" && appsHaveOwnStorage()
        ? publishedCounters(account, stamp, source)
        : [],
    ])
    return Math.max(
      0,
      ...counters
        .flat()
        .map((dataCounters) => calculateUtilization(dataCounters, stamp.depth)),
    )
  }
}
