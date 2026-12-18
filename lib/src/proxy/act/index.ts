// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * ACT (Access Control Tries) over core-sdk's `Act`, in Bee's format: the
 * history and the ACT are plain chunks, the grantee list is encrypted, and a
 * reference published under the ACT is Bee's 81-byte version 1.
 *
 * This module adds what a proxy session needs around it: chunk I/O through
 * the session's Bee node and upload target, and the candidate keys a session
 * holds without knowing which one a share names.
 */

import {
  Act,
  ActError,
  ActReference,
  PrivateKey,
  Reference,
} from "@ethersphere/core-sdk"
import type { ActChunkFetcher, ActChunkSink } from "@ethersphere/core-sdk"
import type { BeeRequestOptions, UploadOptions } from "@ethersphere/bee-js"
import { SwarmIdError } from "../../errors"
import { uploadChunk, type UploadTarget } from "../upload"
import { isChunkAbsent, type ChunkDownloader } from "../download-data"

/** A content reference starts with the address of its root chunk */
const CHUNK_ADDRESS_BYTES = 32

/** What an ACT write takes of the upload options */
export type ActWriteOptions = Pick<UploadOptions, "pin" | "deferred" | "tag">

/**
 * The private keys one session may read or publish with. A proxy holds two —
 * the origin-bound app key and the account-wide sharing key (#519) — and does
 * not know which one a share was made out to, so every reader/publisher entry
 * point takes candidates and uses the one the ACT names.
 *
 * A candidate may be **denied** (#885): it is still tried, and when it is the
 * one the ACT names the call fails with that error instead of succeeding. So
 * a share made out to a key the user has switched off reads as a permission
 * problem, not as "not a grantee". A denied candidate never writes.
 */
export type ActKeyCandidate =
  | Uint8Array
  | { privateKey: Uint8Array; denied: Error }
export type ActKeyCandidates = ActKeyCandidate | ActKeyCandidate[]

interface Candidate {
  privateKey: Uint8Array
  denied: Error | undefined
}

function candidateKeys(keys: ActKeyCandidates): Candidate[] {
  return (Array.isArray(keys) ? keys : [keys]).map((key) =>
    key instanceof Uint8Array
      ? { privateKey: key, denied: undefined }
      : { privateKey: key.privateKey, denied: key.denied },
  )
}

function isActError(error: unknown, code: ActError["code"]): boolean {
  return error instanceof ActError && error.code === code
}

function compressedPublicKey(privateKey: Uint8Array): string {
  return new PrivateKey(privateKey).publicKey().toCompressedHex()
}

/**
 * Chunk reads for one ACT operation, each chunk fetched once: trying several
 * candidate keys reads the history and the ACT once. `chunks` is the cache,
 * which {@link chunkWriter} fills with what it writes.
 */
function chunkReader(
  bee: ChunkDownloader,
  requestOptions: BeeRequestOptions | undefined,
  signal?: AbortSignal,
): { fetch: ActChunkFetcher; chunks: Map<string, Promise<Uint8Array>> } {
  const chunks = new Map<string, Promise<Uint8Array>>()
  const options = signal ? { ...requestOptions, signal } : requestOptions

  const fetch: ActChunkFetcher = (address: Reference) => {
    const hex = address.toHex()
    const known = chunks.get(hex)
    if (known) return known
    const download = bee.chunk.download(hex, undefined, options)
    chunks.set(hex, download)
    download.catch(() => chunks.delete(hex))
    return download
  }

  return { fetch, chunks }
}

/**
 * Chunk I/O for one ACT write: chunks are stamped and uploaded through the
 * target, and read back from what was written, so a step that reads what the
 * one before it wrote does not depend on the node serving it yet.
 */
function chunkWriter(
  target: UploadTarget,
  bee: ChunkDownloader,
  options: ActWriteOptions | undefined,
  requestOptions: BeeRequestOptions | undefined,
): { fetch: ActChunkFetcher; onChunk: ActChunkSink } {
  const { fetch, chunks } = chunkReader(bee, requestOptions, target.signal)

  const onChunk: ActChunkSink = async ({ address, data }) => {
    chunks.set(address.toHex(), Promise.resolve(data))
    await uploadChunk(target, data, {
      pin: options?.pin,
      deferred: options?.deferred,
      tag: options?.tag,
    })
  }

  return { fetch, onChunk }
}

/**
 * The candidate that published the ACT, and its grantee list. Each candidate
 * is asked for the grantee list, which only the publisher can read and which
 * writes nothing: a denied candidate is found out before it could write.
 * With none the publisher, the last `NOT_PUBLISHER` reaches the caller.
 */
async function findPublisher(
  keys: ActKeyCandidates,
  history: string,
  fetch: ActChunkFetcher,
): Promise<{ privateKey: Uint8Array; grantees: string[] }> {
  let refusal: unknown = new ActError(
    "NOT_PUBLISHER",
    "No key of this session published the ACT",
  )
  for (const { privateKey, denied } of candidateKeys(keys)) {
    try {
      const grantees = await Act.getGrantees({ privateKey, history, fetch })
      if (denied) throw denied
      return {
        privateKey,
        grantees: grantees.map((key) => key.toCompressedHex()),
      }
    } catch (error) {
      if (!isActError(error, "NOT_PUBLISHER")) throw error
      refusal = error
    }
  }
  throw refusal
}

/** Result of an ACT upload */
export interface ActUploadResult {
  /** Bee's version-1 ACT reference of the content reference (81 bytes) */
  encryptedReference: string
  /** History root: the ACT's versions over time */
  historyReference: string
  /** The publisher's encrypted grantee list (an 81-byte ACT reference) */
  granteeListReference: string
  /** Compressed public key, for grantees to read with */
  publisherPubKey: string
  /** The latest ACT */
  actReference: string
  /** The ACT version `encryptedReference` was sealed under, Unix seconds */
  timestamp: number
}

/** Result of a grantee change */
export interface ActGranteeModifyResult {
  historyReference: string
  granteeListReference: string
  actReference: string
}

/**
 * Result of a revocation: the content reference sealed again under the
 * rotated access key, and the version it was sealed under.
 */
export interface ActRevocationResult extends ActGranteeModifyResult {
  encryptedReference: string
  timestamp: number
}

/**
 * Publish `contentReference` (64 bytes: core-sdk refuses an unencrypted
 * reference) under a new ACT made out to `grantees`, compressed public keys
 * in hex. The publisher reads it too.
 */
export async function createActForContent(
  target: UploadTarget,
  bee: ChunkDownloader,
  contentReference: Uint8Array,
  publisherPrivateKey: Uint8Array,
  grantees: string[],
  options?: ActWriteOptions,
  requestOptions?: BeeRequestOptions,
): Promise<ActUploadResult> {
  const io = chunkWriter(target, bee, options, requestOptions)
  const updated = await Act.updateGrantees({
    privateKey: publisherPrivateKey,
    add: grantees,
    ...io,
  })
  const sealed = await Act.encryptReference({
    privateKey: publisherPrivateKey,
    reference: contentReference,
    history: updated.history,
    fetch: io.fetch,
  })

  return {
    encryptedReference: sealed.reference.toHex(),
    historyReference: sealed.history.toHex(),
    granteeListReference: updated.granteeList.toHex(),
    publisherPubKey: compressedPublicKey(publisherPrivateKey),
    actReference: updated.act.toHex(),
    timestamp: Number(sealed.timestamp),
  }
}

/**
 * Decrypt a reference published under an ACT, with the first candidate the
 * ACT names: as a grantee of `publisherPubKeyHex`, or as the publisher
 * itself. Without `timestamp` the latest version decrypts, which is the
 * version an upload or a revocation returns its reference for.
 *
 * @returns The content reference, 64 bytes in hex
 */
export async function decryptActReference(
  bee: ChunkDownloader,
  encryptedReference: string,
  historyReference: string,
  publisherPubKeyHex: string,
  readerPrivateKeys: ActKeyCandidates,
  timestamp?: number,
  requestOptions?: BeeRequestOptions,
): Promise<string> {
  const { fetch } = chunkReader(bee, requestOptions)
  let refusal: unknown = new ActError(
    "NOT_A_GRANTEE",
    "No key of this session is named by the ACT",
  )
  for (const { privateKey, denied } of candidateKeys(readerPrivateKeys)) {
    const own = compressedPublicKey(privateKey)
    const peers = own === publisherPubKeyHex ? [own] : [publisherPubKeyHex, own]
    for (const publisher of peers) {
      try {
        const reference = await Act.decryptReference({
          privateKey,
          publisher,
          reference: encryptedReference,
          history: historyReference,
          timestamp,
          fetch,
        })
        if (denied) throw denied
        return reference.toHex()
      } catch (error) {
        if (!isActError(error, "NOT_A_GRANTEE")) throw error
        refusal = error
      }
    }
  }
  throw refusal
}

/**
 * Add grantees to an ACT. The access key stays: every reference published
 * under it reads for the new grantees at the latest version.
 */
export async function addGranteesToAct(
  target: UploadTarget,
  bee: ChunkDownloader,
  historyReference: string,
  publisherCandidates: ActKeyCandidates,
  grantees: string[],
  options?: ActWriteOptions,
  requestOptions?: BeeRequestOptions,
): Promise<ActGranteeModifyResult> {
  const io = chunkWriter(target, bee, options, requestOptions)
  const { privateKey } = await findPublisher(
    publisherCandidates,
    historyReference,
    io.fetch,
  )
  const updated = await Act.updateGrantees({
    privateKey,
    history: historyReference,
    add: grantees,
    ...io,
  })

  return {
    historyReference: updated.history.toHex(),
    granteeListReference: updated.granteeList.toHex(),
    actReference: updated.act.toHex(),
  }
}

/**
 * Refuse a revocation of a reference that does not resolve. A reference
 * sealed under an earlier ACT version still decrypts at the latest one, to
 * a wrong 64-byte reference nothing tells apart from the right one; sealing
 * that again would hand back a reference to nothing. The content's root
 * chunk is asked for: a node that does not have it refuses the revocation,
 * any other failure reaches the caller as it is.
 */
async function assertContentResolves(
  content: Reference,
  fetch: ActChunkFetcher,
): Promise<void> {
  const root = new Reference(
    content.toUint8Array().slice(0, CHUNK_ADDRESS_BYTES),
  )
  try {
    await fetch(root)
  } catch (error) {
    if (!isChunkAbsent(error)) throw error
    throw new SwarmIdError(
      "invalid-request",
      "The encryptedReference does not decrypt to content at the latest ACT version: pass the encryptedReference the latest upload or revoke returned",
      { cause: error },
    )
  }
}

/**
 * Revoke grantees from an ACT. Revocation rotates the access key, so the
 * content reference is decrypted at the latest version and sealed again
 * under the new one: `encryptedReference` must be the version-1 reference
 * (81 bytes) the latest upload or revocation returned. One sealed under an
 * earlier version does not decrypt there; it is refused, with nothing
 * written, as is a legacy reference. Each reference is sealed under its own
 * nonce, so sealing the same content reference under the new key exposes
 * no keystream. The earlier reference stays readable, at its own timestamp,
 * to whoever was a grantee then: revocation only reaches what is published
 * after it.
 */
export async function revokeGranteesFromAct(
  target: UploadTarget,
  bee: ChunkDownloader,
  historyReference: string,
  encryptedReference: string,
  publisherCandidates: ActKeyCandidates,
  revoke: string[],
  options?: ActWriteOptions,
  requestOptions?: BeeRequestOptions,
): Promise<ActRevocationResult> {
  if (new ActReference(encryptedReference).isLegacy()) {
    throw new SwarmIdError(
      "invalid-request",
      "Revocation takes the version-1 encryptedReference (162 hex chars) the latest upload or revoke returned, not a legacy reference",
    )
  }
  const io = chunkWriter(target, bee, options, requestOptions)
  const { privateKey } = await findPublisher(
    publisherCandidates,
    historyReference,
    io.fetch,
  )
  const content = await Act.decryptReference({
    privateKey,
    publisher: compressedPublicKey(privateKey),
    reference: encryptedReference,
    history: historyReference,
    fetch: io.fetch,
  })
  await assertContentResolves(content, io.fetch)
  const updated = await Act.updateGrantees({
    privateKey,
    history: historyReference,
    revoke,
    ...io,
  })
  const sealed = await Act.encryptReference({
    privateKey,
    reference: content,
    history: updated.history,
    fetch: io.fetch,
  })

  return {
    encryptedReference: sealed.reference.toHex(),
    historyReference: sealed.history.toHex(),
    granteeListReference: updated.granteeList.toHex(),
    actReference: updated.act.toHex(),
    timestamp: Number(sealed.timestamp),
  }
}

/**
 * The grantees of the ACT's latest version, compressed public keys in hex,
 * without the publisher. Only the publisher can read them.
 */
export async function getGranteesFromAct(
  bee: ChunkDownloader,
  historyReference: string,
  publisherCandidates: ActKeyCandidates,
  requestOptions?: BeeRequestOptions,
): Promise<string[]> {
  const { fetch } = chunkReader(bee, requestOptions)
  const { grantees } = await findPublisher(
    publisherCandidates,
    historyReference,
    fetch,
  )
  return grantees
}
