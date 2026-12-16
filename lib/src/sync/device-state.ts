// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Per-device account-state feed (Phase 3a).
 *
 * Each device publishes its own **full current account view** to its OWN feed
 * (`swarm-id-devstate-v1:<accountId>:<deviceId>`). Because a device writes only
 * its own feed there is no shared SOC address and no cross-device write
 * contention — the `publishAccountState` merge-read-rewrite + `verifyWon` dance
 * is gone. Convergence happens at READ time: `foldAccount` merges every device's
 * latest view with the Phase 1 merge primitives.
 *
 * Device membership (the `deviceId` set) lives in the append-only device roster
 * (`device-roster.ts`), not here; account-level immutables (publicKey, createdAt,
 * partitionCount) ride this robust per-device feed so the fold reconstructs them
 * without a shared doc. Scalar account fields carry per-field LWW clocks so a
 * concurrent change to a different scalar on another device is not dropped
 * (docs/Account-State.md, "Convergence rules").
 */

import {
  Bee,
  BatchId,
  EthAddress,
  PrivateKey,
  Reference,
  Topic,
} from "@ethersphere/bee-js"
import { z } from "zod"
import {
  AccountSettingsSchemaV1,
  type AccountSettings,
  ConnectedAppSchemaV1,
  PostageStampSchemaV1,
  type AccountStateSnapshot,
  type ConnectedApp,
  type Device,
  type PostageStamp,
} from "../schemas"
import {
  portableConnectedApp,
  serializeConnectedApp,
  serializePostageStamp,
} from "../utils/storage-managers"
import { hexToUint8Array } from "../utils/hex"
import { TimeoutError } from "../utils/promise"
import { AsyncEpochFinder, BasicEpochUpdater } from "../proxy/feeds/epochs"
import { uploadData, type UploadTarget } from "../proxy/upload"
import { downloadDataWithChunkAPI } from "../proxy/download-data"
import {
  mergeAccountSettings,
  mergeConnectedApps,
  mergePostageStamps,
} from "./merge-snapshot"
import { ensureInRoster } from "./device-roster"
import type { SyncResult } from "./types"

export const DEVICE_STATE_TOPIC_PREFIX = "swarm-id-devstate-v1"

const DEVICE_STATE_VERSION = 1

export type { AccountSettings } from "../schemas"

const ClockedSchema = <T extends z.ZodTypeAny>(value: T) =>
  z.object({ value, at: z.number() })

/**
 * One device's view of the account. `connectedApps`/`postageStamps` carry their
 * Phase 1 LWW/tombstone clocks; scalars carry their own per-field `at`.
 */
export const DeviceStateSnapshotSchemaV1 = z.object({
  version: z.literal(DEVICE_STATE_VERSION),
  accountId: z.string().length(40),
  deviceId: z.string(),
  timestamp: z.number(),
  connectedApps: z.array(ConnectedAppSchemaV1),
  postageStamps: z.array(PostageStampSchemaV1),
  accountName: ClockedSchema(z.string()),
  defaultPostageStampBatchID: ClockedSchema(z.string().length(64).optional()),
  // The account's own schema, not a mirror, so every settings field (the
  // sharing switches and their clocks included) reaches the feed.
  settings: ClockedSchema(AccountSettingsSchemaV1.optional()),
  // A feed without it has never carried a deletion; clock 0 loses to any verdict.
  deleted: ClockedSchema(z.boolean()).default({ value: false, at: 0 }),
  // Account-level immutables — carried on the robust per-device feed (not the
  // roster), so the fold reconstructs them without a shared doc. Identical
  // across devices.
  accountPublicKey: z.string(),
  accountCreatedAt: z.number(),
  partitionCount: z.number().int().min(1).default(1),
})

export type DeviceStateSnapshot = z.infer<typeof DeviceStateSnapshotSchemaV1>

/** The per-device view a device contributes (mutable collections/scalars + account immutables). */
export interface DeviceStateView {
  connectedApps: ConnectedApp[]
  postageStamps: PostageStamp[]
  accountName: { value: string; at: number }
  defaultPostageStampBatchID: { value: string | undefined; at: number }
  settings: { value: AccountSettings | undefined; at: number }
  deleted: { value: boolean; at: number }
  accountPublicKey: string
  accountCreatedAt: number
  partitionCount: number
}

/** Folded account state — the shape `applyRefreshed` / the proxy consume. */
export interface FoldedAccount {
  devices: Device[]
  connectedApps: ConnectedApp[]
  postageStamps: PostageStamp[]
  accountName: string
  defaultPostageStampBatchID: BatchId | undefined
  settings: AccountSettings | undefined
  // Per-field LWW clock of each scalar's winning value, so refresh/restore can
  // apply it by LWW against the local clock.
  accountNameAt: number
  defaultStampAt: number
  settingsAt: number
  /** Whether the account was deleted, and the clock of that verdict. */
  deleted: boolean
  deletedAt: number
  createdAt: number
  publicKey: string
  partitionCount: number
}

/**
 * Build this device's `DeviceStateView` from the local account snapshot — the
 * single derivation shared by both publish paths (`sync-account` and the proxy).
 *
 * Each scalar carries its own per-field LWW clock. A field that was never
 * explicitly edited (no `*At` clock on the snapshot) falls back to the account's
 * STABLE `createdAt` — NEVER a fresh `Date.now()`. Re-stamping an unchanged
 * name / default-stamp / settings with a new timestamp on every publish would
 * let a device that never touched the field clobber a peer's genuine concurrent
 * edit under per-field LWW (docs/Account-State.md, "Convergence rules").
 * `createdAt` is identical across devices and
 * predates every edit, so any real change always wins.
 */
export function accountStateToDeviceView(
  snapshot: AccountStateSnapshot,
): DeviceStateView {
  const m = snapshot.metadata
  const stableAt = m.createdAt
  return {
    connectedApps: snapshot.connectedApps,
    postageStamps: snapshot.postageStamps,
    accountName: { value: m.accountName, at: m.accountNameAt ?? stableAt },
    defaultPostageStampBatchID: {
      value: m.defaultPostageStampBatchID,
      at: m.defaultStampAt ?? stableAt,
    },
    settings: { value: m.settings, at: m.settingsAt ?? stableAt },
    deleted: { value: m.deleted ?? false, at: m.deletedAt ?? stableAt },
    accountPublicKey: m.publicKey,
    accountCreatedAt: m.createdAt,
    partitionCount: m.partitionCount ?? 1,
  }
}

export function deviceStateTopic(accountId: string, deviceId: string): Topic {
  return Topic.fromString(
    `${DEVICE_STATE_TOPIC_PREFIX}:${accountId}:${deviceId}`,
  )
}

export function serializeDeviceState(
  accountId: string,
  deviceId: string,
  view: DeviceStateView,
): Record<string, unknown> {
  return {
    version: DEVICE_STATE_VERSION,
    accountId,
    deviceId,
    timestamp: Date.now(),
    // Session material stays on the device (`portableConnectedApp`).
    connectedApps: view.connectedApps.map((app) =>
      portableConnectedApp(serializeConnectedApp(app)),
    ),
    postageStamps: view.postageStamps.map(serializePostageStamp),
    accountName: view.accountName,
    defaultPostageStampBatchID: view.defaultPostageStampBatchID,
    settings: view.settings,
    deleted: view.deleted,
    accountPublicKey: view.accountPublicKey,
    accountCreatedAt: view.accountCreatedAt,
    partitionCount: view.partitionCount,
  }
}

export function deserializeDeviceState(data: Uint8Array): DeviceStateSnapshot {
  const json = JSON.parse(new TextDecoder().decode(data))
  return DeviceStateSnapshotSchemaV1.parse(json)
}

interface WriteDeviceStateOptions {
  accountId: string
  deviceId: string
  accountKey: PrivateKey
  encryptionKey: string
  view: DeviceStateView
  target: UploadTarget
}

/** How long a device-state write waits for its feed's lock. */
export const DEVICE_STATE_LOCK_WAIT_MS = 30_000

/**
 * Run `op` under a Web Lock named after this device's feed (#1113). One device
 * writes its feed from several contexts, such as the identity UI and a
 * same-site app's proxy, each under its own batch's lock
 * (`withBatchWriteLock`). Without this, two of them read the same newest
 * update and write the same next epoch. A device id lives in one storage
 * partition, and so do Web Locks, so every context that can write the feed
 * takes the same lock. Where Web Locks are unavailable (Node), `op` runs as is.
 *
 * The wait is bounded: a context stalled on its own drive must not stop the
 * device's other contexts for good. The write fails before it uploads
 * anything, and nothing retries it on a timer: the device's next publish
 * carries its state. The holder keeps the lock, since its write may still
 * land.
 */
async function withDeviceStateFeedLock<T>(
  accountId: string,
  deviceId: string,
  op: () => Promise<T>,
): Promise<T> {
  if (typeof navigator === "undefined" || !navigator.locks) return op()
  const giveUp = new AbortController()
  const timer = setTimeout(() => giveUp.abort(), DEVICE_STATE_LOCK_WAIT_MS)
  let ran = false
  try {
    return await navigator.locks.request(
      `swarm-devstate-${accountId}-${deviceId}`,
      { mode: "exclusive", signal: giveUp.signal },
      () => {
        ran = true
        clearTimeout(timer)
        return op()
      },
    )
  } catch (error) {
    // Only a wait that ended unanswered is a timeout. Once granted, `op`
    // ran, and its own failure is the one to report.
    if (ran || !giveUp.signal.aborted) throw error
    throw new TimeoutError(
      `the device-state feed of ${deviceId} stayed busy for ${DEVICE_STATE_LOCK_WAIT_MS} ms`,
    )
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Write this device's view to its own feed. No merge / no verifyWon — the feed
 * is this device's alone, and its contexts take turns on it
 * (`withDeviceStateFeedLock`). Runs inside the caller's
 * `BatchWriteCoordinator.withWrite` (partition lease + the batch's Web Lock
 * already held), which supplies `target`.
 *
 * Two layers, both encrypted (GHSA-6fh9-7572-rmf9): the view under a fresh
 * random key, and the feed update — which carries the view's reference, and
 * with it that key — under the account's `encryptionKey`. The reference never
 * reaches Swarm in the clear.
 */
export function writeDeviceState(
  opts: WriteDeviceStateOptions,
): Promise<{ reference: string; chunkAddresses: Uint8Array[] }> {
  return withDeviceStateFeedLock(opts.accountId, opts.deviceId, () =>
    writeDeviceStateLocked(opts),
  )
}

async function writeDeviceStateLocked(
  opts: WriteDeviceStateOptions,
): Promise<{ reference: string; chunkAddresses: Uint8Array[] }> {
  const topic = deviceStateTopic(opts.accountId, opts.deviceId)
  const json = serializeDeviceState(opts.accountId, opts.deviceId, opts.view)
  const bytes = new TextEncoder().encode(JSON.stringify(json))
  const uploadResult = await uploadData(opts.target, bytes, {
    encryptionKey: true,
  })
  const chunkAddresses = uploadResult.chunkAddresses ?? []
  const refBytes = new Reference(uploadResult.reference).toUint8Array()
  const updater = new BasicEpochUpdater(topic, opts.accountKey)
  const updateResult = await updater.update(
    BigInt(Math.floor(Date.now() / 1000)),
    refBytes,
    opts.target,
    hexToUint8Array(opts.encryptionKey),
  )
  chunkAddresses.push(updateResult.socAddress)
  return { reference: uploadResult.reference, chunkAddresses }
}

/**
 * Write this device's view AND ensure it's in the append-only device roster. The
 * single write entry point for both `sync-account` (UI-triggered) and the proxy
 * (publish-on-acquire). `ensureInRoster` appends only when this device is absent
 * or its removed-state changed — keeping the roster a rare, clobber-free write.
 */
export async function publishDeviceState(opts: {
  bee: Bee
  accountId: string
  device: Device
  accountKey: PrivateKey
  owner: EthAddress
  encryptionKey: string
  view: DeviceStateView
  target: UploadTarget
  /** The account names no device but this one (`ensureInRoster`). */
  alone?: boolean
  /** Per-chunk utilisation hook. */
  onChunksUploaded?: (chunkAddresses: Uint8Array[]) => Promise<void>
}): Promise<SyncResult> {
  const written = await writeDeviceState({
    accountId: opts.accountId,
    deviceId: opts.device.deviceId,
    accountKey: opts.accountKey,
    encryptionKey: opts.encryptionKey,
    view: opts.view,
    target: opts.target,
  })

  if (opts.onChunksUploaded && written.chunkAddresses.length > 0) {
    // Don't fail the write if utilisation tracking throws.
    await opts.onChunksUploaded(written.chunkAddresses).catch((err) => {
      console.error("[publishDeviceState] utilisation hook failed:", err)
    })
  }

  const inRoster = await ensureInRoster({
    bee: opts.bee,
    accountKey: opts.accountKey,
    owner: opts.owner,
    encryptionKey: opts.encryptionKey,
    accountId: opts.accountId,
    device: opts.device,
    target: opts.target,
    alone: opts.alone,
  })

  const base = {
    reference: written.reference,
    timestamp: BigInt(Math.floor(Date.now() / 1000)),
    chunkAddresses: written.chunkAddresses,
  }
  if (!inRoster) {
    const warning = `roster membership unconfirmed for ${opts.accountId}: the scan was inconclusive, so the append was skipped`
    console.warn(`[publishDeviceState] ${warning}`)
    return { status: "partial", warning, ...base }
  }
  return { status: "success", ...base }
}

/**
 * Read a device's latest view, or `undefined` when its feed is empty/unreachable.
 */
export async function readLatestDeviceState(opts: {
  bee: Bee
  accountId: string
  deviceId: string
  owner: EthAddress
  encryptionKey: string
}): Promise<DeviceStateSnapshot | undefined> {
  const topic = deviceStateTopic(opts.accountId, opts.deviceId)
  const finder = new AsyncEpochFinder(
    opts.bee,
    topic,
    opts.owner,
    hexToUint8Array(opts.encryptionKey),
  )
  const refBytes = await finder.findAt(BigInt(Math.floor(Date.now() / 1000)))
  if (!refBytes) return undefined
  const data = await downloadDataWithChunkAPI(
    opts.bee,
    new Reference(refBytes).toHex(),
  )
  return deserializeDeviceState(data)
}

function pickLatest<T extends { at: number }>(a: T, b: T): T {
  // Ties favour the later-processed entry (b), matching the merge primitives'
  // "remote then local" ordering; timestamps differ in practice.
  return b.at >= a.at ? b : a
}

/**
 * Merge every device's latest view into one account state, reusing the Phase 1
 * primitives for the collections and per-field LWW for the scalars. The device
 * set (`rosterDevices`) comes from the append-only roster (discovery); account
 * immutables come from any device view (identical across devices).
 *
 * Equivalent by construction to today's `mergeSnapshotWithRemote` over the same
 * data (see the differential test) — convergence and deletion semantics are
 * unchanged from Phase 1.
 */
export function foldAccount(
  views: DeviceStateSnapshot[],
  rosterDevices: Device[],
): FoldedAccount {
  // Non-empty `views` is a precondition: account immutables (publicKey below)
  // are read from `views[0]`. The sole caller guards this, but assert it here so
  // a future caller gets a clear error rather than a bare `views[0]` TypeError.
  if (views.length === 0) {
    throw new Error("foldAccount requires at least one device-state view")
  }
  let connectedApps: ConnectedApp[] = []
  let postageStamps: PostageStamp[] = []
  let accountName = { value: "", at: 0 }
  let defaultBatch: { value?: string; at: number } = { at: 0 }
  let settings: { value: AccountSettings | undefined; at: number } = {
    value: undefined,
    at: 0,
  }
  let deleted = { value: false, at: 0 }

  // An account immutable, from any view that defines it — NOT just views[0],
  // whose feed could be older/partial and omit it (it defaults to 1, which
  // would silently disable partitioning for a multi-partition account).
  const partitionCount =
    views.find((v) => v.partitionCount > 1)?.partitionCount ??
    views[0].partitionCount

  for (const v of views) {
    connectedApps = mergeConnectedApps(connectedApps, v.connectedApps)
    postageStamps = mergePostageStamps(
      postageStamps,
      v.postageStamps,
      partitionCount,
    )
    accountName = pickLatest(accountName, v.accountName)
    defaultBatch = pickLatest(defaultBatch, v.defaultPostageStampBatchID)
    // The switches inside ride their own clocks (#885).
    settings = mergeAccountSettings(settings, v.settings)
    deleted = pickLatest(deleted, v.deleted)
  }

  // Fall back to the roster (min createdAt) so a fold with reachable roster
  // but no readable device feed still has createdAt. publicKey is carried on
  // every view (callers pass a non-empty `views`), so `views[0]` always has it.
  const meta = views[0]
  const createdAt =
    meta?.accountCreatedAt ??
    rosterDevices.reduce(
      (min, d) => Math.min(min, d.createdAt),
      Number.MAX_SAFE_INTEGER,
    )
  const publicKey = views[0].accountPublicKey

  return {
    devices: rosterDevices,
    connectedApps,
    postageStamps,
    accountName: accountName.value,
    defaultPostageStampBatchID: defaultBatch.value
      ? new BatchId(defaultBatch.value)
      : undefined,
    settings: settings.value,
    accountNameAt: accountName.at,
    defaultStampAt: defaultBatch.at,
    settingsAt: settings.at,
    deleted: deleted.value,
    deletedAt: deleted.at,
    createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
    publicKey,
    // No per-field clock needed: partitionCount is a fixed constant
    // (PARTITION_COUNT, set once at account creation), identical across devices.
    partitionCount,
  }
}
