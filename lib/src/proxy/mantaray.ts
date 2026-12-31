// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { MantarayNode } from "@ethersphere/core-sdk"
import type { Bee, BeeRequestOptions } from "@ethersphere/bee-js"
import {
  makeContentAddressedChunk,
  makeEncryptedContentAddressedChunk,
} from "../chunk"
import { hexToUint8Array, uint8ArrayToHex } from "../utils/hex"
import { downloadDataWithChunkAPI } from "./download-data"

/**
 * Upload callback type for saveMantarayTreeRecursively
 */
const OBFUSCATION_KEY_SIZE = 32

/**
 * A manifest node's bytes, under the zero obfuscation key Bee gives a plain
 * manifest, so the same manifest lands on the same reference every time.
 * core-sdk's own default is a random key per node. An encrypted manifest
 * gets its secrecy from the chunk encryption on top.
 */
export function marshalManifestNode(node: MantarayNode): Promise<Uint8Array> {
  node.obfuscationKey = new Uint8Array(OBFUSCATION_KEY_SIZE)
  return node.marshal()
}

/**
 * Stores one node of the tree
 *
 * @param data - The node's bytes
 * @param isRoot - Whether this is the root node, which comes last
 * @returns The reference the node is stored under, with optional tag UID
 */
export type UploadCallback = (
  data: Uint8Array,
  isRoot: boolean,
) => Promise<{ reference: string; tagUid?: number }>

/**
 * Save a Mantaray tree by uploading bottom-up
 *
 * This mirrors MantarayNode.saveRecursively() but allows custom upload logic
 * and uses Bee's returned references to avoid address mismatches.
 *
 * This is the variant that is safe to use from outside the proxy: the callback
 * receives a marshaled node payload and hands back the reference it was stored
 * under, so any uploader that wraps a payload in a chunk of its own fits.
 * `client.data.upload` is the one to reach for — `client.chunk.upload` fits the
 * contract too, but a node payload over its 4 KB chunk limit (a wide directory)
 * fails there, which is why the demo's feed upload uses `client.data.upload`.
 */
export async function saveMantarayTreeRecursively(
  node: MantarayNode,
  uploadFn: UploadCallback,
): Promise<{ rootReference: string; tagUid?: number }> {
  async function saveRecursively(
    current: MantarayNode,
    isRoot: boolean,
  ): Promise<{ reference: string; tagUid?: number }> {
    for (const fork of current.forks.values()) {
      await saveRecursively(fork.node, false)
    }

    const data = await marshalManifestNode(current)
    const result = await uploadFn(data, isRoot)
    current.selfAddress = hexToUint8Array(result.reference)

    return result
  }

  const result = await saveRecursively(node, true)

  return {
    rootReference: result.reference,
    tagUid: result.tagUid,
  }
}

/**
 * Options for saveMantarayTree
 */
export interface SaveMantarayOptions {
  /** Encrypt manifest chunks (64-byte references with address + key) */
  encrypt?: boolean
}

/**
 * Upload callback for saveMantarayTree
 *
 * @param chunkData - A finished content-addressed chunk, span header included;
 *   it must be stored exactly as given, not wrapped in another chunk
 * @param isRoot - Whether this is the root node
 * @returns Upload result with optional tag UID
 */
export type MantarayUploadCallback = (
  chunkData: Uint8Array,
  isRoot: boolean,
) => Promise<{ tagUid?: number }>

/**
 * Save a Mantaray tree by uploading bottom-up with unified encryption support
 *
 * Proxy-internal, and deliberately not part of the package's public API.
 *
 * Creates CAC or encrypted CAC internally based on encrypt option.
 * Returns 64-byte reference (address + key) when encrypted, 32-byte otherwise.
 *
 * `uploadFn` receives a finished content-addressed chunk built here, span
 * header included, and each node's address is computed locally from those same
 * bytes. The callback must therefore store them as-is: an uploader that treats
 * its argument as a payload and wraps it in a new chunk stores every node under
 * a different address than the tree records, which fails silently and leaves the
 * returned root reference pointing at nothing. `client.chunk.upload` wraps
 * its input that way and cannot be used here; no public client method accepts a
 * finished chunk. Outside the proxy, use `saveMantarayTreeRecursively` instead.
 *
 * @param node - Root Mantaray node to save
 * @param uploadFn - Callback that uploads each finished chunk verbatim
 * @param options - Optional settings (encrypt: boolean)
 * @returns Root reference and optional tag UID
 */
export async function saveMantarayTree(
  node: MantarayNode,
  uploadFn: MantarayUploadCallback,
  options?: SaveMantarayOptions,
): Promise<{ rootReference: string; tagUid?: number }> {
  const shouldEncrypt = options?.encrypt === true

  async function saveRecursively(
    current: MantarayNode,
    isRoot: boolean,
  ): Promise<{ tagUid?: number }> {
    // Process children first (bottom-up)
    for (const fork of current.forks.values()) {
      await saveRecursively(fork.node, false)
    }

    const data = await marshalManifestNode(current)

    if (shouldEncrypt) {
      const encryptedChunk = makeEncryptedContentAddressedChunk(data)
      const result = await uploadFn(encryptedChunk.data, isRoot)

      // 64-byte reference: address + encryption key
      const encryptedRef = new Uint8Array(64)
      encryptedRef.set(encryptedChunk.address.toUint8Array(), 0)
      encryptedRef.set(encryptedChunk.encryptionKey, 32)
      current.selfAddress = encryptedRef

      return result
    } else {
      const chunk = makeContentAddressedChunk(data)
      const result = await uploadFn(chunk.data, isRoot)
      current.selfAddress = chunk.address.toUint8Array()
      return result
    }
  }

  const result = await saveRecursively(node, true)

  return {
    rootReference: uint8ArrayToHex(node.selfAddress!),
    tagUid: result.tagUid,
  }
}

/**
 * How the Mantaray parser says the bytes it was handed are not a node at all:
 * too short to hold a header, or a header that is not Mantaray's. Matched on
 * the tail, because the prefix has been reworded once already — bee-js threw
 * `MantarayNode#unmarshal …`, core-sdk throws `MantarayNode#unmarshalFromData
 * …` (#705) — and both throw a plain `Error`, so the text is the only handle
 * there is. Reword the tails too and the translation below simply stops
 * firing, leaving the raw message to surface again.
 */
const NOT_A_MANIFEST_MESSAGES = ["invalid version hash", "data too short"]

/**
 * What a person can act on when the root of a manifest download is not a
 * manifest at all. It states what is true wherever the load is reached from,
 * and names the pair only as the likely cause: `handleDownloadFile` is the
 * crossed-pairs case, but `handleActDownloadData` builds its own manifest and
 * a non-manifest root there means something else went wrong.
 */
const NO_MANIFEST_MESSAGE =
  "No manifest at this reference; a reference from client.data.upload needs client.data.download."

/**
 * Unmarshal the root node of a manifest, translating the parse failures that
 * mean "this reference is not a manifest".
 *
 * Uploads and downloads come in pairs, and both downloads take a plain
 * string reference: handing a `client.data.upload` reference to a file download
 * type-checks, and lands here. Only the root is translated — a root that
 * fails to parse is routinely just plain data, while a child that fails to
 * parse is a manifest with a corrupt node, which is a different problem and
 * keeps its own error.
 */
function unmarshalRootManifest(
  rootData: Uint8Array,
  rootReference: string,
): MantarayNode {
  try {
    return MantarayNode.unmarshalFromData(
      rootData,
      hexToUint8Array(rootReference),
    )
  } catch (error) {
    if (
      error instanceof Error &&
      NOT_A_MANIFEST_MESSAGES.some((tail) => error.message.endsWith(tail))
    ) {
      throw new Error(NO_MANIFEST_MESSAGE, { cause: error })
    }
    throw error
  }
}

/**
 * Load a Mantaray tree using only the chunk API.
 *
 * This avoids /bytes and supports encrypted references.
 */
export async function loadMantarayTreeWithChunkAPI(
  bee: Bee,
  rootReference: string,
  requestOptions?: BeeRequestOptions,
): Promise<MantarayNode> {
  const rootData = await downloadDataWithChunkAPI(
    bee,
    rootReference,
    undefined,
    undefined,
    requestOptions,
  )
  const root = unmarshalRootManifest(rootData, rootReference)

  async function loadRecursively(node: MantarayNode): Promise<void> {
    for (const fork of node.forks.values()) {
      if (!fork.node.selfAddress) {
        throw new Error("Fork node selfAddress is not set")
      }

      const childRef = uint8ArrayToHex(fork.node.selfAddress)
      const childData = await downloadDataWithChunkAPI(
        bee,
        childRef,
        undefined,
        undefined,
        requestOptions,
      )
      // Loaded in place, so the stub stays wired into its parent and counts as
      // loaded for a later `addFork`/`removeFork` (core-sdk 0.2)
      fork.node.hydrate(childData)

      await loadRecursively(fork.node)
    }
  }

  await loadRecursively(root)
  return root
}
