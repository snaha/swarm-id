// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { SwarmIdClient } from "../swarm-id-client"
import type {
  DataDownload,
  DownloadOptions,
  RequestOptions,
  UploadInput,
  UploadOptions,
  UploadResult,
} from "../types"
import type { Reference } from "../schemas"

/** The client methods `Data` delegates to */
type ClientSlice = Pick<
  SwarmIdClient,
  "uploadData" | "downloadData" | "downloadDataStream"
>

/** Raw bytes, with no manifest: `client.data`, as bee-js 13's `bee.data` (#946). */
export class Data {
  private readonly client: ClientSlice

  constructor(client: ClientSlice) {
    this.client = client
  }

  /**
   * Uploads raw binary data to the Swarm network.
   *
   * Read the returned reference back with `client.data.download`, or from a
   * gateway at `/bytes/<reference>`. It carries no manifest, so
   * `client.file.download` and `/bzz/` cannot resolve it.
   *
   * The data is uploaded using the authenticated user's postage stamp.
   * Progress can be tracked via the optional callback.
   *
   * Pass a `Blob`, `File` or `ReadableStream` for a large file: it is read
   * piece by piece, as fast as the node takes it, so it is never held whole.
   * `requestOptions.timeout` then bounds the proxy's silence (default: at
   * least 2 minutes), not the whole upload. The source may stay silent for 2
   * minutes, or a longer timeout up to 10 minutes whatever it asks, before the
   * upload fails with `timeout`: it holds the drive's write lock for every
   * other writer meanwhile. A stream
   * is locked while the upload reads it and handed back once read to the
   * end; on failure or abort the stream is cancelled.
   *
   * @param data - The bytes to upload: a Uint8Array, Blob, File or ReadableStream
   * @param options - Optional upload configuration
   * @param options.pin - Whether to pin the data locally (defaults to false; ignored on a subsidised gateway)
   * @param options.encrypt - Whether to encrypt the data (defaults to false)
   * @param options.tag - Tag ID for tracking upload progress
   * @param options.deferred - Whether to use deferred upload (defaults to false)
   * @param options.onProgress - Optional callback for tracking upload progress
   * @param requestOptions - Optional request configuration (timeout, headers, endlesslyRetry). `timeout` replaces the client default for this call's whole round trip, not only the Bee request. Time queued behind another write on the same drive is not counted past its first second, and is unbounded: pass `requestOptions.signal` to cap it
   * @returns A promise resolving to the upload result
   * @returns return.reference - The Swarm reference (hash) of the uploaded data
   * @returns return.tagUid - The tag UID if a tag was created
   * @throws {Error} If the client is not initialized
   * @throws {Error} If the user is not authenticated or cannot upload
   * @throws {Error} If the request times out
   *
   * @example
   * ```typescript
   * const data = new TextEncoder().encode('Hello, Swarm!')
   * const result = await client.data.upload(data, {
   *   encrypt: true,
   *   onProgress: (progress) => {
   *     console.log(`Progress: ${progress.processed}/${progress.total}`)
   *   },
   * })
   * console.log('Reference:', result.reference)
   * ```
   */
  upload(
    data: UploadInput,
    options?: UploadOptions,
    requestOptions?: RequestOptions,
  ): Promise<UploadResult> {
    return this.client.uploadData(data, options, requestOptions)
  }

  /**
   * Downloads raw binary data from the Swarm network: the counterpart of
   * `client.data.upload`. Pass an encrypted (128-hex) reference here rather
   * than putting it in a gateway URL — it contains the decryption key.
   *
   * @param reference - The Swarm reference (hash) of the data to download.
   *                    Can be 64 hex chars (32 bytes) or 128 hex chars (64 bytes for encrypted)
   * @param options - Optional download configuration
   * @param options.redundancyStrategy - Strategy for handling redundancy (0-3)
   * @param options.fallback - Whether to use fallback retrieval
   * @param options.timeoutMs - Download timeout in milliseconds
   * @param options.actPublisher - ACT publisher for encrypted content
   * @param options.actHistoryAddress - ACT history address for encrypted content
   * @param options.actTimestamp - ACT timestamp for encrypted content
   * @param requestOptions - Optional request configuration (timeout, headers, endlesslyRetry). `timeout` replaces the client default for this call's whole round trip, not only the Bee request
   * @returns A promise resolving to the downloaded data as a Uint8Array
   * @throws {Error} If the client is not initialized
   * @throws {Error} If the reference is not found
   * @throws {Error} If the request times out
   *
   * @example
   * ```typescript
   * const data = await client.data.download('a1b2c3...') // 64 char hex reference
   * const text = new TextDecoder().decode(data)
   * console.log('Downloaded:', text)
   * ```
   */
  download(
    reference: Reference,
    options?: DownloadOptions,
    requestOptions?: RequestOptions,
  ): Promise<Uint8Array> {
    return this.client.downloadData(reference, options, requestOptions)
  }

  /**
   * `client.data.download` for reading as the bytes arrive, so a large file is
   * never held whole on either side of the iframe. The returned stream is
   * pulled: it fetches one piece ahead of its reader and no further. Read it
   * to the end, or cancel it or abort `requestOptions.signal` to stop the
   * proxy.
   *
   * `requestOptions.timeout` is how long the proxy may stay silent per piece
   * (default: at least 2 minutes), not a bound on the whole download.
   *
   * @param reference - The Swarm reference of the data, 64 or 128 hex chars
   * @param requestOptions - Optional request configuration
   * @returns The content's stream and length in bytes
   * @throws {Error} If the reference is not found: before any stream exists
   *
   * @example
   * ```typescript
   * // `writable` is ready before the call: the proxy ends a stream left
   * // unread past the idle deadline.
   * const { stream, size } = await client.data.downloadReadable(reference)
   * await stream.pipeTo(writable)
   * ```
   */
  downloadReadable(
    reference: Reference,
    requestOptions?: RequestOptions,
  ): Promise<DataDownload> {
    return this.client.downloadDataStream(reference, requestOptions)
  }
}
