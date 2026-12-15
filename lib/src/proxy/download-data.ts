// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  EthAddress,
  Identifier,
  Reference,
  Signature,
} from "@ethersphere/bee-js"
import type {
  Bee,
  BeeRequestOptions,
  DownloadOptions,
} from "@ethersphere/bee-js"
import {
  calculateChunkAddress,
  decryptChunkData as decryptChunk,
  socChunkKey,
  DEFAULT_DOWNLOAD_CONCURRENCY,
  ENCRYPTED_REF_SIZE,
  IDENTIFIER_SIZE,
  MAX_PAYLOAD_SIZE,
  SOC_HEADER_SIZE,
  SPAN_SIZE,
  UNENCRYPTED_REF_SIZE,
} from "../chunk"
import { Bytes, equals } from "@ethersphere/core-sdk"
import {
  decodeRedundancyLevel,
  makeSOCAddress,
  referenceCount,
} from "@ethersphere/core-sdk"
import { estimateTotalChunks } from "./chunking"
import type { UploadProgress } from "./types"
import {
  RedundancyLevelSchema,
  type RedundancyLevel,
  type SingleOwnerChunk,
} from "../types"
import { hexToUint8Array, uint8ArrayToHex } from "../utils/hex"
import { abortedError } from "../errors"
import { inCpuSlices } from "../utils/promise"

/**
 * The slice of a Bee client that reading chunks needs.
 *
 * Everything that only downloads — the feed finders and the chunk readers
 * here — takes this rather than a whole `Bee`, so a test can hand in a
 * store-backed mock without casting, and the signature says which of the
 * client's surface the caller actually depends on. `url` is there for the
 * log lines only.
 */
export type ChunkDownloader = Pick<Bee, "url"> & {
  chunk: Pick<Bee["chunk"], "download">
}

function readRawSpan(spanBytes: Uint8Array): bigint {
  const view = new DataView(
    spanBytes.buffer,
    spanBytes.byteOffset,
    spanBytes.byteLength,
  )
  return view.getBigUint64(0, true)
}

function readSpan(spanBytes: Uint8Array): number {
  return Number(readRawSpan(spanBytes))
}

function makeSingleOwnerChunkFromData(
  data: Uint8Array,
  address: Reference,
  expectedOwner: EthAddress,
  encryptionKey?: Uint8Array,
): SingleOwnerChunk {
  const identifier = new Identifier(data.slice(0, IDENTIFIER_SIZE))
  const signature = Signature.fromSlice(data, IDENTIFIER_SIZE)
  const cacData = data.slice(SOC_HEADER_SIZE)
  const cacAddress = calculateChunkAddress(cacData)
  const digest = Bytes.concat(
    identifier.toUint8Array(),
    cacAddress.toUint8Array(),
  )
  const recoveredOwner = signature.recoverPublicKey(digest).address()

  if (!recoveredOwner.equals(expectedOwner)) {
    throw new Error("SOC owner mismatch")
  }

  const socAddress = makeSOCAddress(identifier, recoveredOwner)
  if (!equals(address.toUint8Array(), socAddress.toUint8Array())) {
    throw new Error("SOC data does not match given address")
  }

  let spanBytes: Uint8Array
  let payload: Uint8Array
  let rebuiltData: Uint8Array

  if (encryptionKey) {
    const decrypted = decryptChunk(
      socChunkKey(encryptionKey, socAddress.toUint8Array()),
      cacData,
    )

    spanBytes = decrypted.slice(0, SPAN_SIZE)
    const span = readSpan(spanBytes)
    payload = decrypted.slice(SPAN_SIZE, SPAN_SIZE + span)

    rebuiltData = Bytes.concat(
      identifier.toUint8Array(),
      signature.toUint8Array(),
      spanBytes,
      payload,
    )
  } else {
    spanBytes = data.slice(SOC_HEADER_SIZE, SOC_HEADER_SIZE + SPAN_SIZE)
    const span = readSpan(spanBytes)
    if (span > 4096) {
      throw new Error(
        "SOC payload length is invalid; this chunk likely requires decryption",
      )
    }
    payload = data.slice(
      SOC_HEADER_SIZE + SPAN_SIZE,
      SOC_HEADER_SIZE + SPAN_SIZE + span,
    )
    rebuiltData = data
  }

  const span = readSpan(spanBytes)

  return {
    data: rebuiltData,
    identifier: identifier.toHex(),
    signature: signature.toHex(),
    span,
    payload,
    address: address.toHex(),
    owner: recoveredOwner.toHex(),
  }
}

/**
 * Represents a reference with optional encryption key
 */
interface ChunkRef {
  address: Uint8Array
  encryptionKey?: Uint8Array
}

/**
 * Parse a reference string into address and optional encryption key
 */
function parseReference(reference: string): ChunkRef {
  const refBytes = hexToUint8Array(reference)

  if (refBytes.length === UNENCRYPTED_REF_SIZE) {
    return { address: refBytes }
  } else if (refBytes.length === ENCRYPTED_REF_SIZE) {
    return {
      address: refBytes.slice(0, UNENCRYPTED_REF_SIZE),
      encryptionKey: refBytes.slice(UNENCRYPTED_REF_SIZE),
    }
  }

  throw new Error(
    `Invalid reference length: ${refBytes.length}, expected ${UNENCRYPTED_REF_SIZE} or ${ENCRYPTED_REF_SIZE}`,
  )
}

/**
 * Extract references from an intermediate chunk payload
 */
function extractReferences(
  payload: Uint8Array,
  totalSpan: number,
  isEncrypted: boolean,
  redundancyLevel: RedundancyLevel,
): ChunkRef[] {
  const refs: ChunkRef[] = []
  const refSize = isEncrypted ? ENCRYPTED_REF_SIZE : UNENCRYPTED_REF_SIZE

  // Calculate actual number of refs based on payload content
  // For encrypted, refs are 64 bytes each; for unencrypted, 32 bytes each
  const maxRefs = Math.floor(payload.length / refSize)

  // Calculate expected number of refs based on span
  // Each leaf chunk can hold up to MAX_PAYLOAD_SIZE bytes
  const expectedLeafChunks = Math.ceil(totalSpan / MAX_PAYLOAD_SIZE)

  // We need to determine how many refs are actually in this chunk
  // For intermediate chunks at higher levels, the number of children varies
  // An erasure-coded chunk's data refs are followed by parity refs, which
  // only recovery reads (#307); the span says how many are data.
  const numRefs =
    redundancyLevel > 0
      ? referenceCount(BigInt(totalSpan), redundancyLevel, isEncrypted)
          .dataShardCount
      : Math.min(maxRefs, expectedLeafChunks)

  for (let i = 0; i < numRefs; i++) {
    const offset = i * refSize
    if (offset + refSize > payload.length) break

    const address = payload.slice(offset, offset + UNENCRYPTED_REF_SIZE)

    // Check if this is a zero address (padding)
    if (address.every((b) => b === 0)) break

    if (isEncrypted) {
      const key = payload.slice(
        offset + UNENCRYPTED_REF_SIZE,
        offset + ENCRYPTED_REF_SIZE,
      )
      refs.push({ address, encryptionKey: key })
    } else {
      refs.push({ address })
    }
  }

  return refs
}

/**
 * Download and process a single chunk
 */
async function downloadAndProcessChunk(
  bee: ChunkDownloader,
  ref: ChunkRef,
  requestOptions?: BeeRequestOptions,
): Promise<{ span: number; level: RedundancyLevel; payload: Uint8Array }> {
  const addressHex = uint8ArrayToHex(ref.address)
  let rawChunk: Uint8Array
  try {
    rawChunk = await bee.chunk.download(addressHex, undefined, requestOptions)
  } catch (error) {
    console.error(
      `[DownloadData] chunk fetch failed addr=${addressHex} encrypted=${ref.encryptionKey !== undefined} bee.url=${bee.url}:`,
      error,
    )
    throw error
  }

  const { encryptionKey } = ref
  // A batch of chunks can arrive at once, and decrypting them in one stretch
  // would hold the thread.
  const chunkData = encryptionKey
    ? await inCpuSlices(() => decryptChunk(encryptionKey, rawChunk))
    : rawChunk

  const decoded = decodeRedundancyLevel(
    readRawSpan(chunkData.subarray(0, SPAN_SIZE)),
  )
  // The level byte comes off the wire: one Bee never writes is a bad chunk
  const level = RedundancyLevelSchema.safeParse(decoded.level)
  if (!level.success) {
    throw new Error(
      `Chunk ${addressHex} has an unknown redundancy level ${decoded.level}`,
    )
  }
  const payload = chunkData.slice(SPAN_SIZE)

  return { span: Number(decoded.span), level: level.data, payload }
}

/**
 * Recursively join chunks to reconstruct data
 * Uses parallel fetching for performance
 */
async function joinChunks(
  bee: ChunkDownloader,
  ref: ChunkRef,
  isEncrypted: boolean,
  concurrency: number,
  onChunkDownloaded: () => void,
  requestOptions?: BeeRequestOptions,
): Promise<Uint8Array> {
  const { span, level, payload } = await downloadAndProcessChunk(
    bee,
    ref,
    requestOptions,
  )
  onChunkDownloaded()

  // Leaf chunk: data is in payload
  if (span <= MAX_PAYLOAD_SIZE) {
    return payload.slice(0, span)
  }

  // Intermediate chunk: contains references to other chunks
  const childRefs = extractReferences(payload, span, isEncrypted, level)

  if (childRefs.length === 0) {
    throw new Error("No valid references found in intermediate chunk")
  }

  // Download children in parallel with concurrency limit
  const results: Uint8Array[] = new Array(childRefs.length)

  // Process in batches respecting concurrency limit
  for (let i = 0; i < childRefs.length; i += concurrency) {
    const batch = childRefs.slice(
      i,
      Math.min(i + concurrency, childRefs.length),
    )
    const batchResults = await Promise.all(
      batch.map((childRef) =>
        joinChunks(
          bee,
          childRef,
          isEncrypted,
          concurrency,
          onChunkDownloaded,
          requestOptions,
        ),
      ),
    )
    for (let j = 0; j < batchResults.length; j++) {
      results[i + j] = batchResults[j]
    }
  }

  // Concatenate all results
  const totalLength = results.reduce((sum, r) => sum + r.length, 0)
  const result = new Uint8Array(totalLength)
  let offset = 0
  for (const chunk of results) {
    result.set(chunk, offset)
    offset += chunk.length
  }

  return result
}

const HTTP_NOT_FOUND = 404
const HTTP_INTERNAL_ERROR = 500
/** Bee's message when the node asked is the closest to the address and does
 *  not have the chunk (`pkg/api/chunk.go`): it has nobody to ask. */
const BEE_READ_CHUNK_FAILED = "read chunk failed"

/**
 * Did a chunk read fail because Bee says the chunk is not there? Only Bee's
 * own two answers count. Anything else (no response, a rate limit, a proxy's
 * 502) says nothing about the chunk, and must not be read as absent.
 */
export function isChunkAbsent(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const { status, responseBody } = error as {
    status?: unknown
    responseBody?: unknown
  }
  if (status === HTTP_NOT_FOUND) return true
  return (
    status === HTTP_INTERNAL_ERROR &&
    beeErrorMessage(responseBody) === BEE_READ_CHUNK_FAILED
  )
}

/**
 * The `message` of Bee's `{ code, message }` error body. A chunk is asked for
 * as bytes, so the body of a refusal arrives as bytes too, not parsed.
 */
function beeErrorMessage(body: unknown): string | undefined {
  let parsed = body
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    const bytes =
      body instanceof ArrayBuffer
        ? new Uint8Array(body)
        : new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
    parsed = new TextDecoder().decode(bytes)
  }
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed)
    } catch {
      return undefined
    }
  }
  if (typeof parsed !== "object" || parsed === null) return undefined
  const { message } = parsed as { message?: unknown }
  return typeof message === "string" ? message : undefined
}

/**
 * Download data using only the chunk API
 * This ensures encrypted data remains encrypted during transmission and avoids metadata leakage
 *
 * Supports both:
 * - Regular references (64 hex chars = 32 bytes)
 * - Encrypted references (128 hex chars = 64 bytes: 32-byte address + 32-byte encryption key)
 */
export async function downloadDataWithChunkAPI(
  bee: ChunkDownloader,
  reference: string,
  _options?: DownloadOptions,
  onProgress?: (progress: UploadProgress) => void,
  requestOptions?: BeeRequestOptions,
): Promise<Uint8Array> {
  const rootRef = parseReference(reference)
  const isEncrypted = rootRef.encryptionKey !== undefined

  // Log only the address half: for encrypted references the trailing
  // 32 bytes are the decryption key and must never reach the console.
  console.log(
    `[DownloadData] start addr=${uint8ArrayToHex(rootRef.address)} encrypted=${isEncrypted} bee.url=${bee.url}`,
  )

  // First, download root chunk to get span for progress estimation
  const { span, level, payload } = await downloadAndProcessChunk(
    bee,
    rootRef,
    requestOptions,
  )

  // For leaf chunks (small data), return immediately
  if (span <= MAX_PAYLOAD_SIZE) {
    if (onProgress) {
      onProgress({ total: 1, processed: 1 })
    }
    return payload.slice(0, span)
  }

  // Estimate total chunks for progress tracking
  // Data chunks only: parity is never fetched.
  const estimatedTotal = estimateTotalChunks(span, isEncrypted, level, {
    dataOnly: true,
  })
  let processedChunks = 1 // Already downloaded root

  const onChunkDownloaded = () => {
    processedChunks++
    if (onProgress) {
      onProgress({ total: estimatedTotal, processed: processedChunks })
    }
  }

  // Report initial progress
  if (onProgress) {
    onProgress({ total: estimatedTotal, processed: 1 })
  }

  // Extract child references and join recursively
  const childRefs = extractReferences(payload, span, isEncrypted, level)

  if (childRefs.length === 0) {
    throw new Error("No valid references found in root chunk")
  }

  // Download children in parallel
  const results: Uint8Array[] = new Array(childRefs.length)

  for (let i = 0; i < childRefs.length; i += DEFAULT_DOWNLOAD_CONCURRENCY) {
    const batch = childRefs.slice(
      i,
      Math.min(i + DEFAULT_DOWNLOAD_CONCURRENCY, childRefs.length),
    )
    const batchResults = await Promise.all(
      batch.map((childRef) =>
        joinChunks(
          bee,
          childRef,
          isEncrypted,
          DEFAULT_DOWNLOAD_CONCURRENCY,
          onChunkDownloaded,
          requestOptions,
        ),
      ),
    )
    for (let j = 0; j < batchResults.length; j++) {
      results[i + j] = batchResults[j]
    }
  }

  // Concatenate all results
  const totalLength = results.reduce((sum, r) => sum + r.length, 0)
  const result = new Uint8Array(totalLength)
  let offset = 0
  for (const chunk of results) {
    result.set(chunk, offset)
    offset += chunk.length
  }

  // Final progress update
  if (onProgress) {
    onProgress({ total: processedChunks, processed: processedChunks })
  }

  return result
}

/** A download opened at its root: the size is known, the bytes come on demand. */
export interface DataStream {
  size: number
  leaves: AsyncGenerator<Uint8Array>
}

/**
 * Yield a chunk's leaves in order, fetching children a batch at a time, one
 * batch ahead of the reader: at most two batches per tree level are held, so
 * a file of any size stays bounded.
 */
async function* walkLeaves(
  bee: ChunkDownloader,
  node: { span: number; level: RedundancyLevel; payload: Uint8Array },
  isEncrypted: boolean,
  requestOptions?: BeeRequestOptions,
): AsyncGenerator<Uint8Array> {
  if (node.span <= MAX_PAYLOAD_SIZE) {
    yield node.payload.slice(0, node.span)
    return
  }

  const childRefs = extractReferences(
    node.payload,
    node.span,
    isEncrypted,
    node.level,
  )
  if (childRefs.length === 0) {
    throw new Error("No valid references found in intermediate chunk")
  }

  const signal = requestOptions?.signal
  const fetchBatch = (start: number) => {
    const batch = Promise.all(
      childRefs
        .slice(start, start + DEFAULT_DOWNLOAD_CONCURRENCY)
        .map((ref) => downloadAndProcessChunk(bee, ref, requestOptions)),
    )
    // A batch the walk never reaches, once the reader stops, must not reject
    // unhandled; the walk still sees the rejection when it awaits it.
    batch.catch(() => {})
    return batch
  }
  // The next batch is fetched while this one's leaves are read, so the walk
  // does not idle through each piece's trip to the reader.
  let next = fetchBatch(0)
  for (let i = 0; i < childRefs.length; i += DEFAULT_DOWNLOAD_CONCURRENCY) {
    if (signal?.aborted) throw abortedError(signal)
    const children = await next
    const following = i + DEFAULT_DOWNLOAD_CONCURRENCY
    if (following < childRefs.length) next = fetchBatch(following)
    for (const child of children) {
      yield* walkLeaves(bee, child, isEncrypted, requestOptions)
    }
  }
}

/**
 * {@link downloadDataWithChunkAPI} for reading as the bytes arrive. Fetches the
 * root now, so a missing reference fails here rather than mid-stream.
 */
export async function openDataStream(
  bee: ChunkDownloader,
  reference: string,
  requestOptions?: BeeRequestOptions,
): Promise<DataStream> {
  const rootRef = parseReference(reference)
  const root = await downloadAndProcessChunk(bee, rootRef, requestOptions)
  return {
    size: root.span,
    leaves: walkLeaves(
      bee,
      root,
      rootRef.encryptionKey !== undefined,
      requestOptions,
    ),
  }
}

export async function downloadSOC(
  bee: ChunkDownloader,
  owner: string | Uint8Array | EthAddress,
  identifier: string | Uint8Array | Identifier,
  requestOptions?: BeeRequestOptions,
): Promise<SingleOwnerChunk> {
  const ownerAddress = new EthAddress(owner)
  const id = new Identifier(identifier)
  const socAddress = makeSOCAddress(id, ownerAddress)

  const data = await bee.chunk.download(
    socAddress.toHex(),
    undefined,
    requestOptions,
  )

  return makeSingleOwnerChunkFromData(data, socAddress, ownerAddress)
}

/**
 * An encrypted SOC rebuilt from what Bee's `GET /soc` returns when asked with
 * `Swarm-Only-Root-Chunk: true`: the wrapped chunk, span included, and the
 * `Swarm-Soc-Signature` header. Checked as a `/chunks` read is: the signature
 * must recover `owner`, and the address must be the SOC's.
 */
export function encryptedSOCFromParts(
  owner: string | Uint8Array | EthAddress,
  identifier: string | Uint8Array | Identifier,
  signature: Uint8Array,
  wrappedChunk: Uint8Array,
  encryptionKey: string | Uint8Array,
): SingleOwnerChunk {
  const ownerAddress = new EthAddress(owner)
  const id = new Identifier(identifier)
  const keyBytes =
    typeof encryptionKey === "string"
      ? hexToUint8Array(encryptionKey)
      : encryptionKey
  return makeSingleOwnerChunkFromData(
    Bytes.concat(id.toUint8Array(), signature, wrappedChunk),
    makeSOCAddress(id, ownerAddress),
    ownerAddress,
    keyBytes,
  )
}

export async function downloadEncryptedSOC(
  bee: ChunkDownloader,
  owner: string | Uint8Array | EthAddress,
  identifier: string | Uint8Array | Identifier,
  encryptionKey: string | Uint8Array,
  requestOptions?: BeeRequestOptions,
): Promise<SingleOwnerChunk> {
  const ownerAddress = new EthAddress(owner)
  const id = new Identifier(identifier)
  const socAddress = makeSOCAddress(id, ownerAddress)
  const keyBytes =
    typeof encryptionKey === "string"
      ? hexToUint8Array(encryptionKey)
      : encryptionKey

  const data = await bee.chunk.download(
    socAddress.toHex(),
    undefined,
    requestOptions,
  )

  return makeSingleOwnerChunkFromData(data, socAddress, ownerAddress, keyBytes)
}
