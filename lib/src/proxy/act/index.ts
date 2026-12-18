// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * ACT (access control) for the proxy: `@ethersphere/core-sdk`'s `Act` does the
 * cryptography and the Bee-compatible structures; this module gives it chunks
 * through the proxy's upload target and Bee node, and picks which of the
 * session's keys an ACT names.
 */

import type { BeeRequestOptions } from "@ethersphere/bee-js"
import type { ChunkDownloader } from "../download-data"
import {
  Act,
  ActError,
  PrivateKey,
  type ActChunkFetcher,
  type ActChunkSink,
} from "@ethersphere/core-sdk"
import {
  uploadChunk,
  type UploadChunkOptions,
  type UploadTarget,
} from "../upload"

/**
 * The private keys one session may read or publish with. A proxy holds two —
 * the origin-bound app key and the account-wide sharing key (#519) — and does
 * not know which one a share was made out to, so every reader/publisher entry
 * point takes candidates and uses the one the ACT names.
 *
 * A candidate may be **denied** (#885): it is still tried, and when it is the
 * one the ACT names the call fails with that error instead of succeeding. So
 * a share made out to a key the user has switched off reads as a permission
 * problem, not as "not a grantee".
 */
export type ActKeyCandidate =
  | Uint8Array
  | { privateKey: Uint8Array; denied: Error }
export type ActKeyCandidates = ActKeyCandidate | ActKeyCandidate[]

/** Result of an ACT upload: every reference is hex */
export interface ActUploadResult {
  /** The content reference under the ACT, a version 1 ACT reference (81 bytes) */
  encryptedReference: string
  historyReference: string
  granteeListReference: string
  /** Compressed public key, for sharing with grantees */
  publisherPubKey: string
  actReference: string
}

export interface ActGranteeModifyResult {
  historyReference: string
  granteeListReference: string
  actReference: string
}

/**
 * A revoke rotates the access key, so the content reference is sealed again
 * under the new one: `encryptedReference` replaces the one passed in.
 */
export interface ActRevocationResult extends ActGranteeModifyResult {
  encryptedReference: string
}

type ActUploadOptions = Pick<UploadChunkOptions, "pin" | "deferred" | "tag">

interface ActIo {
  fetch: ActChunkFetcher
  onChunk: ActChunkSink
}

/**
 * Chunk access for one ACT operation. A chunk written or read once is served
 * from memory after that: the operation reads back what it has just written
 * (which a deferred upload may not serve yet), and each key candidate walks
 * the same history.
 */
function actIo(
  bee: ChunkDownloader | undefined,
  target: UploadTarget | undefined,
  options?: ActUploadOptions,
  requestOptions?: BeeRequestOptions,
): ActIo {
  const chunks = new Map<string, Uint8Array>()
  return {
    fetch: async (address) => {
      const key = address.toHex()
      const known = chunks.get(key)
      if (known) return known
      if (!bee) throw new Error(`ACT chunk ${key} was never written`)
      const data = await bee.chunk.download(key, undefined, requestOptions)
      chunks.set(key, data)
      return data
    },
    onChunk: async ({ address, data }) => {
      if (!target) throw new Error("ACT operation has no upload target")
      await uploadChunk(target, data, { ...options, requestOptions })
      chunks.set(address.toHex(), data)
    },
  }
}

/**
 * Runs `operation` with each candidate until one is the key the ACT names. A
 * candidate it does not name fails as not-publisher or not-a-grantee, before
 * anything is written.
 */
async function withNamedKey<T>(
  keys: ActKeyCandidates,
  failure: string,
  operation: (privateKey: Uint8Array) => Promise<T>,
): Promise<T> {
  for (const candidate of Array.isArray(keys) ? keys : [keys]) {
    const { privateKey, denied } =
      candidate instanceof Uint8Array
        ? { privateKey: candidate, denied: undefined }
        : candidate
    let result: T
    try {
      result = await operation(privateKey)
    } catch (error) {
      if (isNotNamed(error)) continue
      throw error
    }
    if (denied) throw denied
    return result
  }
  throw new Error(failure)
}

function isNotNamed(error: unknown): boolean {
  return (
    error instanceof ActError &&
    (error.code === "NOT_PUBLISHER" || error.code === "NOT_A_GRANTEE")
  )
}

const NOT_PUBLISHER = "Cannot find publisher entry in ACT"
const NOT_A_GRANTEE = "Access denied: no ACT entry found for this key"

/** The candidate that published the ACT, settled before anything is written */
function publisherKey(
  candidates: ActKeyCandidates,
  historyReference: string,
  { fetch }: ActIo,
): Promise<Uint8Array> {
  return withNamedKey(candidates, NOT_PUBLISHER, async (privateKey) => {
    await Act.getGrantees({ privateKey, history: historyReference, fetch })
    return privateKey
  })
}

/**
 * Publishes a new ACT for `contentReference` (64 bytes: ACT content is always
 * encrypted), readable by the publisher and `grantees` (compressed public
 * keys, hex).
 */
export async function createActForContent(
  target: UploadTarget,
  contentReference: Uint8Array,
  publisherPrivateKey: Uint8Array,
  grantees: string[],
  options?: ActUploadOptions,
  requestOptions?: BeeRequestOptions,
): Promise<ActUploadResult> {
  const io = actIo(undefined, target, options, requestOptions)
  const updated = await Act.updateGrantees({
    privateKey: publisherPrivateKey,
    add: grantees,
    ...io,
  })
  const { reference } = await Act.encryptReference({
    privateKey: publisherPrivateKey,
    reference: contentReference,
    history: updated.history,
    fetch: io.fetch,
  })
  return {
    encryptedReference: reference.toHex(),
    historyReference: updated.history.toHex(),
    granteeListReference: updated.granteeList.toHex(),
    publisherPubKey: new PrivateKey(publisherPrivateKey)
      .publicKey()
      .toCompressedHex(),
    actReference: updated.act.toHex(),
  }
}

/**
 * Decrypts an ACT reference with the first candidate the ACT names, at
 * `timestamp` (seconds) or the latest entry. Returns the content reference, hex.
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
  const { fetch } = actIo(bee, undefined, undefined, requestOptions)
  const reference = await withNamedKey(
    readerPrivateKeys,
    NOT_A_GRANTEE,
    async (privateKey) => {
      const decrypt = (publisher: string) =>
        Act.decryptReference({
          privateKey,
          publisher,
          reference: encryptedReference,
          history: historyReference,
          timestamp: timestamp || undefined,
          fetch,
        })
      // As a grantee of the given publisher, then as the publisher itself
      return decrypt(publisherPubKeyHex).catch((error: unknown) => {
        if (!isNotNamed(error)) throw error
        return decrypt(new PrivateKey(privateKey).publicKey().toCompressedHex())
      })
    },
  )
  return reference.toHex()
}

/** Adds grantees (compressed public keys, hex) to the ACT a candidate published */
export async function addGranteesToAct(
  target: UploadTarget,
  bee: ChunkDownloader,
  historyReference: string,
  publisherCandidates: ActKeyCandidates,
  grantees: string[],
  options?: ActUploadOptions,
  requestOptions?: BeeRequestOptions,
): Promise<ActGranteeModifyResult> {
  const io = actIo(bee, target, options, requestOptions)
  const updated = await Act.updateGrantees({
    privateKey: await publisherKey(publisherCandidates, historyReference, io),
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
 * Revokes grantees: the ACT gets a new access key the revoked keys are not
 * given, and the content reference is sealed again under it.
 */
export async function revokeGranteesFromAct(
  target: UploadTarget,
  bee: ChunkDownloader,
  historyReference: string,
  encryptedReference: string,
  publisherCandidates: ActKeyCandidates,
  revoke: string[],
  options?: ActUploadOptions,
  requestOptions?: BeeRequestOptions,
): Promise<ActRevocationResult> {
  const io = actIo(bee, target, options, requestOptions)
  const privateKey = await publisherKey(
    publisherCandidates,
    historyReference,
    io,
  )
  const content = await Act.decryptReference({
    privateKey,
    publisher: new PrivateKey(privateKey).publicKey(),
    reference: encryptedReference,
    history: historyReference,
    fetch: io.fetch,
  })
  const updated = await Act.updateGrantees({
    privateKey,
    history: historyReference,
    revoke,
    ...io,
  })
  const { reference } = await Act.encryptReference({
    privateKey,
    reference: content,
    history: updated.history,
    fetch: io.fetch,
  })
  return {
    encryptedReference: reference.toHex(),
    historyReference: updated.history.toHex(),
    granteeListReference: updated.granteeList.toHex(),
    actReference: updated.act.toHex(),
  }
}

/** The grantees of the latest ACT a candidate published, as compressed public keys (hex) */
export async function getGranteesFromAct(
  bee: ChunkDownloader,
  historyReference: string,
  publisherCandidates: ActKeyCandidates,
  requestOptions?: BeeRequestOptions,
): Promise<string[]> {
  const { fetch } = actIo(bee, undefined, undefined, requestOptions)
  const grantees = await withNamedKey(
    publisherCandidates,
    NOT_PUBLISHER,
    (privateKey) =>
      Act.getGrantees({ privateKey, history: historyReference, fetch }),
  )
  return grantees.map((grantee) => grantee.toCompressedHex())
}
