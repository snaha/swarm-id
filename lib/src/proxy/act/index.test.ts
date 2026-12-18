// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The ACT adapter over core-sdk's `Act`, run against an in-memory chunk
 * store that stands in for Bee: uploads land in it at the address Bee would
 * compute, downloads read from it.
 */

import { describe, it, expect } from "vitest"
import type { Bee, Stamper } from "@ethersphere/bee-js"
import {
  Act,
  ActError,
  ActReference,
  PrivateKey,
  Reference,
} from "@ethersphere/core-sdk"
import type { ActChunkFetcher, ActChunkSink } from "@ethersphere/core-sdk"
import { calculateChunkAddress } from "../../chunk"
import type { ChunkCounter, UploadTarget } from "../upload"
import {
  addGranteesToAct,
  createActForContent,
  decryptActReference,
  getGranteesFromAct,
  revokeGranteesFromAct,
} from "./index"
import type { ActKeyCandidate } from "./index"

const PLAIN_REFERENCE_BYTES = 32
const ENCRYPTED_REFERENCE_BYTES = 64
const COMPRESSED_PUBLIC_KEY_BYTES = 33
const PRIVATE_KEY_BYTES = 32

interface ChunkStore {
  chunks: Map<string, Uint8Array>
  /** Every address a download asked for, in order */
  downloads: string[]
  bee: Bee
  counter: ChunkCounter
  target: UploadTarget
  /** Raw core-sdk I/O against the same store */
  fetch: ActChunkFetcher
  onChunk: ActChunkSink
}

function createStore(): ChunkStore {
  const chunks = new Map<string, Uint8Array>()
  const downloads: string[] = []
  const read = (hex: string): Uint8Array => {
    const data = chunks.get(hex)
    if (!data) throw new Error(`Chunk not found: ${hex}`)
    return data
  }
  const bee = {
    url: "http://bee.test",
    chunk: {
      async upload(_envelope: unknown, data: Uint8Array) {
        const address = calculateChunkAddress(data)
        chunks.set(address.toHex(), data)
        return { reference: address }
      },
      async download(reference: string | Uint8Array | Reference) {
        const hex = new Reference(reference).toHex()
        downloads.push(hex)
        return read(hex)
      },
    },
  } as unknown as Bee
  const counter: ChunkCounter = { chunks: 0 }
  const stamper = { stamp: () => ({}) } as unknown as Stamper
  return {
    chunks,
    downloads,
    bee,
    counter,
    target: { mode: "stamper", bee, stamper, counter },
    fetch: async (address) => read(address.toHex()),
    onChunk: async ({ address, data }) => {
      chunks.set(address.toHex(), data)
    },
  }
}

function key(seed: number): Uint8Array {
  const bytes = new Uint8Array(PRIVATE_KEY_BYTES)
  bytes[PRIVATE_KEY_BYTES - 1] = seed
  return bytes
}

function compressed(privateKey: Uint8Array): string {
  return new PrivateKey(privateKey).publicKey().toCompressedHex()
}

function randomReference(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(ENCRYPTED_REFERENCE_BYTES))
}

function hex(bytes: Uint8Array): string {
  return new Reference(bytes).toHex()
}

async function actErrorCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof ActError) return error.code
    throw error
  }
  throw new Error("Expected an ActError, the call succeeded")
}

const publisher = key(10)
const grantee = key(11)
const other = key(12)
const stranger = key(13)

async function upload(store: ChunkStore, grantees: Uint8Array[]) {
  const content = randomReference()
  const result = await createActForContent(
    store.target,
    store.bee,
    content,
    publisher,
    grantees.map(compressed),
  )
  return { content, result }
}

describe("createActForContent and decryptActReference", () => {
  it("lets a grantee and the publisher read, and refuses a stranger", async () => {
    const store = createStore()
    const { content, result } = await upload(store, [grantee])
    const read = (reader: Uint8Array) =>
      decryptActReference(
        store.bee,
        result.encryptedReference,
        result.historyReference,
        result.publisherPubKey,
        reader,
      )

    expect(await read(grantee)).toBe(hex(content))
    expect(await read(publisher)).toBe(hex(content))
    expect(await actErrorCode(read(stranger))).toBe("NOT_A_GRANTEE")
  })

  it("returns Bee's version-1 formats", async () => {
    const store = createStore()
    const { result } = await upload(store, [grantee])

    const encrypted = new ActReference(result.encryptedReference)
    expect(encrypted.length).toBe(ActReference.LENGTH)
    expect(encrypted.isLegacy()).toBe(false)
    const granteeList = new ActReference(result.granteeListReference)
    expect(granteeList.length).toBe(ActReference.LENGTH)
    expect(granteeList.isLegacy()).toBe(false)
    expect(new Reference(result.historyReference).length).toBe(
      PLAIN_REFERENCE_BYTES,
    )
    expect(new Reference(result.actReference).length).toBe(
      PLAIN_REFERENCE_BYTES,
    )
    expect(result.publisherPubKey).toBe(compressed(publisher))
    expect(result.publisherPubKey.length).toBe(COMPRESSED_PUBLIC_KEY_BYTES * 2)
  })

  it("returns the version's timestamp, and a read at it succeeds", async () => {
    const store = createStore()
    const { content, result } = await upload(store, [grantee])

    expect(typeof result.timestamp).toBe("number")
    expect(Number.isSafeInteger(result.timestamp)).toBe(true)
    expect(
      await decryptActReference(
        store.bee,
        result.encryptedReference,
        result.historyReference,
        result.publisherPubKey,
        grantee,
        result.timestamp,
      ),
    ).toBe(hex(content))
  })

  it("uploads with no grantees, and then lists none", async () => {
    const store = createStore()
    const { content, result } = await upload(store, [])

    expect(
      await getGranteesFromAct(store.bee, result.historyReference, publisher),
    ).toEqual([])
    expect(
      await decryptActReference(
        store.bee,
        result.encryptedReference,
        result.historyReference,
        result.publisherPubKey,
        publisher,
      ),
    ).toBe(hex(content))
  })

  it("counts the chunks it uploads on the target", async () => {
    const store = createStore()
    await upload(store, [grantee])
    expect(store.counter.chunks).toBeGreaterThan(0)
    expect(store.counter.chunks).toBe(store.chunks.size)
  })
})

describe("addGranteesToAct", () => {
  it("lets the new grantee read the original reference at the latest version", async () => {
    const store = createStore()
    const { content, result } = await upload(store, [grantee])

    const added = await addGranteesToAct(
      store.target,
      store.bee,
      result.historyReference,
      publisher,
      [compressed(other)],
    )

    expect(added.historyReference).not.toBe(result.historyReference)
    expect(
      await decryptActReference(
        store.bee,
        result.encryptedReference,
        added.historyReference,
        result.publisherPubKey,
        other,
      ),
    ).toBe(hex(content))
    const listed = await getGranteesFromAct(
      store.bee,
      added.historyReference,
      publisher,
    )
    expect(listed.sort()).toEqual(
      [compressed(grantee), compressed(other)].sort(),
    )
    expect(listed).not.toContain(compressed(publisher))
  })
})

describe("revokeGranteesFromAct", () => {
  it("re-seals the reference under the rotated key, readable by those who remain", async () => {
    const store = createStore()
    const { content, result } = await upload(store, [grantee, other])

    const revoked = await revokeGranteesFromAct(
      store.target,
      store.bee,
      result.historyReference,
      result.encryptedReference,
      publisher,
      [compressed(other)],
    )
    const read = (
      reader: Uint8Array,
      encryptedReference: string,
      timestamp?: number,
    ) =>
      decryptActReference(
        store.bee,
        encryptedReference,
        revoked.historyReference,
        result.publisherPubKey,
        reader,
        timestamp,
      )

    expect(revoked.encryptedReference).not.toBe(result.encryptedReference)
    expect(typeof revoked.timestamp).toBe("number")
    expect(revoked.timestamp).toBeGreaterThan(result.timestamp)
    expect(await read(grantee, revoked.encryptedReference)).toBe(hex(content))
    expect(await actErrorCode(read(other, revoked.encryptedReference))).toBe(
      "NOT_A_GRANTEE",
    )
    expect(
      await read(grantee, result.encryptedReference, result.timestamp),
    ).toBe(hex(content))
    expect(
      await getGranteesFromAct(store.bee, revoked.historyReference, publisher),
    ).toEqual([compressed(grantee)])
  })
})

describe("candidate keys, reading", () => {
  it("reads with the second candidate when it is the one the ACT names", async () => {
    const store = createStore()
    const { content, result } = await upload(store, [grantee])

    expect(
      await decryptActReference(
        store.bee,
        result.encryptedReference,
        result.historyReference,
        result.publisherPubKey,
        [stranger, grantee],
      ),
    ).toBe(hex(content))
  })

  it("fails with a denied candidate's error exactly when the ACT names it", async () => {
    const store = createStore()
    const { content, result } = await upload(store, [grantee])
    const denied = new Error("denied")
    const read = (candidates: ActKeyCandidate[]) =>
      decryptActReference(
        store.bee,
        result.encryptedReference,
        result.historyReference,
        result.publisherPubKey,
        candidates,
      )

    await expect(
      read([stranger, { privateKey: grantee, denied }]),
    ).rejects.toBe(denied)
    expect(await read([{ privateKey: stranger, denied }, grantee])).toBe(
      hex(content),
    )
  })

  it("downloads the history root once across candidates", async () => {
    const store = createStore()
    const { result } = await upload(store, [grantee])
    store.downloads.length = 0

    await decryptActReference(
      store.bee,
      result.encryptedReference,
      result.historyReference,
      result.publisherPubKey,
      [stranger, grantee],
    )

    expect(
      store.downloads.filter((address) => address === result.historyReference),
    ).toHaveLength(1)
  })
})

describe("candidate keys, publishing", () => {
  it("adds and revokes with whichever candidate published the ACT", async () => {
    const store = createStore()
    const { result } = await upload(store, [grantee])

    const added = await addGranteesToAct(
      store.target,
      store.bee,
      result.historyReference,
      [other, publisher],
      [compressed(stranger)],
    )
    const revoked = await revokeGranteesFromAct(
      store.target,
      store.bee,
      added.historyReference,
      result.encryptedReference,
      [other, publisher],
      [compressed(stranger)],
    )

    expect(
      await getGranteesFromAct(store.bee, revoked.historyReference, [
        other,
        publisher,
      ]),
    ).toEqual([compressed(grantee)])
  })

  it("refuses a denied publisher with its error and writes nothing", async () => {
    const store = createStore()
    const { result } = await upload(store, [grantee])
    const denied = new Error("denied")
    const candidates: ActKeyCandidate[] = [
      other,
      { privateKey: publisher, denied },
    ]
    const before = store.counter.chunks
    const stored = store.chunks.size

    await expect(
      addGranteesToAct(
        store.target,
        store.bee,
        result.historyReference,
        candidates,
        [compressed(stranger)],
      ),
    ).rejects.toBe(denied)
    await expect(
      revokeGranteesFromAct(
        store.target,
        store.bee,
        result.historyReference,
        result.encryptedReference,
        candidates,
        [compressed(grantee)],
      ),
    ).rejects.toBe(denied)
    await expect(
      getGranteesFromAct(store.bee, result.historyReference, candidates),
    ).rejects.toBe(denied)
    expect(store.counter.chunks).toBe(before)
    expect(store.chunks.size).toBe(stored)
  })

  it("refuses when no candidate published the ACT", async () => {
    const store = createStore()
    const { result } = await upload(store, [grantee])

    expect(
      await actErrorCode(
        addGranteesToAct(
          store.target,
          store.bee,
          result.historyReference,
          [other, grantee],
          [compressed(stranger)],
        ),
      ),
    ).toBe("NOT_PUBLISHER")
    expect(
      await actErrorCode(
        revokeGranteesFromAct(
          store.target,
          store.bee,
          result.historyReference,
          result.encryptedReference,
          [other, grantee],
          [compressed(grantee)],
        ),
      ),
    ).toBe("NOT_PUBLISHER")
    expect(
      await actErrorCode(
        getGranteesFromAct(store.bee, result.historyReference, [
          other,
          grantee,
        ]),
      ),
    ).toBe("NOT_PUBLISHER")
  })
})

describe("interop with core-sdk's Act", () => {
  it("reads a share core-sdk made", async () => {
    const store = createStore()
    const content = randomReference()
    const { history } = await Act.updateGrantees({
      privateKey: publisher,
      add: [compressed(grantee)],
      fetch: store.fetch,
      onChunk: store.onChunk,
    })
    const sealed = await Act.encryptReference({
      privateKey: publisher,
      reference: content,
      history,
      fetch: store.fetch,
    })

    expect(
      await decryptActReference(
        store.bee,
        sealed.reference.toHex(),
        sealed.history.toHex(),
        compressed(publisher),
        grantee,
      ),
    ).toBe(hex(content))
  })

  it("makes a share core-sdk reads", async () => {
    const store = createStore()
    const { content, result } = await upload(store, [grantee])

    const reference = await Act.decryptReference({
      privateKey: grantee,
      publisher: result.publisherPubKey,
      reference: result.encryptedReference,
      history: result.historyReference,
      fetch: store.fetch,
    })

    expect(reference.toHex()).toBe(hex(content))
  })
})
