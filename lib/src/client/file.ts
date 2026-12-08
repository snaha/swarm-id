// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { SwarmIdClient } from "../swarm-id-client"
import type {
  DownloadOptions,
  FileData,
  FileDownload,
  RequestOptions,
  UploadInput,
  UploadOptions,
  UploadResult,
} from "../types"
import type { Reference } from "../schemas"

/** The client methods `FileNamespace` delegates to */
type ClientSlice = Pick<
  SwarmIdClient,
  "uploadFile" | "downloadFile" | "downloadFileStream"
>

/** One file in a manifest that carries its name and content type: `client.file`, as bee-js 13's `bee.file` (#946). */
export class FileNamespace {
  private readonly client: ClientSlice

  constructor(client: ClientSlice) {
    this.client = client
  }

  /**
   * Uploads a file to the Swarm network, wrapped in a manifest that carries
   * its name and content type. Read the reference back with
   * `client.file.download`. A gateway's `/bzz/<reference>/` is only for a plain
   * reference, uploaded with `encrypt: false`.
   *
   * Takes what `client.data.upload` takes: a `File` (from a file input), a
   * `Blob` or `ReadableStream`, read piece by piece and never held whole, or
   * plain bytes. A `File`'s name is used unless `name` overrides it. A
   * stream is handed back once read to the end; on failure or abort the
   * stream is cancelled. `requestOptions.timeout` means what it does for
   * `client.data.upload`.
   *
   * Content is encrypted unless `options.encrypt` is `false`, and the
   * manifest too — a 64-byte reference that carries the key — unless
   * `options.encrypt` or `options.encryptManifest` is `false`. The same rule
   * as `client.collection.upload`.
   *
   * @param file - The file to upload: a File, Blob, ReadableStream or Uint8Array
   * @param name - Optional filename (a File's own name if not provided)
   * @param options - Optional upload configuration
   * @param options.pin - Whether to pin the file locally (defaults to false; ignored on a subsidised gateway)
   * @param options.encrypt - Whether to encrypt the file content (defaults to true); `false` also leaves the manifest plain
   * @param options.encryptManifest - Whether to encrypt the manifest too (defaults to true); `false` gives a 32-byte reference over encrypted content
   * @param options.tag - Tag ID for tracking upload progress
   * @param options.deferred - Whether to use deferred upload (defaults to false)
   * @param requestOptions - Optional request configuration (timeout, headers, endlesslyRetry). `timeout` replaces the client default for this call's whole round trip, not only the Bee request. Time queued behind another write on the same drive is not counted past its first second, and is unbounded: pass `requestOptions.signal` to cap it
   * @returns A promise resolving to the upload result
   * @returns return.reference - The Swarm reference (hash) of the uploaded file
   * @returns return.tagUid - The tag UID if a tag was created
   * @throws {Error} If the client is not initialized
   * @throws {Error} If the user is not authenticated or cannot upload
   * @throws {Error} If the request times out
   *
   * @example
   * ```typescript
   * // From file input
   * const fileInput = document.querySelector('input[type="file"]')
   * const file = fileInput.files[0]
   * const result = await client.file.upload(file)
   *
   * // From Uint8Array with custom name
   * const data = new Uint8Array([...])
   * const result = await client.file.upload(data, 'document.pdf')
   * ```
   */
  upload(
    file: UploadInput,
    name?: string,
    options?: UploadOptions,
    requestOptions?: RequestOptions,
  ): Promise<UploadResult> {
    return this.client.uploadFile(file, name, options, requestOptions)
  }

  /**
   * Downloads a file from the Swarm network: the counterpart of
   * `client.file.upload`. It resolves a manifest, so a reference produced by
   * `client.data.upload` fails here inside the manifest parser; use
   * `client.data.download` for those.
   *
   * Returns both the file data and its original filename (if available).
   * For manifest references, an optional path can be specified to retrieve
   * a specific file from the manifest.
   *
   * @param reference - The Swarm reference (hash) of the file to download
   * @param path - Optional path within a manifest to retrieve a specific file
   * @param options - Optional download configuration
   * @param options.redundancyStrategy - Strategy for handling redundancy (0-3)
   * @param options.fallback - Whether to use fallback retrieval
   * @param options.timeoutMs - Download timeout in milliseconds
   * @param options.actPublisher - ACT publisher for encrypted content
   * @param options.actHistoryAddress - ACT history address for encrypted content
   * @param options.actTimestamp - ACT timestamp for encrypted content
   * @param requestOptions - Optional request configuration (timeout, headers, endlesslyRetry). `timeout` replaces the client default for this call's whole round trip, not only the Bee request
   * @returns A promise resolving to the file data object
   * @returns return.name - The filename
   * @returns return.data - The file contents as a Uint8Array
   * @throws {Error} If the client is not initialized
   * @throws {Error} If the reference is not found
   * @throws {Error} If the request times out
   *
   * @example
   * ```typescript
   * const file = await client.file.download('a1b2c3...')
   * console.log('Filename:', file.name)
   *
   * // Create download link
   * const blob = new Blob([file.data])
   * const url = URL.createObjectURL(blob)
   * ```
   */
  download(
    reference: Reference,
    path?: string,
    options?: DownloadOptions,
    requestOptions?: RequestOptions,
  ): Promise<FileData> {
    return this.client.downloadFile(reference, path, options, requestOptions)
  }

  /**
   * `client.file.download` for reading as the bytes arrive, so a large file is
   * never held whole on either side of the iframe: the manifest and the path
   * are resolved as there, then the content streams as from
   * `client.data.downloadReadable`, with the same contract.
   *
   * @param reference - The Swarm reference of the file's manifest
   * @param path - Optional path within the manifest; its index document if not given
   * @param requestOptions - Optional request configuration; `timeout` is how long the proxy may stay silent per piece
   * @returns The file's name, and its content's stream and length in bytes
   * @throws {Error} If the reference or the path is not found: before any stream exists
   *
   * @example
   * ```typescript
   * // The picker opens first: the click that allows it may no longer count
   * // after a slow lookup, and the proxy ends a stream left unread.
   * const handle = await window.showSaveFilePicker()
   * const { stream } = await client.file.downloadReadable(reference)
   * await stream.pipeTo(await handle.createWritable())
   * ```
   */
  downloadReadable(
    reference: Reference,
    path?: string,
    requestOptions?: RequestOptions,
  ): Promise<FileDownload> {
    return this.client.downloadFileStream(reference, path, requestOptions)
  }
}
