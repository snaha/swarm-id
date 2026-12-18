// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * An in-memory chunk store that stands in for Bee in the ACT adapter's
 * tests: uploads land in it at the address Bee would compute, downloads read
 * from it, and a chunk it does not hold is refused with Bee's 404.
 */

import { BeeResponseError } from "@ethersphere/bee-js"
import type { Bee, Stamper } from "@ethersphere/bee-js"
import {
  ActError,
  ChunkSplitter,
  PrivateKey,
  Reference,
} from "@ethersphere/core-sdk"
import type { ActChunkFetcher, ActChunkSink } from "@ethersphere/core-sdk"
import { calculateChunkAddress } from "../../chunk"
import type { ChunkCounter, UploadTarget } from "../upload"
import { createActForContent } from "./index"

const PRIVATE_KEY_BYTES = 32
const HTTP_NOT_FOUND = 404
const CONTENT_BYTES = 100

export interface ChunkStore {
  chunks: Map<string, Uint8Array>
  /** Every address a download asked for, in order */
  downloads: string[]
  bee: Bee
  counter: ChunkCounter
  target: UploadTarget
  /** Raw core-sdk I/O against the same store */
  fetch: ActChunkFetcher
  onChunk: ActChunkSink
  /** The stored chunk at an address, or Bee's 404 */
  read: (hex: string) => Promise<Uint8Array>
  /** What the node answers a download with: replace it to make it misbehave */
  serve: (hex: string) => Promise<Uint8Array>
}

export function createStore(): ChunkStore {
  const chunks = new Map<string, Uint8Array>()
  const downloads: string[] = []
  const read = async (hex: string): Promise<Uint8Array> => {
    const data = chunks.get(hex)
    if (!data) {
      throw new BeeResponseError(
        "GET",
        `http://bee.test/chunks/${hex}`,
        "Not Found",
        undefined,
        HTTP_NOT_FOUND,
        "Not Found",
      )
    }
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
        return store.serve(hex)
      },
    },
  } as unknown as Bee
  const counter: ChunkCounter = { chunks: 0 }
  const stamper = { stamp: () => ({}) } as unknown as Stamper
  const store: ChunkStore = {
    chunks,
    downloads,
    bee,
    counter,
    target: { mode: "stamper", bee, stamper, counter },
    fetch: (address) => read(address.toHex()),
    onChunk: async ({ address, data }) => {
      chunks.set(address.toHex(), data)
    },
    read,
    serve: read,
  }
  return store
}

export function key(seed: number): Uint8Array {
  const bytes = new Uint8Array(PRIVATE_KEY_BYTES)
  bytes[PRIVATE_KEY_BYTES - 1] = seed
  return bytes
}

export function compressed(privateKey: Uint8Array): string {
  return new PrivateKey(privateKey).publicKey().toCompressedHex()
}

export function hex(bytes: Uint8Array): string {
  return new Reference(bytes).toHex()
}

/**
 * Encrypted content in the store, as an upload leaves it: the returned
 * 64-byte reference resolves to a chunk the node serves.
 */
export async function storeContent(store: ChunkStore): Promise<Uint8Array> {
  const data = crypto.getRandomValues(new Uint8Array(CONTENT_BYTES))
  const reference = await ChunkSplitter.split(data, {
    encrypted: true,
    onChunk: store.onChunk,
  })
  return reference.toUint8Array()
}

/** The code of the `ActError` a call rejects with */
export async function actErrorCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof ActError) return error.code
    throw error
  }
  throw new Error("Expected an ActError, the call succeeded")
}

/** Publish stored content under a new ACT made out to `grantees` */
export async function publishContent(
  store: ChunkStore,
  publisher: Uint8Array,
  grantees: Uint8Array[],
) {
  const content = await storeContent(store)
  const result = await createActForContent(
    store.target,
    store.bee,
    content,
    publisher,
    grantees.map(compressed),
  )
  return { content, result }
}
