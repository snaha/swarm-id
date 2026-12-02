// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Reader for the partition state 0.8.x published (`swarm-id-partition-state-v1`),
 * so a drive used before #1035 resumes from its counter instead of from zero
 * (#1109). Read only: nothing here writes the old format.
 *
 * 0.8.x wrote its state pointer at a 30 s epoch address, heartbeated up to the
 * `leasedUntil` of its partition lock. The lock tells which epochs to read; the
 * pointer names a reference chunk listing one encrypted reference per counter
 * chunk (32 chunks of uint16 counters, or 64 of uint32, told apart by the
 * reference chunk's length).
 */

import {
  Bee,
  BatchId,
  EthAddress,
  Identifier,
  Reference,
} from "@ethersphere/bee-js"
import { Bytes, keccak256 } from "@ethersphere/core-sdk"
import { z } from "zod"
import {
  downloadDataWithChunkAPI,
  downloadEncryptedSOC,
  isChunkAbsent,
} from "../proxy/download-data"
import { withTimeout } from "../utils/promise"
import { uint8ArrayToHex } from "../utils/hex"
import { CHUNK_SIZE, NUM_BUCKETS } from "../utils/batch-utilization"
import { SYNC_READ_TIMEOUT_MS } from "./timing-constants"

const STATE_TOPIC_DOMAIN = "swarm-id-partition-state-v1"
const LOCK_DOMAIN = "swarm-id-partition-lock-v1"
/** 0.8.x's `INTENT_EPOCH_MS` and `LEASE_TTL_MS`, both 30 s. */
const V1_EPOCH_MS = 30 * 1000
const V1_LEASE_TTL_MS = 30 * 1000
/** 0.8.x's `POINTER_LOOKUP_SLACK_BUCKETS`. */
const V1_SLACK_EPOCHS = 2
const UINT32_BYTES = 4
const UINT64_BYTES = 8
const UINT16_BYTES = 2
const ENCRYPTED_REFERENCE_BYTES = 64

const LockSchema = z.object({ leasedUntil: z.number() })
const PointerSchema = z.object({ referenceHex: z.string() })

/** Absent, unsettled (timed out or failed otherwise), or the payload. */
type Read<T> = { absent: true } | { unsettled: true } | { value: T }

async function readSoc<T>(
  bee: Bee,
  owner: EthAddress,
  identifier: Identifier,
  key: Uint8Array,
  schema: z.ZodType<T>,
): Promise<Read<T>> {
  let payload: Uint8Array
  try {
    const soc = await withTimeout(
      downloadEncryptedSOC(bee, owner, identifier, key),
      SYNC_READ_TIMEOUT_MS,
      "v1 state read timed out",
    )
    payload = soc.payload
  } catch (error) {
    return isChunkAbsent(error) ? { absent: true } : { unsettled: true }
  }
  try {
    const parsed = schema.safeParse(
      JSON.parse(new TextDecoder().decode(payload)),
    )
    return parsed.success ? { value: parsed.data } : { absent: true }
  } catch {
    return { absent: true }
  }
}

function lockIdentifier(batchId: BatchId, partition: number): Identifier {
  return new Identifier(
    keccak256(
      new TextEncoder().encode(
        `${LOCK_DOMAIN}:${batchId.toHex()}:${partition}`,
      ),
    ),
  )
}

function pointerIdentifier(
  batchId: BatchId,
  partition: number,
  epoch: number,
): Identifier {
  const partitionBytes = new Uint8Array(UINT32_BYTES)
  new DataView(partitionBytes.buffer).setUint32(0, partition, false)
  const topic = keccak256(
    Bytes.concat(
      new TextEncoder().encode(STATE_TOPIC_DOMAIN),
      batchId.toUint8Array(),
      partitionBytes,
    ),
  )
  const epochBytes = new Uint8Array(UINT64_BYTES)
  new DataView(epochBytes.buffer).setBigUint64(0, BigInt(epoch), false)
  return new Identifier(keccak256(Bytes.concat(topic, epochBytes)))
}

/** Counters from one 4 KB chunk: uint16 or uint32, little-endian. */
function decodeChunk(data: Uint8Array, counterBytes: number): Uint32Array {
  if (data.length !== CHUNK_SIZE) {
    throw new Error(`v1 counter chunk has ${data.length} bytes`)
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const out = new Uint32Array(CHUNK_SIZE / counterBytes)
  for (let i = 0; i < out.length; i++) {
    out[i] =
      counterBytes === UINT16_BYTES
        ? view.getUint16(i * counterBytes, true)
        : view.getUint32(i * counterBytes, true)
  }
  return out
}

/**
 * The counter 0.8.x last published for this partition. `localCounter` is
 * undefined when it published none; `readFailed` when one may exist and could
 * not be read, in which case the caller must not stamp from zero.
 */
export async function readPartitionStateV1(opts: {
  bee: Bee
  owner: EthAddress
  swarmEncryptionKey: Uint8Array
  batchId: BatchId
  partition: number
  nowMs?: number
}): Promise<{ localCounter?: Uint32Array; readFailed?: boolean }> {
  const { bee, owner, swarmEncryptionKey: key, batchId, partition } = opts
  const lock = await readSoc(
    bee,
    owner,
    lockIdentifier(batchId, partition),
    key,
    LockSchema,
  )
  if ("unsettled" in lock) return { readFailed: true }

  // The epochs 0.8.x's takeover read: around now, and the last holder's span.
  const current = Math.floor((opts.nowMs ?? Date.now()) / V1_EPOCH_MS)
  const epochs = new Set([current, current - 1])
  if ("value" in lock) {
    const { leasedUntil } = lock.value
    const last = Math.floor(leasedUntil / V1_EPOCH_MS)
    const first =
      Math.floor((leasedUntil - V1_LEASE_TTL_MS) / V1_EPOCH_MS) -
      V1_SLACK_EPOCHS
    for (let e = first; e <= last; e++) epochs.add(e)
  }
  const newestFirst = [...epochs].sort((a, b) => b - a)
  const reads = await Promise.all(
    newestFirst.map((e) =>
      readSoc(
        bee,
        owner,
        pointerIdentifier(batchId, partition, e),
        key,
        PointerSchema,
      ),
    ),
  )
  // The newest pointer counts only when no newer epoch went unread.
  const found = reads.findIndex((r) => !("absent" in r))
  if (found === -1) return {}
  const pointer = reads[found]
  if (!("value" in pointer)) return { readFailed: true }

  try {
    const refBytes = new Reference(pointer.value.referenceHex).toUint8Array()
    const referenceChunk = await downloadDataWithChunkAPI(
      bee,
      uint8ArrayToHex(refBytes),
    )
    const chunkCount = referenceChunk.length / ENCRYPTED_REFERENCE_BYTES
    const counterBytes = (chunkCount * CHUNK_SIZE) / NUM_BUCKETS
    if (counterBytes !== UINT16_BYTES && counterBytes !== UINT32_BYTES) {
      throw new Error(`v1 reference chunk has ${referenceChunk.length} bytes`)
    }
    const localCounter = new Uint32Array(NUM_BUCKETS)
    const perChunk = CHUNK_SIZE / counterBytes
    await Promise.all(
      Array.from({ length: chunkCount }, async (_, i) => {
        const ref = referenceChunk.slice(
          i * ENCRYPTED_REFERENCE_BYTES,
          (i + 1) * ENCRYPTED_REFERENCE_BYTES,
        )
        // An all-zero reference is a chunk 0.8.x never uploaded: all zero.
        if (ref.every((b) => b === 0)) return
        const data = await downloadDataWithChunkAPI(bee, uint8ArrayToHex(ref))
        localCounter.set(decodeChunk(data, counterBytes), i * perChunk)
      }),
    )
    return { localCounter }
  } catch (err) {
    console.warn(
      `[partition-state] reading partition ${partition}'s v1 counter failed; degrading to read-only:`,
      err,
    )
    return { readFailed: true }
  }
}
