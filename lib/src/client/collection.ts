// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { SwarmIdClient } from "../swarm-id-client"
import type {
  CollectionEntry,
  CollectionFileInput,
  RequestOptions,
  UploadFilesOptions,
  UploadResult,
} from "../types"
import type { Reference } from "../schemas"

/** The client methods `Collection` delegates to */
type ClientSlice = Pick<SwarmIdClient, "uploadFiles" | "listFiles">

/** Folders, one manifest for many files: `client.collection`, as bee-js 13's `bee.collection` (#946). */
export class Collection {
  private readonly client: ClientSlice

  constructor(client: ClientSlice) {
    this.client = client
  }

  /**
   * Uploads a folder as one manifest (#750): a fork per file with its path and
   * content type, which a gateway serves at `/bzz/<reference>/<path>` when the
   * folder is plain (`encrypt: false`). Takes what bee-js takes — the
   * `FileList` of a `webkitdirectory` input or a dropped directory, a `File[]`,
   * or `{ path, file }` pairs for a folder the app assembled itself. A `File`'s
   * path is its `webkitRelativePath` minus the picked folder's own name, or its
   * name.
   *
   * Content is encrypted unless `options.encrypt` is `false`, and the
   * manifest too — a 64-byte root reference — unless `options.encrypt` or
   * `options.encryptManifest` is `false`. Name `options.indexDocument` for
   * the bare `/bzz/<reference>/` to serve a file. Read a folder back with
   * `client.collection.list` and `client.data.download` per entry, or one file with
   * `client.file.download` and its path.
   *
   * Each file is read piece by piece when the upload gets to it, one file at
   * a time, so a folder is never held whole on either side of the iframe. A
   * file that cannot be read therefore fails the upload only when the upload
   * gets to it, after the earlier files' chunks are already stamped.
   * `requestOptions.timeout` is how long the proxy may stay silent, and a
   * file may stay silent for 2 minutes, or a longer timeout up to 10 minutes,
   * as for a `Blob` given to `client.data.upload`.
   *
   * @param files - The folder's files
   * @param options - Optional upload configuration; `onProgress` counts files, `useWorkers` / `workerCount` stamp in a pool as with `client.data.upload`
   * @param requestOptions - Optional request configuration (timeout, headers, endlesslyRetry). `timeout` is how long the proxy may stay silent, as above. Time queued behind another write on the same drive is not counted past its first second, and is unbounded: pass `requestOptions.signal` to cap it
   * @returns A promise resolving to the upload result
   * @returns return.reference - The Swarm reference of the manifest
   * @returns return.tagUid - The tag UID if a tag was created
   * @throws {Error} If the client is not initialized
   * @throws {Error} If the user is not authenticated or cannot upload
   * @throws {Error} If two files share a path
   * @throws {Error} If the request times out
   *
   * @example
   * ```typescript
   * // <input type="file" webkitdirectory>
   * const { reference } = await client.collection.upload(input.files, {
   *   indexDocument: 'index.html',
   * })
   * // or assembled by the app
   * await client.collection.upload([{ path: 'a/b.txt', file: new Blob(['hi']) }])
   * ```
   */
  upload(
    files: FileList | Iterable<File | CollectionFileInput>,
    options?: UploadFilesOptions,
    requestOptions?: RequestOptions,
  ): Promise<UploadResult> {
    return this.client.uploadFiles(files, options, requestOptions)
  }

  /**
   * Lists the files of a manifest uploaded with `client.collection.upload` (or any
   * manifest): each entry's path, content type, and the reference of its
   * content, which `client.data.download` reads.
   *
   * @param reference - The Swarm reference of the manifest
   * @param requestOptions - Optional request configuration (timeout, headers, endlesslyRetry)
   * @returns A promise resolving to the entries, the index-document fork excluded
   * @throws {Error} If the client is not initialized
   * @throws {Error} If the reference is not a manifest or is not found
   * @throws {Error} If the request times out
   *
   * @example
   * ```typescript
   * for (const { path, reference } of await client.collection.list(root)) {
   *   const data = await client.data.download(reference)
   * }
   * ```
   */
  list(
    reference: Reference,
    requestOptions?: RequestOptions,
  ): Promise<CollectionEntry[]> {
    return this.client.listFiles(reference, requestOptions)
  }
}
