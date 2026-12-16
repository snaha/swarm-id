// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Batch Utilization Tracking for Swarm Storage
 *
 * Tracks slot usage for mutable postage batches. Each of the 65,536 buckets
 * has a uint32 in-memory counter (`dataCounters[bucket]`): the number of data
 * slots used on this context's lane, the `j` in
 * `slot = partitionCount + partition + partitionCount·j`. The first
 * `partitionCount` slots of every bucket are reserved, one per partition, for
 * that partition's published state (its chunks and its state-pointer SOC).
 */

import type { StatePointer } from "../sync/partition-state"
import {
  type Stamper,
  BatchId,
  PrivateKey,
  type EnvelopeWithBatchId,
} from "@ethersphere/bee-js"
import type { ContentAddressedChunk } from "../chunk"
import { stamp as stampAtSlot } from "@ethersphere/core-sdk"
import type { UtilizationStoreDB } from "../storage/utilization-store"
import { uint8ArrayToHex } from "./hex"

// ============================================================================
// Errors
// ============================================================================

/**
 * Thrown by `UtilizationAwareStamper.stamp()` when the partition lease was
 * invalidated (peer took over the partition) between binding and stamping.
 * Callers should surface this as "your partition was reclaimed" — the
 * upload cannot complete and any in-flight chunks would silently overwrite
 * the peer's data if stamped anyway.
 */
export class PartitionLeaseLostError extends Error {
  constructor(message = "Partition lease was reclaimed by another device.") {
    super(message)
    this.name = "PartitionLeaseLostError"
  }
}

// ============================================================================
// Constants
// ============================================================================

/** Number of buckets in a postage batch (2^16) */
export const NUM_BUCKETS = 65536

/** Bucket depth parameter (determines bucket count) */
export const BUCKET_DEPTH = 16

/**
 * Number of partitions the per-bucket slot space is divided into for
 * multi-device sharing of a single postage batch. With K=2, partition 0
 * uses data slots `{DATA_COUNTER_START + 0, DATA_COUNTER_START + 2, …}` and
 * partition 1 uses `{DATA_COUNTER_START + 1, DATA_COUNTER_START + 3, …}`.
 * See docs/Postage-Batch-Partitioning.md.
 */
export const PARTITION_COUNT = 2

/** First data slot index; reserved slots `[0, PARTITION_COUNT)` precede it. */
export const DATA_COUNTER_START = PARTITION_COUNT

/** Size of each chunk in bytes */
export const CHUNK_SIZE = 4096

/** uint32 serialization size in bytes */
const COUNTER_BYTES_UINT32 = 4

/**
 * How the counters are laid out in the local cache: rows of CHUNK_SIZE bytes,
 * one uint32 per bucket. The same for every batch, so a batch that changes
 * depth (a dilute, #463) keeps the rows it has.
 */
export interface ChunkLayout {
  /** Number of buckets packed into a single CHUNK_SIZE-byte chunk */
  bucketsPerChunk: number
  /** Total number of utilization chunks for one batch */
  numUtilizationChunks: number
}

const BUCKETS_PER_CHUNK = CHUNK_SIZE / COUNTER_BYTES_UINT32

export function getChunkLayout(): ChunkLayout {
  return {
    bucketsPerChunk: BUCKETS_PER_CHUNK,
    numUtilizationChunks: NUM_BUCKETS / BUCKETS_PER_CHUNK,
  }
}

// ============================================================================
// Types
// ============================================================================

/**
 * Utilization state for a postage batch
 *
 * The counters are cached in IndexedDB as 64 rows of uint32 ({@link getChunkLayout}).
 */
export interface BatchUtilizationState {
  /** Batch ID this state belongs to */
  batchId: BatchId

  /** Batch depth */
  batchDepth: number

  /**
   * Per-partition local counter (65,536 entries) — the 0-based `j` in
   * `slot = partitionCount + partition + partitionCount·j` for the partition
   * this state represents (partition 0 in single-device mode). This is the
   * single counter of record: slot selection, persistence, reporting, and
   * cross-device handoff all derive from it.
   */
  dataCounters: Uint32Array // [65536]
}

// ============================================================================
// Bucket Mapping
// ============================================================================

/**
 * Calculate which bucket a chunk belongs to based on its address.
 * Uses the first 2 bytes of the chunk address as a big-endian uint16.
 *
 * This matches bee-js Stamper implementation.
 *
 * @param chunkAddress - The chunk's content address (32 bytes)
 * @returns Bucket index (0-65535)
 */
export function toBucket(chunkAddress: Uint8Array): number {
  if (chunkAddress.length < 2) {
    throw new Error("Chunk address must be at least 2 bytes")
  }

  // First 2 bytes as big-endian uint16
  return (chunkAddress[0] << 8) | chunkAddress[1]
}

// ============================================================================
// Chunk Mapping for Swarm Storage
// ============================================================================

/**
 * Calculate which utilization chunk a bucket belongs to.
 *
 * @param bucketIndex - Bucket index (0-65535)
 * @returns Chunk index
 */
export function getChunkIndexForBucket(bucketIndex: number): number {
  if (bucketIndex < 0 || bucketIndex >= NUM_BUCKETS) {
    throw new Error(
      `Invalid bucket index: ${bucketIndex} (must be 0-${NUM_BUCKETS - 1})`,
    )
  }
  const { bucketsPerChunk } = getChunkLayout()
  return Math.floor(bucketIndex / bucketsPerChunk)
}

/**
 * Extract a CHUNK_SIZE-byte chunk from the dataCounters array.
 *
 * @param dataCounters - Full array of 65,536 counters (kept as Uint32Array
 *   in memory regardless of serialization size)
 * @param chunkIndex - Index of chunk to extract
 * @returns CHUNK_SIZE byte Uint8Array containing serialized counters
 */
export function extractChunk(
  dataCounters: Uint32Array,
  chunkIndex: number,
): Uint8Array {
  const { bucketsPerChunk, numUtilizationChunks } = getChunkLayout()

  if (chunkIndex < 0 || chunkIndex >= numUtilizationChunks) {
    throw new Error(
      `Invalid chunk index: ${chunkIndex} (must be 0-${numUtilizationChunks - 1})`,
    )
  }

  const startBucket = chunkIndex * bucketsPerChunk
  const endBucket = startBucket + bucketsPerChunk
  const chunkCounters = dataCounters.slice(startBucket, endBucket)

  return serializeUint32Array(chunkCounters)
}

/**
 * Merge a CHUNK_SIZE-byte chunk back into the dataCounters array.
 *
 * @param dataCounters - Full array of 65,536 counters (modified in place)
 * @param chunkIndex - Index of chunk to merge
 * @param chunkData - CHUNK_SIZE byte Uint8Array containing serialized counters
 */
export function mergeChunk(
  dataCounters: Uint32Array,
  chunkIndex: number,
  chunkData: Uint8Array,
): void {
  const { bucketsPerChunk, numUtilizationChunks } = getChunkLayout()

  if (chunkIndex < 0 || chunkIndex >= numUtilizationChunks) {
    throw new Error(
      `Invalid chunk index: ${chunkIndex} (must be 0-${numUtilizationChunks - 1})`,
    )
  }

  if (chunkData.length !== CHUNK_SIZE) {
    throw new Error(
      `Invalid chunk data length: ${chunkData.length} (expected ${CHUNK_SIZE})`,
    )
  }

  const chunkCounters = deserializeUint32Array(chunkData)

  if (chunkCounters.length !== bucketsPerChunk) {
    throw new Error(
      `Invalid chunk counters length: ${chunkCounters.length} (expected ${bucketsPerChunk})`,
    )
  }

  const startBucket = chunkIndex * bucketsPerChunk
  dataCounters.set(chunkCounters, startBucket)
}

// ============================================================================
// Serialization
// ============================================================================

/**
 * Serialize Uint32Array to bytes (little-endian)
 */
export function serializeUint32Array(arr: Uint32Array): Uint8Array {
  const buffer = new ArrayBuffer(arr.length * 4)
  const view = new DataView(buffer)

  for (let i = 0; i < arr.length; i++) {
    view.setUint32(i * 4, arr[i], true) // true = little-endian
  }

  return new Uint8Array(buffer)
}

/**
 * Deserialize bytes to Uint32Array (little-endian)
 */
export function deserializeUint32Array(bytes: Uint8Array): Uint32Array {
  if (bytes.length % 4 !== 0) {
    throw new Error("Byte array length must be a multiple of 4")
  }

  const arr = new Uint32Array(bytes.length / 4)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  for (let i = 0; i < arr.length; i++) {
    arr[i] = view.getUint32(i * 4, true) // true = little-endian
  }

  return arr
}

// ============================================================================
// Utilization State Management
// ============================================================================

/**
 * A batch's counters before anything is written: every bucket at 0.
 */
export function initializeBatchUtilization(
  batchId: BatchId,
  batchDepth: number,
): BatchUtilizationState {
  // Per-partition local counter `j`, 0-based. Slot = partitionCount +
  // partition + partitionCount·j, so j=0 maps to the first data slot above
  // the reserved range; no headroom offset is baked into the counter itself.
  return { batchId, batchDepth, dataCounters: new Uint32Array(NUM_BUCKETS) }
}

/**
 * Calculate max slots per bucket based on batch depth
 */
export function calculateMaxSlotsPerBucket(batchDepth: number): number {
  return Math.pow(2, batchDepth - BUCKET_DEPTH)
}

/**
 * Physical slot index for partition `partition`'s `j`-th data chunk in a
 * bucket: `partitionCount + partition + partitionCount·j`. The first
 * `partitionCount` slots `[0, partitionCount)` are reserved (one per
 * partition, index = partition) for that partition's counter and
 * state-pointer chunks, so data starts at `partitionCount` and the partitions' data lanes
 * interleave without ever colliding. Legacy single-device is `partitionCount
 * = 1, partition = 0` (reserved slot 0, data from slot 1).
 * See docs/Postage-Batch-Partitioning.md.
 */
export function dataSlot(
  partition: number,
  j: number,
  partitionCount: number,
): number {
  return partitionCount + partition + partitionCount * j
}

/**
 * Number of data chunks a single partition may write into one bucket, i.e.
 * the count of distinct `j` values: `floor(slotsPerBucket / partitionCount)
 * - 1` (the `-1` is the partition's reserved slot). Each partition's data
 * lane is independent, so this is the per-partition per-bucket capacity.
 */
export function partitionCapacity(
  batchDepth: number,
  partitionCount: number,
): number {
  const slotsPerBucket = calculateMaxSlotsPerBucket(batchDepth)
  return Math.floor(slotsPerBucket / partitionCount) - 1
}

/**
 * Fewest data chunks a partition's bucket lane must hold for a batch to be
 * worth buying. At 1 the first chunk written to a bucket already fills that
 * lane, so the batch reports 100% used while effectively empty (#538); at 3
 * some bucket fills after ~1 MB of uniformly placed chunks, a drive too small
 * to be worth its purchase (#566). 7 (depth 20) holds ~66 MB.
 */
export const MIN_USABLE_PARTITION_CAPACITY = 4

/**
 * Smallest batch depth with a usable data lane: the first depth whose
 * {@link partitionCapacity} reaches {@link MIN_USABLE_PARTITION_CAPACITY}.
 * Searched rather than written out, so it follows BUCKET_DEPTH,
 * PARTITION_COUNT and the reserved-slot term; capacity doubles with every
 * depth, so the search terminates. With BUCKET_DEPTH 16 and PARTITION_COUNT 2
 * it is 20 — depth 17 has no data slot at all, 18 exactly one, 19 three.
 */
export const MIN_USABLE_BATCH_DEPTH = ((): number => {
  let batchDepth = BUCKET_DEPTH
  while (
    partitionCapacity(batchDepth, PARTITION_COUNT) <
    MIN_USABLE_PARTITION_CAPACITY
  ) {
    batchDepth += 1
  }
  return batchDepth
})()

// ============================================================================
// Local cache
// ============================================================================

/**
 * Load a batch's counters from the local cache; a row it does not hold reads
 * as zeros. The published counter is resumed from the partition state
 * (`sync/partition-state.ts`), not here.
 */
export async function loadUtilizationState(
  batchId: BatchId,
  batchDepth: number,
  { cache }: { cache: UtilizationStoreDB },
): Promise<BatchUtilizationState> {
  const state = initializeBatchUtilization(batchId, batchDepth)
  for (const row of await cache.getAllChunks(batchId.toHex())) {
    mergeChunk(state.dataCounters, row.chunkIndex, row.data)
  }
  return state
}

// ============================================================================
// High-level API
// ============================================================================

/**
 * The cached counters of a batch with `dataChunks` counted on top. Nothing is
 * stored.
 */
export async function updateAfterWrite(
  batchId: BatchId,
  dataChunks: ContentAddressedChunk[],
  batchDepth: number,
  options: { cache: UtilizationStoreDB },
): Promise<BatchUtilizationState> {
  const state = await loadUtilizationState(batchId, batchDepth, options)
  // The counter is the per-partition `j`, so a bucket is full at the lane's
  // capacity, not at the raw slots per bucket (#416).
  const capacity = partitionCapacity(batchDepth, PARTITION_COUNT)
  for (const chunk of dataChunks) {
    const bucket = toBucket(chunk.address.toUint8Array())
    const slot = state.dataCounters[bucket]
    if (slot >= capacity) {
      throw new Error(`Bucket ${bucket} is full (slot ${slot})`)
    }
    state.dataCounters[bucket]++
  }
  return state
}

/**
 * Calculate current utilization fraction for a batch
 *
 * @param state - Current utilization state
 * @param batchDepth - Batch depth parameter
 * @returns Utilization as decimal fraction (0-1)
 */
export function calculateUtilization(
  state: BatchUtilizationState,
  batchDepth: number,
  partitionCount: number = PARTITION_COUNT,
): number {
  // dataCounters holds the per-partition 0-based `j`. A partition is full
  // when `j` reaches its per-partition capacity, so fill is measured against
  // that, not the raw slot count.
  const capacity = partitionCapacity(batchDepth, partitionCount)
  // `dataCounters` has NUM_BUCKETS (65,536) entries — spreading it into
  // Math.max(...) would blow the argument-count limit, so scan with a loop.
  let maxBucketUsage = 0
  for (const count of state.dataCounters) {
    if (count > maxBucketUsage) maxBucketUsage = count
  }

  // Utilization is based on the fullest bucket within the partition's lane.
  return capacity <= 0 ? 1 : Math.min(1, maxBucketUsage / capacity)
}

// ============================================================================
// Utilization-Aware Stamper (Wrapper with Auto-Tracking)
// ============================================================================

/**
 * Decides which slot of its bucket a chunk is stamped at. Assigning a slot
 * spends it, so a stamp has exactly one assigner however many things can sign.
 */
export interface SlotAssigner {
  readonly batchId: BatchId
  assignSlot(chunkAddress: Uint8Array): number
}

/**
 * Stamper that owns slot assignment for a postage batch
 *
 * - Loads the per-bucket counters from cached utilization data on creation
 * - `assignSlot()` decides where a chunk's stamp goes: a reserved slot for the
 *   state-pointer SOC and the state chunks, otherwise the next slot of this
 *   context's lane, behind the lease fence
 * - `stamp()` is `assignSlot()` plus core-sdk's stateless signing. Anything
 *   that signs elsewhere (`StampWorkerPool`) takes its slot from `assignSlot()`
 *   too, so there is one slot owner whoever signs
 * - Provides a flush() method to persist updates back to cache
 */
export class UtilizationAwareStamper implements Stamper, SlotAssigner {
  private utilizationState: BatchUtilizationState
  private cache: UtilizationStoreDB
  private dirty: boolean = false
  private dirtyBuckets: Set<number> = new Set()

  /**
   * Partition this device holds within the shared postage batch. `undefined`
   * means the legacy single-device path, stamped as partition 0 of 1.
   */
  private partition: number | undefined = undefined

  /**
   * Number of partitions the slot space is divided into. `1` is the
   * legacy/no-partitioning value and goes hand-in-hand with `partition`
   * being `undefined`.
   */
  private partitionCountValue: number = 1

  /**
   * Hex addresses of the utilisation (counter) chunks for the in-flight save,
   * mapped to the reserved SLOT each must overstamp. `stamp()` routes these to
   * that slot instead of a data slot. The slot is recorded at marking time
   * (not read from `this.partition` at stamp time) because a publish can
   * run through an UNBOUND stamper — `partition` is already undefined
   * there, and falling back to slot 0 would overstamp the OTHER partition's
   * reserved chunks. A counter chunk's address changes whenever the counter
   * changes, so writers register the
   * current set via `markReservedUtilizationChunk` and clear it with
   * `clearReservedUtilizationChunks`.
   */
  private reservedUtilizationChunks: Map<string, number> | undefined = undefined

  /**
   * The SOC a partition's state pointer is being written as, mapped to the
   * reserved SLOT it must be stamped at (the partition index). Routed like
   * the utilisation chunks: `stamp()` places it in the partition's reserved
   * slot, so it NEVER lands in
   * a data lane (`>= DATA_COUNTER_START`) and cannot overstamp user data.
   * Single-entry and self-clearing (set immediately before the upload, cleared
   * in a `finally`), so it stays isolated from the `reservedUtilizationChunks`
   * save lifecycle and never grows. See `reserveStatePointerSlot`.
   */
  private statePointerSoc: { addressHex: string; slot: number } | undefined =
    undefined

  /**
   * Promise-chain mutex serializing {@link withStatePointerSlot} critical sections.
   * Every state-pointer SOC write shares the single {@link statePointerSoc}
   * reservation, and two can be in flight at once (two drives' publishes go
   * through different stampers, but nothing stops two on one). Without this,
   * the two reserve→stamp windows overlap:
   * the second `reserveStatePointerSlot` clobbers the first's address, so the
   * first `stamp()` no longer matches `statePointerSoc` and falls through to a DATA
   * slot — consuming data budget and bumping the counter under the very publish
   * that is diffing it. The mutex makes each writer wait for the previous to
   * clear its reservation.
   */
  private statePointerLock: Promise<void> = Promise.resolve()

  /**
   * Circuit breaker for in-flight uploads. Flipped to `true` when the
   * coordinator stops holding the lane, or is torn down; subsequent data `stamp()` calls throw
   * `PartitionLeaseLostError` to abort the upload cleanly instead of silently
   * corrupting the peer's slot space. Outlives `unbindPartition` — an unbound
   * stamper would otherwise stamp the rest of that upload at legacy slots —
   * and is cleared only by the next `bindPartition`.
   */
  private leaseStale: boolean = false

  /**
   * `performance.now()` ms until which this context may stamp on its lane
   * (pushed by the coordinator on bind and on every confirmation of the
   * context's connection). While a multi-chunk upload runs, each `stamp()`
   * re-checks it locally (no network) and throws once `now()` passes it, so a holder
   * whose connection went unconfirmed stops writing mid-op
   * (Postage-Batch-Partitioning.md §12). `undefined` = not fenced (legacy mode,
   * or between bind and the coordinator's first push).
   */
  private leaseValidUntil: number | undefined = undefined

  /**
   * This device's clock, injectable for tests (#385). The local-lapse fence
   * compares it against `leaseValidUntil`. Defaults to `performance.now()`,
   * which is what the coordinator that sets the deadline reads: monotonic, so
   * a wall clock set back cannot extend the deadline.
   */
  private readonly now: () => number

  readonly signer: PrivateKey
  readonly batchId: BatchId
  readonly depth: number
  readonly maxSlot: number
  /**
   * A scratch drive (#862): a full lane wraps onto its oldest slot instead of
   * refusing. The counter keeps counting; only the slot is reduced.
   */
  readonly scratch: boolean

  /**
   * The next physical data slot per bucket, as core-sdk's `Stamper` means it.
   * A snapshot: the counters of record are lane-relative (`dataCounters`), so
   * writing here moves nothing — take a slot with {@link assignSlot}.
   * Allocates a fresh NUM_BUCKETS-entry array per call.
   */
  get buckets(): Uint32Array {
    return this.utilizationState.dataCounters.map((j) =>
      dataSlot(this.partition ?? 0, j, this.partitionCountValue),
    )
  }

  /** Current partition (undefined in single-device legacy mode). */
  get currentPartition(): number | undefined {
    return this.partition
  }

  /** Total partition count (1 in legacy mode). */
  get partitionCount(): number {
    return this.partitionCountValue
  }

  /**
   * Per-bucket local stamping counter, exposed so the lease orchestrator
   * can publish it to the partition-state feed on release. Returns
   * undefined in legacy mode.
   */
  getLocalCounter(): Uint32Array | undefined {
    return this.partition !== undefined
      ? this.utilizationState.dataCounters
      : undefined
  }

  /**
   * Bind this stamper to a lane. Called by `BatchWriteCoordinator` once it
   * holds the lane and has read its published state. `localCounter` is the
   * starting per-bucket count: zeros for a lane nothing was published on,
   * otherwise the published counter.
   */
  bindPartition(opts: {
    partition: number
    partitionCount: number
    localCounter: Uint32Array
  }): void {
    if (opts.localCounter.length !== NUM_BUCKETS) {
      throw new Error(
        `localCounter must have ${NUM_BUCKETS} entries, got ${opts.localCounter.length}`,
      )
    }
    this.partition = opts.partition
    this.partitionCountValue = opts.partitionCount
    // The seeded per-partition counter (`j`) becomes the single counter of
    // record for this held partition.
    this.utilizationState.dataCounters = opts.localCounter
    this.leaseStale = false
    // Presumed valid until the coordinator pushes the deadline (it does so
    // synchronously right after bind). Mirrors the `leaseStale` reset.
    this.leaseValidUntil = undefined
  }

  /**
   * Register a state chunk address so the next `stamp()` of it routes to
   * `slot`, the reserved slot of the lane whose state it is, instead of a
   * data slot. Idempotent per address.
   */
  markReservedUtilizationChunk(address: Uint8Array, slot: number): void {
    if (!this.reservedUtilizationChunks) {
      this.reservedUtilizationChunks = new Map()
    }
    this.reservedUtilizationChunks.set(uint8ArrayToHex(address), slot)
  }

  /** Clear the registered utilisation-chunk addresses after a save. */
  clearReservedUtilizationChunks(): void {
    this.reservedUtilizationChunks = undefined
  }

  /**
   * Register a state-pointer SOC so `stamp()` routes it to `slot` (the
   * partition's reserved index) instead of a data slot — never consuming
   * data budget or bumping the counter. `slot` is passed explicitly because
   * a publish can run on an unbound stamper. Call immediately before the upload; pair with
   * `clearStatePointerSlot` in a `finally`.
   */
  reserveStatePointerSlot(address: Uint8Array, slot: number): void {
    this.statePointerSoc = { addressHex: uint8ArrayToHex(address), slot }
  }

  /** Clear the registered state-pointer SOC after its upload. */
  clearStatePointerSlot(): void {
    this.statePointerSoc = undefined
  }

  /**
   * Reserve the state-pointer slot for `address`, run `fn` (the upload), then
   * clear it — serialized against every other `withStatePointerSlot` call on
   * this stamper so concurrent state-pointer writes can't clobber one another's
   * reservation (see {@link statePointerLock}). The production caller
   * (`writeStatePointer`) MUST use this instead of the bare
   * `reserveStatePointerSlot`/`clearStatePointerSlot` pair. `partition` is the
   * reserved slot index the SOC routes to (the index of the partition whose
   * state it points at).
   */
  async withStatePointerSlot<T>(
    address: Uint8Array,
    partition: number,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.statePointerLock
    let release!: () => void
    this.statePointerLock = new Promise<void>((resolve) => (release = resolve))
    await previous
    // `reserveStatePointerSlot` inside the try so `release()` still runs if it (or
    // `fn`) ever throws — otherwise `statePointerLock` would stay pending forever
    // and every later state-pointer write on this stamper would deadlock on
    // `await previous`.
    try {
      this.reserveStatePointerSlot(address, partition)
      return await fn()
    } finally {
      this.clearStatePointerSlot()
      release()
    }
  }

  /**
   * Inverse of `bindPartition` — clears partition slot state. Leaves an
   * invalidated lease invalidated: see `leaseStale`.
   */
  unbindPartition(): void {
    this.partition = undefined
    this.partitionCountValue = 1
    this.leaseValidUntil = undefined
  }

  /**
   * Circuit-break: mark the bound lease as stale. Every data `stamp()` from
   * here to the next `bindPartition` throws `PartitionLeaseLostError`, so an
   * in-flight upload aborts cleanly mid-stream when a peer takes our partition
   * or the lease is torn down under it. No-op when no partition is bound:
   * there is no lease to lose, and legacy stamping must stay unfenced.
   */
  invalidateLease(): void {
    if (this.partition === undefined) return
    this.leaseStale = true
  }

  /**
   * Record the `performance.now()` ms until which this context may stamp on its lane.
   * The coordinator pushes it on bind and on every confirmation of the
   * context's connection; `undefined` disables the fence. See `leaseValidUntil`.
   */
  setLeaseValidUntil(ms: number | undefined): void {
    this.leaseValidUntil = ms
  }

  /**
   * True when this context's own clock has reached the stamp deadline.
   * Pure/local — no network — so it can gate every `stamp()` on the hot path
   * for free. `undefined` deadline → not fenced.
   */
  private leaseLocallyLapsed(): boolean {
    return (
      this.leaseValidUntil !== undefined && this.now() >= this.leaseValidUntil
    )
  }

  private constructor(
    signer: PrivateKey,
    batchId: BatchId,
    depth: number,
    cache: UtilizationStoreDB,
    utilizationState: BatchUtilizationState,
    now: () => number,
    scratch: boolean,
  ) {
    this.signer = signer
    this.batchId = batchId
    this.depth = depth
    this.maxSlot = calculateMaxSlotsPerBucket(depth)
    this.scratch = scratch
    this.cache = cache
    this.utilizationState = utilizationState
    this.now = now
  }

  /**
   * Create a UtilizationAwareStamper with bucket state from cache
   *
   * @param privateKey - Signer private key
   * @param batchId - Postage batch ID
   * @param depth - Batch depth
   * @param cache - Utilization cache database
   * @returns New UtilizationAwareStamper instance
   */
  static async create(
    privateKey: Uint8Array | string,
    batchId: BatchId,
    depth: number,
    cache: UtilizationStoreDB,
    now: () => number = () => performance.now(),
    options: { scratch?: boolean } = {},
  ): Promise<UtilizationAwareStamper> {
    const scratch = options.scratch === true
    const utilizationState = initializeBatchUtilization(batchId, depth)

    // Try to load utilization state from cache
    try {
      const cachedChunks = await cache.getAllChunks(batchId.toHex())
      for (const cached of cachedChunks) {
        mergeChunk(
          utilizationState.dataCounters,
          cached.chunkIndex,
          cached.data,
        )
      }
    } catch (error) {
      console.warn(
        `[UtilizationAwareStamper] Failed to load state from cache, starting with fresh state:`,
        error,
      )
    }

    return new UtilizationAwareStamper(
      new PrivateKey(privateKey),
      batchId,
      depth,
      cache,
      utilizationState,
      now,
      scratch,
    )
  }

  /**
   * Pick the slot `chunkAddress` is stamped at within its bucket, and spend it.
   *
   * Synchronous on purpose: callers fire stamps concurrently, and with no await
   * in here each assignment runs to completion before the next starts. Whoever
   * signs — {@link stamp} here, a `StampWorkerPool` worker — must take the slot
   * from this method and nowhere else.
   *
   * @throws PartitionLeaseLostError when the bound partition's lease is gone
   */
  assignSlot(chunkAddress: Uint8Array): number {
    // The three reserved-slot returns below skip the `maxSlot` bound: every
    // reserved slot is below `partitionCount`, so it always fits. A data slot
    // must never be returned from here — those take the bounded path at the end.
    //
    // Utilisation-chunk short-circuit: a counter/state chunk overstamps its
    // bucket's reserved slot (recorded at marking time). Persisting the
    // counter therefore never consumes a data slot or bumps the counter. The addresses are content-derived (they change as the
    // counter changes), so writers register the current save's addresses via
    // `markReservedUtilizationChunk` before uploading them.
    const addressHex = uint8ArrayToHex(chunkAddress)
    const reservedSlot = this.reservedUtilizationChunks?.get(addressHex)
    if (reservedSlot !== undefined) {
      return reservedSlot
    }

    // State-pointer short-circuit: the SOC is stamped at the partition's
    // reserved slot, below the data lanes, so it can never collide with user
    // data. Doesn't bump the counter.
    if (this.statePointerSoc?.addressHex === addressHex) {
      return this.statePointerSoc.slot
    }

    // The lane is not this context's to stamp on — abort cleanly before the
    // stamp lands in slot space another context may be using. Single-device
    // legacy mode has no lane to lose, so neither condition can hold there.
    // Two conditions:
    //  - `leaseStale`: the coordinator stopped holding the lane, or was torn
    //    down. Holds across the unbind that follows, where the fall-through
    //    below would stamp at legacy slots.
    //  - `leaseLocallyLapsed()`: this context's own clock has reached the
    //    deadline the coordinator set, `LEASE_STOP_MS` after the last
    //    confirmation of its connection. Stops a long op mid-stream without
    //    waiting for anything to notice (Postage-Batch-Partitioning.md §12).
    if (
      this.leaseStale ||
      (this.partition !== undefined && this.leaseLocallyLapsed())
    ) {
      throw new PartitionLeaseLostError()
    }

    // This device's next slot in its partition's lane: slot = partitionCount +
    // partition + partitionCount·j, where j is the per-partition counter.
    // Legacy single-device is partition 0, K=1 (data from slot 1, reserved
    // slot 0).
    // On a scratch drive the lane is a ring: past its capacity `j` wraps onto
    // the lane's oldest slot, which the new stamp's later timestamp lets Bee
    // overwrite. The counter itself stays monotonic, so the partition-state
    // publish's regression tripwire holds unchanged.
    const bucket = toBucket(chunkAddress)
    const counter = this.utilizationState.dataCounters[bucket]
    const capacity = partitionCapacity(this.depth, this.partitionCountValue)
    const slot = dataSlot(
      this.partition ?? 0,
      this.scratch && capacity > 0 ? counter % capacity : counter,
      this.partitionCountValue,
    )
    if (slot >= this.maxSlot) {
      throw new Error("Bucket is full")
    }

    // Advance the per-partition counter so the next stamp into this bucket
    // lands on this partition's next slot.
    this.utilizationState.dataCounters[bucket]++

    // Mark bucket as dirty for eventual flush
    this.dirtyBuckets.add(bucket)
    this.dirty = true

    return slot
  }

  /**
   * Stamp a chunk address (implements Stamper interface)
   *
   * @param chunkAddress - Address of the chunk to stamp
   * @param timestampMs - Stamp timestamp, defaults to now
   * @returns Envelope with batch ID and signature
   */
  stamp(chunkAddress: Uint8Array, timestampMs?: number): EnvelopeWithBatchId {
    return stampAtSlot(
      this.signer,
      this.batchId,
      chunkAddress,
      this.assignSlot(chunkAddress),
      timestampMs,
    )
  }

  /**
   * Get bucket state (implements Stamper interface) — see {@link buckets}.
   */
  getState(): Uint32Array {
    return this.buckets
  }

  /**
   * Save the counters changed since the last flush to the local cache. Call
   * it after all stamping operations are complete.
   */
  async flush(): Promise<void> {
    if (!this.dirty) {
      return
    }

    const rows = new Set<number>()
    for (const bucket of this.dirtyBuckets) {
      rows.add(getChunkIndexForBucket(bucket))
    }

    try {
      for (const chunkIndex of rows) {
        await this.cache.putChunk({
          batchId: this.batchId.toHex(),
          chunkIndex,
          data: extractChunk(this.utilizationState.dataCounters, chunkIndex),
        })
      }
    } catch (error) {
      console.error(
        `[UtilizationAwareStamper] Failed to flush to cache:`,
        error,
      )
      throw error
    }

    // Clear dirty flags
    this.dirtyBuckets.clear()
    this.dirty = false
  }

  /**
   * Get current utilization state
   *
   * @returns Current utilization state
   */
  getUtilizationState(): BatchUtilizationState {
    return this.utilizationState
  }

  /**
   * Apply utilization update from another tab.
   * Updates local bucket counters to match leader's state.
   *
   * @param buckets Array of bucket indices and their new counter values
   */
  applyUtilizationUpdate(
    buckets: Array<{ index: number; value: number }>,
  ): void {
    for (const { index, value } of buckets) {
      if (index >= 0 && index < NUM_BUCKETS) {
        // Only update if the incoming value is higher (monotonic increase)
        if (value > this.utilizationState.dataCounters[index]) {
          this.utilizationState.dataCounters[index] = value
        }
      }
    }

    // Note: Do NOT clear dirtyBuckets here - those represent local writes
    // that still need to be flushed. Only flush() should clear them.
  }

  /**
   * Read the cached "synced pointer" for `partition` — the published
   * partition state this device's local counter was last in sync with. Used
   * by the acquire path to start the pointer search from it and to skip
   * re-downloading unchanged counter chunks.
   */
  async getSyncedPointer(partition: number): Promise<StatePointer | undefined> {
    const meta = await this.cache.getMetadata(this.batchId.toHex())
    return meta?.syncedPointers?.[partition]
  }

  /**
   * Record the published partition state this device's local counter is now
   * in sync with (after a download or a publish). Merges into the existing
   * batch metadata so the other partitions are preserved.
   */
  async setSyncedPointer(
    partition: number,
    pointer: StatePointer,
  ): Promise<void> {
    const batchId = this.batchId.toHex()
    const existing = await this.cache.getMetadata(batchId)
    await this.cache.putMetadata({
      batchId,
      syncedPointers: {
        ...(existing?.syncedPointers ?? {}),
        [partition]: pointer,
      },
    })
  }

  /**
   * Get bucket counter values for broadcasting to other tabs.
   * Returns only the dirty buckets with their current values.
   *
   * IMPORTANT: Call this BEFORE flush() as flush() clears dirtyBuckets.
   *
   * @returns Array of bucket index/value pairs for broadcasting
   */
  getBucketUpdatesForBroadcast(): Array<{ index: number; value: number }> {
    return Array.from(this.dirtyBuckets).map((index) => ({
      index,
      value: this.utilizationState.dataCounters[index],
    }))
  }
}
