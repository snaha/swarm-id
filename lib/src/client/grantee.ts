// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { SwarmIdClient } from "../swarm-id-client"
import type {
  ActAddGranteesResult,
  ActRevokeGranteesResult,
  ActUploadOptions,
  ActUploadResult,
  DataDownload,
  DriveTargetOptions,
  RequestOptions,
  UploadInput,
} from "../types"

/** The client methods `Grantee` delegates to */
type ClientSlice = Pick<
  SwarmIdClient,
  | "actUploadData"
  | "actDownloadData"
  | "actDownloadDataStream"
  | "actAddGrantees"
  | "actRevokeGrantees"
  | "actGetGrantees"
>

/** ACT-protected content and its grantees: `client.grantee`, as bee-js 13's `bee.grantee` (#946). */
export class Grantee {
  private readonly client: ClientSlice

  constructor(client: ClientSlice) {
    this.client = client
  }

  /**
   * Uploads data with ACT (Access Control Tries) protection.
   *
   * This method encrypts the data and creates an ACT that controls who can decrypt it.
   * Only the specified grantees (and the publisher) can decrypt and access the data.
   *
   * @param data - The bytes to upload: a Uint8Array, Blob, File or ReadableStream, read as `client.data.upload` reads it; on failure or abort the stream is cancelled
   * @param grantees - Array of grantee public keys as compressed hex strings (33 bytes = 66 hex chars).
   *   A grantee is either another user's `appKey.publicKey` (that user in this app origin only) or
   *   their `identity.sharingPublicKey` (that user in every app they connect, #519)
   * @param options - Optional upload configuration
   * @param options.publisher - `"app"` (default) publishes with this origin's app key; `"identity"`
   *   publishes with the account-wide sharing key, so any of the user's apps can manage the grantees later
   * @param options.pin - Whether to pin the data locally (defaults to false; ignored on a subsidised gateway)
   * @param options.tag - Tag ID for tracking upload progress
   * @param options.deferred - Whether to use deferred upload (defaults to false)
   * @param options.onProgress - Optional callback for tracking upload progress
   * @param options.useWebSocket - Send the content over Bee's chunk stream, as `client.data.upload` does; the
   *   manifest and the ACT's own chunks go over HTTP
   * @param requestOptions - Optional request configuration (timeout, headers, endlesslyRetry). `timeout` replaces the client default for this call's whole round trip, not only the Bee request. Time queued behind another write on the same drive is not counted past its first second, and is unbounded: pass `requestOptions.signal` to cap it
   * @returns A promise resolving to the ACT upload result
   * @returns return.encryptedReference - The content reference sealed under the ACT: Bee's version-1
   *   ACT reference, 81 bytes (162 hex chars). Store it with the history reference
   * @returns return.timestamp - The ACT version `encryptedReference` was sealed under, in Unix seconds.
   *   Pass it back as the `timestamp` of a download to read that version
   * @returns return.actReference - The Swarm reference (hash) of the ACT manifest
   * @returns return.historyReference - The Swarm reference of the history manifest (use for future operations)
   * @returns return.granteeListReference - The publisher's encrypted grantee list, an 81-byte ACT reference
   * @returns return.publisherPubKey - The publisher's compressed public key (share with grantees)
   * @returns return.tagUid - The tag UID if a tag was created
   * @throws {Error} If the client is not initialized
   * @throws {Error} If the user is not authenticated or cannot upload
   * @throws {Error} If the request times out
   *
   * @example
   * ```typescript
   * const data = new TextEncoder().encode('Secret message')
   * const grantees = ['03a1b2c3...'] // Compressed public keys of allowed readers
   * const result = await client.grantee.upload(data, grantees, {
   *   onProgress: (progress) => {
   *     console.log(`Progress: ${progress.processed}/${progress.total}`)
   *   },
   * })
   * console.log('History Reference:', result.historyReference)
   * console.log('Encrypted Reference:', result.encryptedReference)
   * console.log('Publisher Public Key:', result.publisherPubKey)
   * ```
   */
  upload(
    data: UploadInput,
    grantees: string[],
    options?: ActUploadOptions,
    requestOptions?: RequestOptions,
  ): Promise<ActUploadResult> {
    return this.client.actUploadData(data, grantees, options, requestOptions)
  }

  /**
   * Downloads ACT-protected data from the Swarm network.
   *
   * This method decrypts the ACT to recover the content reference,
   * then downloads and returns the decrypted data. Only authorized
   * grantees (including the publisher) can successfully decrypt.
   *
   * @param encryptedReference - The encrypted reference from `client.grantee.upload` or `client.grantee.revoke`
   * @param historyReference - The history reference from `client.grantee.upload`, or any later one
   * @param publisherPubKey - The publisher's compressed public key from `client.grantee.upload`
   * @param timestamp - The ACT version to read, the `timestamp` the upload or revocation returned with
   *   `encryptedReference`. Without it the latest version is read, which reads a reference sealed before
   *   a later revocation wrongly: pass the timestamp for any reference that is not the latest
   * @param requestOptions - Optional request configuration (timeout, headers, endlesslyRetry). `timeout` replaces the client default for this call's whole round trip, not only the Bee request
   * @returns A promise resolving to the decrypted data as a Uint8Array
   * @throws {Error} If the client is not initialized
   * @throws {Error} If the user is not authorized to decrypt the ACT
   * @throws {Error} If the references are not found
   * @throws {Error} If the request times out
   *
   * @example
   * ```typescript
   * // Using the references from client.grantee.upload
   * const data = await client.grantee.download(
   *   encryptedReference,
   *   historyReference,
   *   publisherPubKey
   * )
   * const text = new TextDecoder().decode(data)
   * console.log('Decrypted:', text)
   * ```
   */
  download(
    encryptedReference: string,
    historyReference: string,
    publisherPubKey: string,
    timestamp?: number,
    requestOptions?: RequestOptions,
  ): Promise<Uint8Array> {
    return this.client.actDownloadData(
      encryptedReference,
      historyReference,
      publisherPubKey,
      timestamp,
      requestOptions,
    )
  }

  /**
   * `client.grantee.download` for reading as the bytes arrive. The same contract
   * as `client.data.downloadReadable`.
   *
   * @param encryptedReference - The encrypted reference from `client.grantee.upload` or `client.grantee.revoke`
   * @param historyReference - The history reference from `client.grantee.upload`, or any later one
   * @param publisherPubKey - The publisher's compressed public key from `client.grantee.upload`
   * @param timestamp - The ACT version to read, as for `client.grantee.download`; without it, the latest
   * @param requestOptions - Optional request configuration
   * @returns The content's stream and length in bytes
   * @throws {Error} If the user is not authorized to decrypt the ACT: before any stream exists
   */
  downloadReadable(
    encryptedReference: string,
    historyReference: string,
    publisherPubKey: string,
    timestamp?: number,
    requestOptions?: RequestOptions,
  ): Promise<DataDownload> {
    return this.client.actDownloadDataStream(
      encryptedReference,
      historyReference,
      publisherPubKey,
      timestamp,
      requestOptions,
    )
  }

  /**
   * Adds new grantees to an existing ACT.
   *
   * This method adds new public keys to the ACT's access list.
   * Only the publisher (original uploader) can add grantees.
   * Returns new references since Swarm content is immutable.
   *
   * @param historyReference - The current history reference
   * @param grantees - Array of new grantee public keys as compressed hex strings
   * @param options - Optional `batchID`: the drive the new history and grantee list go to (#862)
   * @param requestOptions - Optional request configuration (timeout, headers, endlesslyRetry). `timeout` replaces the client default for this call's whole round trip, not only the Bee request. Time queued behind another write on the same drive is not counted past its first second, and is unbounded: pass `requestOptions.signal` to cap it
   * @returns A promise resolving to the new references
   * @returns return.historyReference - The new history reference after adding grantees
   * @returns return.granteeListReference - The new grantee list reference
   * @returns return.actReference - The new ACT reference
   * @throws {Error} If the client is not initialized
   * @throws {Error} If the user is not the publisher
   * @throws {Error} If the request times out
   *
   * @example
   * ```typescript
   * const newGrantees = ['03d4e5f6...'] // New public keys to grant access
   * const result = await client.grantee.add(historyReference, newGrantees)
   * console.log('New History Reference:', result.historyReference)
   * // The access key is kept: the encrypted reference reads for the new grantees too
   * ```
   */
  add(
    historyReference: string,
    grantees: string[],
    options?: DriveTargetOptions,
    requestOptions?: RequestOptions,
  ): Promise<ActAddGranteesResult> {
    return this.client.actAddGrantees(
      historyReference,
      grantees,
      options,
      requestOptions,
    )
  }

  /**
   * Revokes grantees from an existing ACT.
   *
   * This method removes public keys from the ACT's access list and rotates the
   * access key, producing a new ACT/history without the revoked entries. The
   * content reference is sealed again under the new key: the returned
   * `encryptedReference` and `timestamp` replace the ones passed in.
   *
   * IMPORTANT: Revocation cannot un-share already-published content. History
   * is immutable, so the earlier `encryptedReference` stays readable, at its own
   * timestamp, to whoever was a grantee then. Revocation only stops access to
   * what is sealed afterwards.
   *
   * @param historyReference - The current history reference
   * @param encryptedReference - The reference returned by the latest upload or revoke, 162 hex chars
   *   (version 1): it is decrypted at the latest ACT version, and an earlier one, which decrypts
   *   there to a reference to nothing, is refused with code `invalid-request` before anything is
   *   written
   * @param revokeGrantees - Array of grantee public keys to revoke as compressed hex strings
   * @param options - Optional `batchID`: the drive the rotated history goes to (#862)
   * @param requestOptions - Optional request configuration (timeout, headers, endlesslyRetry). `timeout` replaces the client default for this call's whole round trip, not only the Bee request. Time queued behind another write on the same drive is not counted past its first second, and is unbounded: pass `requestOptions.signal` to cap it
   * @returns A promise resolving to the new references after revocation
   * @returns return.encryptedReference - The content reference sealed under the rotated key
   * @returns return.timestamp - The ACT version it was sealed under, in Unix seconds
   * @returns return.historyReference - The new history reference after revocation
   * @returns return.granteeListReference - The new grantee list reference
   * @returns return.actReference - The new ACT reference after revocation
   * @throws {Error} If the client is not initialized
   * @throws {Error} If the user is not the publisher
   * @throws {SwarmIdError} Code `invalid-request` if `encryptedReference` is not the latest one
   * @throws {Error} If the request times out
   *
   * @example
   * ```typescript
   * const revokeKeys = ['03a1b2c3...'] // Public keys to revoke
   * const result = await client.grantee.revoke(historyReference, encryptedReference, revokeKeys)
   * console.log('New History Reference:', result.historyReference)
   * // Keep result.encryptedReference and result.timestamp: they replace the earlier ones
   * ```
   */
  revoke(
    historyReference: string,
    encryptedReference: string,
    revokeGrantees: string[],
    options?: DriveTargetOptions,
    requestOptions?: RequestOptions,
  ): Promise<ActRevokeGranteesResult> {
    return this.client.actRevokeGrantees(
      historyReference,
      encryptedReference,
      revokeGrantees,
      options,
      requestOptions,
    )
  }

  /**
   * Retrieves the list of grantees from an ACT.
   *
   * Only the publisher (original uploader) can view the grantee list,
   * as it is encrypted with the publisher's key.
   *
   * @param historyReference - The history reference
   * @param requestOptions - Optional request configuration (timeout, headers, endlesslyRetry). `timeout` replaces the client default for this call's whole round trip, not only the Bee request
   * @returns A promise resolving to an array of grantee public keys as compressed hex strings
   * @throws {Error} If the client is not initialized
   * @throws {Error} If the user is not the publisher
   * @throws {Error} If the request times out
   *
   * @example
   * ```typescript
   * const grantees = await client.grantee.get(historyReference)
   * console.log('Current grantees:', grantees.length)
   * grantees.forEach(pubKey => console.log('  -', pubKey))
   * ```
   */
  get(
    historyReference: string,
    requestOptions?: RequestOptions,
  ): Promise<string[]> {
    return this.client.actGetGrantees(historyReference, requestOptions)
  }
}
