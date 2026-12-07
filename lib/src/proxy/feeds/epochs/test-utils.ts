// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Test utilities for epoch feeds
 *
 * Provides mock storage and helpers for testing epoch feed operations
 */

import { Bytes, keccak256, makeSOCAddress } from "@ethersphere/core-sdk"
import { hexToUint8Array, uint8ArrayToHex } from "../../../utils/hex"
import {
  Bee,
  PrivateKey,
  Topic,
  EthAddress,
  BatchId,
  MantarayNode,
  Reference,
  Signature,
} from "@ethersphere/bee-js"
import type { Stamper, Tag, UploadResult } from "@ethersphere/bee-js"
import { calculateChunkAddress } from "../../../chunk"
import {
  NUM_BUCKETS,
  calculateMaxSlotsPerBucket,
} from "../../../utils/batch-utilization"

/**
 * An upload that made no ACT history. bee-js types the field with an `Optional`
 * class it does not export, so the empty one is borrowed from a manifest with
 * no root metadata and retyped by `map`, which never calls back on an empty value.
 */
const NO_HISTORY_ADDRESS: UploadResult["historyAddress"] = new MantarayNode()
  .getRootMetadata()
  .map<Reference>(() => {
    throw new Error("an empty Optional has nothing to map")
  })

/**
 * In-memory chunk storage for testing
 */
export class MockChunkStore {
  private chunks = new Map<string, Uint8Array>()

  async put(address: string, data: Uint8Array): Promise<void> {
    this.chunks.set(address.toLowerCase(), data)
  }

  async get(address: string): Promise<Uint8Array> {
    const data = this.chunks.get(address.toLowerCase())
    if (!data) {
      throw Object.assign(new Error(`Chunk not found: ${address}`), {
        status: 404,
      })
    }
    return data
  }

  has(address: string): boolean {
    return this.chunks.has(address.toLowerCase())
  }

  delete(address: string): boolean {
    return this.chunks.delete(address.toLowerCase())
  }

  clear(): void {
    this.chunks.clear()
  }

  size(): number {
    return this.chunks.size
  }
}

/**
 * Store-backed `Bee` for tests. A real subclass, so it passes wherever a `Bee`
 * is taken; only the chunk and tag operations are redirected at the store,
 * anything else would try to reach `http://localhost:1633`.
 *
 * bee-js 13 reaches those through namespaces, so the constructor replaces the
 * methods on the inherited `chunk` and `tag` objects — the real ones, which
 * production code and `vi.spyOn(bee.chunk, "download")` both hold — and each
 * forwards to the method below, resolved on `this` at call time so a subclass
 * override (or a test that reassigns `bee.downloadChunk`) still wins.
 */
export class MockBee extends Bee {
  private store: MockChunkStore
  private tagCounter = 0

  constructor(store?: MockChunkStore) {
    super("http://localhost:1633")
    this.store = store || new MockChunkStore()
    this.chunk.download = (reference) =>
      this.downloadChunk(new Reference(reference).toHex())
    this.chunk.upload = (_stamp, data) => this.uploadChunk(data)
    this.tag.create = () => this.createTag()
  }

  async createTag(): Promise<Tag> {
    this.tagCounter++
    return {
      uid: this.tagCounter,
      split: 0,
      seen: 0,
      stored: 0,
      sent: 0,
      synced: 0,
      address: "",
      startedAt: new Date().toISOString(),
    }
  }

  async downloadChunk(reference: string): Promise<Uint8Array> {
    return this.store.get(reference)
  }

  async uploadChunk(
    data: Parameters<Bee["chunk"]["upload"]>[1],
  ): Promise<UploadResult> {
    if (!(data instanceof Uint8Array)) {
      throw new Error("MockBee.uploadChunk takes raw chunk bytes")
    }
    const address = calculateChunkAddress(data).toUint8Array()
    const reference = uint8ArrayToHex(address)
    await this.store.put(reference, data)
    return {
      reference: new Reference(reference),
      historyAddress: NO_HISTORY_ADDRESS,
    }
  }

  getStore(): MockChunkStore {
    return this.store
  }
}

/**
 * Create test signer with a deterministic private key
 */
export function createTestSigner(): PrivateKey {
  // Use a fixed private key for deterministic tests
  const privateKeyHex =
    "634fb5a872396d9693e5c9f9d7233cfa93f395c093371017ff44aa9ae6564cdd"
  return new PrivateKey(privateKeyHex)
}

/**
 * Create test topic
 */
export function createTestTopic(name: string = "testtopic"): Topic {
  const encoder = new TextEncoder()
  const hash = keccak256(encoder.encode(name))
  return new Topic(hash)
}

/**
 * Create test owner address
 */
export function createTestOwner(): EthAddress {
  return createTestSigner().publicKey().address()
}

/**
 * Create test reference (32 bytes)
 */
export function createTestReference(value: number | bigint): Uint8Array {
  const ref = new Uint8Array(32)
  const view = new DataView(ref.buffer)
  view.setBigUint64(0, BigInt(value), false) // big-endian
  return ref
}

/**
 * Create test payload with timestamp
 */
export function createTestPayload(at: bigint): Uint8Array {
  const payload = new Uint8Array(8)
  const view = new DataView(payload.buffer)
  view.setBigUint64(0, at, false) // big-endian
  return payload
}

const BATCH_ID_LENGTH = 32
const INDEX_LENGTH = 8
const TIMESTAMP_LENGTH = 8
const SIGNATURE_LENGTH = 65
const ISSUER_LENGTH = 20
const SOC_IDENTIFIER_LENGTH = 32

/**
 * Create a mock Stamper for testing
 *
 * Returns an object with a stamp() method that produces a valid-looking
 * EnvelopeWithBatchId without performing real cryptographic operations.
 */
const MOCK_STAMPER_DEPTH = 24

/**
 * Create a mock Stamper for testing.
 *
 * Produces a valid-looking `EnvelopeWithBatchId` without the real stamper's
 * ECDSA signing, which dominates wall time when a test stamps in bulk.
 *
 * The return type is `Stamper`, not a bare object, so callers can pass it
 * straight into anything expecting one. It carries the whole public surface —
 * `signer`, `batchId`, `buckets`, `depth`, `maxSlot`, `getState` — because
 * `UtilizationAwareStamper` reads and writes `buckets` directly.
 */
export function createMockStamper(): Stamper {
  const batchId = new BatchId(new Uint8Array(BATCH_ID_LENGTH))
  const buckets = new Uint32Array(NUM_BUCKETS)
  return {
    signer: createTestSigner(),
    batchId,
    buckets,
    depth: MOCK_STAMPER_DEPTH,
    maxSlot: calculateMaxSlotsPerBucket(MOCK_STAMPER_DEPTH),
    // bee-js 13 stamps an address, not a chunk, and returns the typed byte
    // classes (`BatchId`, `Signature`, `EthAddress`) rather than raw arrays.
    // Use the real classes here so callers that reach for `.toUint8Array()`
    // behave the same against the mock as against a live stamper.
    stamp(_address: Uint8Array, _timestampMs?: number) {
      return {
        batchId,
        index: new Uint8Array(INDEX_LENGTH),
        timestamp: new Uint8Array(TIMESTAMP_LENGTH),
        signature: new Signature(new Uint8Array(SIGNATURE_LENGTH)),
        issuer: new EthAddress(new Uint8Array(ISSUER_LENGTH)),
      }
    },
    getState: () => buckets,
  }
}

/**
 * Mock fetch for SOC and chunk uploads
 *
 * Intercepts fetch calls to /soc/ and /chunks endpoints, storing data
 * in the provided MockChunkStore.
 *
 * @param store - Mock chunk store for persisting uploaded data
 * @param owner - Owner address for computing SOC addresses on /chunks uploads
 */
export function mockFetch(store?: MockChunkStore, owner?: EthAddress): void {
  const originalFetch = global.fetch

  global.fetch = async (url: string | URL | Request, init?: RequestInit) => {
    // Parse URL
    const urlStr = typeof url === "string" ? url : url.toString()

    // Check if it's a SOC upload
    if (urlStr.includes("/soc/")) {
      // Extract body data and SOC info from URL
      const body = init?.body as Uint8Array
      if (!body) {
        throw new Error("Missing body in SOC upload")
      }

      // Parse URL: /soc/{owner}/{id}?sig={signature}
      const parts = urlStr.split("/soc/")[1].split("/")
      const socOwner = parts[0]
      const idAndSig = parts[1].split("?sig=")
      const identifier = idAndSig[0]

      // Calculate SOC address: Keccak256(identifier || owner)
      const identifierBytes = hexToUint8Array(identifier)
      const reference = makeSOCAddress(identifierBytes, socOwner).toHex()

      // Build full SOC chunk data (identifier + signature + span + payload)
      // For mock purposes, we need to reconstruct the full SOC
      const signatureHex = idAndSig[1]
      const signatureBytes = hexToUint8Array(signatureHex)
      const fullSOCData = Bytes.concat(
        identifierBytes,
        signatureBytes,
        body, // This is span + payload
      )

      // Store in mock store if provided
      if (store) {
        await store.put(reference, fullSOCData)
      }

      return new Response(JSON.stringify({ reference }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }

    // Check if it's a chunk upload
    if (urlStr.includes("/chunks") && init?.method === "POST") {
      const body = init?.body as Uint8Array
      if (!body) {
        throw new Error("Missing body in chunk upload")
      }

      // SOC data starts with identifier (32 bytes)
      // Compute SOC address: Keccak256(identifier + owner)
      if (store && owner) {
        const identifier = body.slice(0, SOC_IDENTIFIER_LENGTH)
        const reference = makeSOCAddress(identifier, owner).toHex()
        await store.put(reference, body)
        return new Response(JSON.stringify({ reference }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }

      // Fallback: store by content hash
      const address = keccak256(body)
      const reference = uint8ArrayToHex(address)
      if (store) {
        await store.put(reference, body)
      }
      return new Response(JSON.stringify({ reference }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }

    // Fall back to original fetch for other URLs
    return originalFetch(url, init)
  }
}

/**
 * Restore original fetch
 */
export function restoreFetch(): void {
  // This is a simplified version - in production you'd want to properly restore
  // For now, tests should use the mocked version throughout
}
