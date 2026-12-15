// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Erasure-coded uploads (#307): parity chunks go out beside the data, the
 * level is written into the intermediates' spans, and the tree still reads
 * back through the chunk API.
 */

import { describe, it, expect, vi, afterEach } from "vitest"
import {
  decodeRedundancyLevel,
  getMaxShards,
  REPLICAS_OWNER,
  rsDecode,
} from "@ethersphere/core-sdk"
import { uploadData, uploadDataStream, type UploadTarget } from "./upload"
import { downloadDataWithChunkAPI, openDataStream } from "./download-data"
import { CHUNK_SIZE, estimateTotalChunks, replicaCount } from "./chunking"
import {
  MockBee,
  MockChunkStore,
  createMockStamper,
} from "./feeds/epochs/test-utils"
import { hexToUint8Array, uint8ArrayToHex } from "../utils/hex"
import { SPAN_SIZE, decryptChunkData } from "../chunk"

const LEVELS = [1, 2, 3, 4] as const
// Enough leaves for more than one batch at every level, so the tree has two
// levels of intermediates and a short last batch.
const LEAF_COUNT = 140
const PLAIN_REF_BYTES = 32
const ENCRYPTED_REF_BYTES = 64
// Fewer leaves than any level's batch: one root holds them and their parity
const BATCH_LEAVES = 10

function makeData(length: number): Uint8Array {
  const data = new Uint8Array(length)
  for (let i = 0; i < length; i++) data[i] = (i * 31 + 7) & 0xff
  return data
}

/** The `/soc` posts an upload makes: the root's replicas. */
function setup(): {
  bee: MockBee
  store: MockChunkStore
  target: UploadTarget
  socPosts: string[]
} {
  const store = new MockChunkStore()
  const bee = new MockBee(store)
  const socPosts: string[] = []
  vi.stubGlobal("fetch", async (url: string) => {
    socPosts.push(url)
    return new Response(undefined, { status: 201 })
  })
  return {
    bee,
    store,
    target: { mode: "stamper", bee, stamper: createMockStamper() },
    socPosts,
  }
}

function spanOf(chunk: Uint8Array): bigint {
  return new DataView(chunk.buffer, chunk.byteOffset).getBigUint64(0, true)
}

describe("uploadData with a redundancy level", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  for (const level of LEVELS) {
    for (const encrypted of [false, true]) {
      // A full batch plus one leaf: the lone leaf moves up to sit beside the
      // batch's intermediate (core-sdk#9, #10).
      const sizes = {
        "two levels": LEAF_COUNT * CHUNK_SIZE + 1,
        "a lone last leaf": getMaxShards(level, encrypted) * CHUNK_SIZE + 1,
      }
      for (const [shape, size] of Object.entries(sizes)) {
        it(`round-trips ${shape} at level ${level}, ${encrypted ? "encrypted" : "plain"}`, async () => {
          const { bee, target, socPosts } = setup()
          const data = makeData(size)
          const onProgress: number[] = []

          const { reference } = await uploadData(target, data, {
            redundancyLevel: level,
            encryptionKey: encrypted ? true : undefined,
            onProgress: ({ processed }) => onProgress.push(processed),
          })

          expect(await downloadDataWithChunkAPI(bee, reference)).toEqual(data)
          expect(socPosts).toHaveLength(replicaCount(level))
          for (const url of socPosts) {
            expect(url).toContain(`/soc/${uint8ArrayToHex(REPLICAS_OWNER)}/`)
          }
          // Parity and root replicas add to the chunks a level-0 tree sends.
          const sent = onProgress.at(-1) ?? 0
          expect(sent).toBeGreaterThan(
            estimateTotalChunks(data.length, encrypted),
          )
          expect(sent).toBeLessThanOrEqual(
            estimateTotalChunks(data.length, encrypted, level),
          )
        })
      }
    }

    it(`writes level ${level} into the root's span`, async () => {
      const { store, target } = setup()
      const data = makeData(LEAF_COUNT * CHUNK_SIZE)

      const { reference } = await uploadData(target, data, {
        redundancyLevel: level,
      })

      const root = await store.get(reference)
      expect(decodeRedundancyLevel(spanOf(root))).toEqual({
        level,
        span: BigInt(data.length),
      })
    })
  }

  it("wraps the chunk as stored in each replica", async () => {
    const SMALL_PAYLOAD = 300
    const { store, target } = setup()
    const bodies: number[] = []
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      bodies.push((init.body as Uint8Array).length)
      return new Response(undefined, { status: 201 })
    })

    const { reference } = await uploadData(target, makeData(SMALL_PAYLOAD), {
      redundancyLevel: 1,
    })

    const stored = await store.get(reference)
    expect(stored).toHaveLength(SPAN_SIZE + SMALL_PAYLOAD)
    expect(bodies).toEqual([stored.length, stored.length])
  })

  it("wraps the encrypted chunk in each replica of a root under the caller's key", async () => {
    const SMALL_PAYLOAD = 300
    const { store, target } = setup()
    const bodies: Uint8Array[] = []
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      bodies.push(init.body as Uint8Array)
      return new Response(undefined, { status: 201 })
    })
    const key = new Uint8Array(PLAIN_REF_BYTES).fill(7)

    const { reference } = await uploadData(target, makeData(SMALL_PAYLOAD), {
      redundancyLevel: 1,
      encryptionKey: key,
    })

    const address = reference.slice(0, PLAIN_REF_BYTES * 2)
    expect(reference).toBe(address + uint8ArrayToHex(key))
    const stored = await store.get(address)
    expect(bodies).toEqual([stored, stored])
  })

  it("sends a gateway's replicas direct, as every SOC, while the content keeps the gateway's default", async () => {
    const GATEWAY = "https://gateway.example"
    const deferredHeaders: (string | undefined)[] = []
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>
      deferredHeaders.push(headers["swarm-deferred-upload"])
      return url.includes("/soc/")
        ? new Response(undefined, { status: 201 })
        : Response.json({ reference: "ab".repeat(PLAIN_REF_BYTES) })
    })

    await uploadData(
      { mode: "subsidised", gatewayUrl: GATEWAY },
      makeData(CHUNK_SIZE),
      { redundancyLevel: 1 },
    )

    // A SOC goes direct unless the caller asks for deferred (#1026): a
    // deferred one is never replaced at its address
    expect(deferredHeaders).toEqual([
      undefined,
      ...Array.from({ length: replicaCount(1) }, () => "false"),
    ])
  })

  it("reports download progress within its total for an erasure-coded tree", async () => {
    const PARANOID = 4
    const { bee, target } = setup()
    const data = makeData(LEAF_COUNT * CHUNK_SIZE)
    const { reference } = await uploadData(target, data, {
      redundancyLevel: PARANOID,
    })

    const progress: { total: number; processed: number }[] = []
    await downloadDataWithChunkAPI(bee, reference, undefined, (p) =>
      progress.push(p),
    )

    for (const { total, processed } of progress) {
      expect(processed).toBeLessThanOrEqual(total)
    }
  })

  for (const level of LEVELS) {
    it(`streams two levels up and back down at level ${level}`, async () => {
      const { bee, target } = setup()
      const data = makeData(LEAF_COUNT * CHUNK_SIZE + 1)
      async function* source(): AsyncGenerator<Uint8Array> {
        yield data
      }
      const progress: number[] = []

      const { reference } = await uploadDataStream(target, source(), {
        redundancyLevel: level,
        size: data.length,
        onProgress: ({ processed }) => progress.push(processed),
      })

      // A batch goes out whole, so progress moves in steps of a batch
      expect(progress.length).toBeGreaterThan(1)
      const { size, leaves } = await openDataStream(bee, reference)
      expect(size).toBe(data.length)
      const read = new Uint8Array(size)
      let offset = 0
      for await (const leaf of leaves) {
        read.set(leaf, offset)
        offset += leaf.length
      }
      expect(offset).toBe(size)
      expect(read).toEqual(data)
    })
  }

  it("keeps a stream's progress within its total, replicas included", async () => {
    const PARANOID = 4
    const { target } = setup()
    async function* source(): AsyncGenerator<Uint8Array> {
      yield makeData(LEAF_COUNT * CHUNK_SIZE)
    }
    const progress: { total: number; processed: number }[] = []

    // No size: the total grows with what was sent
    await uploadDataStream(target, source(), {
      redundancyLevel: PARANOID,
      onProgress: (p) => progress.push(p),
    })

    expect(progress.length).toBeGreaterThan(0)
    for (const { total, processed } of progress) {
      expect(processed).toBeLessThanOrEqual(total)
    }
  })

  it("sends parity that rebuilds a lost data chunk", async () => {
    const { store, target } = setup()
    const level = 1
    // One batch of leaves under a single root, so the root's refs are the
    // leaves followed by their parity.
    const data = makeData(BATCH_LEAVES * CHUNK_SIZE)

    const { reference } = await uploadData(target, data, {
      redundancyLevel: level,
    })

    const root = await store.get(reference)
    const payload = root.subarray(SPAN_SIZE)
    const refs: string[] = []
    for (let i = 0; i * PLAIN_REF_BYTES < payload.length; i++) {
      const ref = payload.subarray(
        i * PLAIN_REF_BYTES,
        (i + 1) * PLAIN_REF_BYTES,
      )
      if (ref.every((byte) => byte === 0)) break
      refs.push(uint8ArrayToHex(ref))
    }
    const parities = refs.length - BATCH_LEAVES
    expect(parities).toBeGreaterThan(0)

    // External API: rsDecode marks a missing shard with null.
    const shards: (Uint8Array | null)[] = await Promise.all(
      refs.map(async (ref) => {
        const chunk = await store.get(ref)
        const padded = new Uint8Array(SPAN_SIZE + CHUNK_SIZE)
        padded.set(chunk)
        return padded
      }),
    )
    const lost = shards[0]
    shards[0] = null
    const rebuilt = rsDecode(shards, BATCH_LEAVES, parities)
    expect(rebuilt[0]).toEqual(lost)
  })

  it("sends parity that rebuilds a lost chunk of an encrypted tree", async () => {
    const { store, target } = setup()
    const level = 1
    const data = makeData(BATCH_LEAVES * CHUNK_SIZE)

    const { reference } = await uploadData(target, data, {
      redundancyLevel: level,
      encryptionKey: true,
    })

    // The root is encrypted: its key is the reference's second half
    const rootAddress = reference.slice(0, 2 * PLAIN_REF_BYTES)
    const rootKey = hexToUint8Array(reference.slice(2 * PLAIN_REF_BYTES))
    const root = decryptChunkData(rootKey, await store.get(rootAddress))
    const payload = root.subarray(SPAN_SIZE)
    // Data refs carry a key (64 bytes); parity goes out plain (32 bytes)
    const dataRefs = Array.from({ length: BATCH_LEAVES }, (_, i) =>
      payload.subarray(
        i * ENCRYPTED_REF_BYTES,
        i * ENCRYPTED_REF_BYTES + PLAIN_REF_BYTES,
      ),
    )
    const parityStart = BATCH_LEAVES * ENCRYPTED_REF_BYTES
    const parityRefs: Uint8Array[] = []
    for (
      let offset = parityStart;
      offset + PLAIN_REF_BYTES <= payload.length;
      offset += PLAIN_REF_BYTES
    ) {
      const ref = payload.subarray(offset, offset + PLAIN_REF_BYTES)
      if (ref.every((byte) => byte === 0)) break
      parityRefs.push(ref)
    }
    expect(parityRefs.length).toBeGreaterThan(0)

    // The code runs over the chunks as stored: the data chunks encrypted
    const shards: (Uint8Array | null)[] = await Promise.all(
      [...dataRefs, ...parityRefs].map(async (ref) => {
        const chunk = await store.get(uint8ArrayToHex(ref))
        const padded = new Uint8Array(SPAN_SIZE + CHUNK_SIZE)
        padded.set(chunk)
        return padded
      }),
    )
    const lost = shards[0]
    shards[0] = null
    const rebuilt = rsDecode(shards, BATCH_LEAVES, parityRefs.length)
    expect(rebuilt[0]).toEqual(lost)
  })
})
