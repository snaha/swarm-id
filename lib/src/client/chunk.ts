// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { SwarmIdClient } from "../swarm-id-client"
import type {
  ChunkUploadOptions,
  DownloadOptions,
  RequestOptions,
  UploadResult,
} from "../types"
import type { Reference } from "../schemas"

/** The client methods `ChunkNamespace` delegates to */
type ClientSlice = Pick<SwarmIdClient, "uploadChunk" | "downloadChunk">

/** Single content-addressed chunks: `client.chunk`, as bee-js 13's `bee.chunk` (#946). */
export class ChunkNamespace {
  private readonly client: ClientSlice

  constructor(client: ClientSlice) {
    this.client = client
  }

  /**
   * Uploads a single chunk to the Swarm network.
   *
   * Chunks are the fundamental unit of storage in Swarm (4KB each).
   * This method is useful for low-level operations or when implementing
   * custom chunking strategies.
   *
   * `data` is the chunk's payload, not a finished chunk: the proxy builds the
   * content-addressed chunk around it (span header, BMT address) and returns
   * that address. A chunk that already carries its span header is wrapped a
   * second time and stored under an address nothing else computes (#774). To
   * store a folder as a manifest, use `client.collection.upload`; to save a Mantaray
   * tree of your own, use `saveMantarayTreeRecursively` with `client.data.upload`.
   *
   * @param data - The chunk payload, 1 to 4096 bytes
   * @param options - Optional upload configuration
   * @param options.pin - Whether to pin the chunk locally (defaults to false; ignored on a subsidised gateway)
   * @param options.encrypt - Whether to encrypt the chunk (defaults to false)
   * @param options.tag - Tag ID for tracking upload progress
   * @param options.deferred - Whether to use deferred upload (defaults to false)
   * @param requestOptions - Optional request configuration (timeout, headers, endlesslyRetry). `timeout` replaces the client default for this call's whole round trip, not only the Bee request. Time queued behind another write on the same drive is not counted past its first second, and is unbounded: pass `requestOptions.signal` to cap it
   * @returns A promise resolving to the upload result
   * @returns return.reference - The Swarm reference (hash) of the uploaded chunk
   * @throws {Error} If the client is not initialized
   * @throws {Error} If the user is not authenticated or cannot upload
   * @throws {Error} If the request times out
   *
   * @example
   * ```typescript
   * const chunk = new Uint8Array(4096) // 4KB chunk
   * chunk.fill(0x42) // Fill with data
   * const result = await client.chunk.upload(chunk)
   * console.log('Chunk reference:', result.reference)
   * ```
   */
  upload(
    data: Uint8Array,
    options?: ChunkUploadOptions,
    requestOptions?: RequestOptions,
  ): Promise<UploadResult> {
    return this.client.uploadChunk(data, options, requestOptions)
  }

  /**
   * Downloads a single chunk from the Swarm network.
   *
   * Retrieves a chunk by its reference hash. This method is useful for
   * low-level operations or when implementing custom retrieval strategies.
   *
   * @param reference - The Swarm reference (hash) of the chunk to download
   * @param options - Optional download configuration
   * @param options.redundancyStrategy - Strategy for handling redundancy (0-3)
   * @param options.fallback - Whether to use fallback retrieval
   * @param options.timeoutMs - Download timeout in milliseconds
   * @param options.actPublisher - ACT publisher for encrypted content
   * @param options.actHistoryAddress - ACT history address for encrypted content
   * @param options.actTimestamp - ACT timestamp for encrypted content
   * @param requestOptions - Optional request configuration (timeout, headers, endlesslyRetry). `timeout` replaces the client default for this call's whole round trip, not only the Bee request
   * @returns A promise resolving to the chunk data as a Uint8Array
   * @throws {Error} If the client is not initialized
   * @throws {Error} If the reference is not found
   * @throws {Error} If the request times out
   *
   * @example
   * ```typescript
   * const chunk = await client.chunk.download('a1b2c3...')
   * console.log('Chunk size:', chunk.length)
   * ```
   */
  download(
    reference: Reference,
    options?: DownloadOptions,
    requestOptions?: RequestOptions,
  ): Promise<Uint8Array> {
    return this.client.downloadChunk(reference, options, requestOptions)
  }
}
