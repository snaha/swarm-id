// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The ACT adapter against the attacks swarm-id's own ACT has had (#407,
 * #408, #496), and against a node or a stranger that lies. Each test drives
 * the adapter, then plays the attacker with what an attacker has: the public
 * chunks, their own private key and the references the publisher handed out.
 * The attacker recomputes Bee's key schedule by hand, so a test passes only
 * if the attack fails against the format, not against a shortcut in it.
 */

import { describe, it, expect } from "vitest"
import { secp256k1 } from "@noble/curves/secp256k1"
import {
  Act,
  ActError,
  ActReference,
  ChunkJoiner,
  MantarayNode,
  encryptData,
  hexToUint8Array,
  keccak256,
  numberToUint256,
  numberToUint64,
  PrivateKey,
  uint8ArrayToHex,
} from "@ethersphere/core-sdk"
import {
  addGranteesToAct,
  createActForContent,
  decryptActReference,
  getGranteesFromAct,
  revokeGranteesFromAct,
} from "./index"
import {
  actErrorCode,
  compressed,
  createStore,
  hex,
  key,
  publishContent,
  storeContent,
} from "./act-test-utils"
import type { ChunkStore } from "./act-test-utils"

const LOOKUP_TAG = 0
const ACCESS_KEY_TAG = 1
const NONCE_METADATA_KEY = "actnonce"
const COORDINATE_BYTES = 32
const COMPRESSED_EVEN_PREFIX = 0x02
const UNCOMPRESSED_PREFIX = 0x04
const NO_POINT_CANDIDATES = 50
/** secp256k1's field prime */
const FIELD_PRIME =
  0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn

const publisher = key(30)
const alice = key(31)
const bob = key(32)
const mallory = key(33)

// ---------------------------------------------------------------------------
// The attacker's toolkit: Bee's key schedule, from public chunks
// ---------------------------------------------------------------------------

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function xor(a: Uint8Array, b: Uint8Array): Uint8Array {
  return a.map((byte, i) => byte ^ b[i])
}

/** ECDH's x coordinate, leading zero bytes stripped as Bee's `big.Int` does */
function sharedSecret(privateKey: Uint8Array, publicKeyHex: string) {
  const x = secp256k1.getSharedSecret(privateKey, publicKeyHex, true).slice(1)
  const start = x.findIndex((byte) => byte !== 0)
  return start === -1 ? new Uint8Array(0) : x.slice(start)
}

function lookupKey(secret: Uint8Array): string {
  return uint8ArrayToHex(keccak256(concat(secret, Uint8Array.of(LOOKUP_TAG))))
}

function accessKeyFromRow(
  secret: Uint8Array,
  row: Uint8Array,
  actNonce: bigint,
): Uint8Array {
  const wrapKey = keccak256(
    concat(
      secret,
      Uint8Array.of(ACCESS_KEY_TAG),
      numberToUint64(actNonce, "BE"),
    ),
  )
  return encryptData(wrapKey, row)
}

/** The rows of an ACT, by lookup key: plain JSON in a public chunk */
async function actRows(
  store: ChunkStore,
  actReference: string,
): Promise<Map<string, Uint8Array>> {
  const json = new TextDecoder().decode(
    await ChunkJoiner.collect(actReference, store.fetch),
  )
  const { entries } = JSON.parse(json) as {
    entries: Record<string, { reference: string }>
  }
  return new Map(
    Object.entries(entries).map(([lookup, { reference }]) => [
      lookup,
      hexToUint8Array(reference),
    ]),
  )
}

/** The `actnonce` of a history with one version: its root's only fork */
async function actNonce(
  store: ChunkStore,
  historyReference: string,
): Promise<bigint> {
  const root = MantarayNode.unmarshalFromData(
    await ChunkJoiner.collect(historyReference, store.fetch),
    hexToUint8Array(historyReference),
  )
  const forks = [...root.forks.values()]
  expect(forks).toHaveLength(1)
  const nonce = forks[0].node.metadata?.[NONCE_METADATA_KEY]
  expect(nonce).toMatch(/^[1-9]\d*$/)
  return BigInt(nonce ?? "")
}

/** Open a version-1 reference with an access key: `keccak256(key || nonce)` */
function openReference(encryptedReference: string, accessKey: Uint8Array) {
  const { body, nonce } = new ActReference(encryptedReference)
  if (!nonce) throw new Error("Expected a version-1 reference")
  return uint8ArrayToHex(encryptData(keccak256(concat(accessKey, nonce)), body))
}

// ---------------------------------------------------------------------------

/** An upload to alice and bob, then bob revoked */
async function uploadThenRevokeBob(store: ChunkStore) {
  const { content, result } = await publishContent(store, publisher, [
    alice,
    bob,
  ])
  const revoked = await revokeGranteesFromAct(
    store.target,
    store.bee,
    result.historyReference,
    result.encryptedReference,
    publisher,
    [compressed(bob)],
  )
  return { content, result, revoked }
}

describe("a revoked grantee", () => {
  it("#408: a revoked grantee cannot lift the new access key out of the rows two ACT versions share", async () => {
    const store = createStore()
    const { content, result, revoked } = await uploadThenRevokeBob(store)

    // Bob's access key at the version he was a grantee of
    const bobSecret = sharedSecret(bob, result.publisherPubKey)
    const oldRows = await actRows(store, result.actReference)
    const bobRow = oldRows.get(lookupKey(bobSecret))
    if (!bobRow) throw new Error("Bob has no row in the ACT he was granted")
    const oldAccessKey = accessKeyFromRow(
      bobSecret,
      bobRow,
      await actNonce(store, result.historyReference),
    )

    // Positive control: the toolkit derives the real key, which opens the
    // upload's reference to exactly what alice reads
    const aliceReads = await decryptActReference(
      store.bee,
      result.encryptedReference,
      result.historyReference,
      result.publisherPubKey,
      alice,
    )
    expect(aliceReads).toBe(hex(content))
    expect(openReference(result.encryptedReference, oldAccessKey)).toBe(
      aliceReads,
    )

    // The attack: rows under one lookup key in both versions, C_new xor C_old
    // xor AK_old, which is AK_new when both rows share a keystream
    const newRows = await actRows(store, revoked.actReference)
    const shared = [...oldRows.keys()].filter((lookup) => newRows.has(lookup))
    expect(shared.length).toBeGreaterThanOrEqual(2)
    expect(newRows.has(lookupKey(bobSecret))).toBe(false)
    for (const lookup of shared) {
      const oldRow = oldRows.get(lookup) ?? new Uint8Array()
      const newRow = newRows.get(lookup) ?? new Uint8Array()
      const guess = xor(newRow, xor(oldRow, oldAccessKey))
      expect(openReference(revoked.encryptedReference, guess)).not.toBe(
        hex(content),
      )
    }
    expect(openReference(revoked.encryptedReference, oldAccessKey)).not.toBe(
      hex(content),
    )
  })

  it("#496: the keystream of a re-sealed reference opens nothing sealed after the revocation", async () => {
    const store = createStore()
    const { content, result, revoked } = await uploadThenRevokeBob(store)
    const later = await storeContent(store)
    const sealedLater = await Act.encryptReference({
      privateKey: publisher,
      reference: later,
      history: revoked.historyReference,
      fetch: store.fetch,
    })
    const laterReference = sealedLater.reference.toHex()

    // Bob read the content reference before he was revoked, so he holds the
    // keystream the re-sealed reference was encrypted with
    const resealed = new ActReference(revoked.encryptedReference)
    const keystream = xor(resealed.body, content)

    // Positive control: that keystream does open the re-sealed reference
    expect(hex(xor(resealed.body, keystream))).toBe(hex(content))
    expect(hex(xor(sealedLater.reference.body, keystream))).not.toBe(hex(later))

    const nonces = [
      result.encryptedReference,
      revoked.encryptedReference,
      laterReference,
    ].map((reference) =>
      uint8ArrayToHex(new ActReference(reference).nonce ?? new Uint8Array()),
    )
    expect(new Set(nonces).size).toBe(nonces.length)

    const read = (reader: Uint8Array, encryptedReference: string) =>
      decryptActReference(
        store.bee,
        encryptedReference,
        revoked.historyReference,
        result.publisherPubKey,
        reader,
      )
    expect(await actErrorCode(read(bob, revoked.encryptedReference))).toBe(
      "NOT_A_GRANTEE",
    )
    expect(await actErrorCode(read(bob, laterReference))).toBe("NOT_A_GRANTEE")
    expect(await read(alice, revoked.encryptedReference)).toBe(hex(content))
    expect(await read(alice, laterReference)).toBe(hex(later))
  })
})

// ---------------------------------------------------------------------------

/** A compressed key whose x has no point on the curve */
function compressedWithoutPoint(): Uint8Array {
  for (let x = 1; x < NO_POINT_CANDIDATES; x++) {
    const candidate = new Uint8Array(COORDINATE_BYTES + 1)
    candidate[0] = COMPRESSED_EVEN_PREFIX
    candidate[COORDINATE_BYTES] = x
    try {
      secp256k1.ProjectivePoint.fromHex(candidate)
    } catch {
      return candidate
    }
  }
  throw new Error("Every candidate x has a point")
}

function withLastByteFlipped(bytes: Uint8Array): Uint8Array {
  const flipped = bytes.slice()
  flipped[flipped.length - 1] ^= 1
  return flipped
}

const offCurve = new Uint8Array(COORDINATE_BYTES * 2).fill(1)

const INVALID_PUBLIC_KEYS: [string, string][] = [
  ["a 64-byte key not on the curve", uint8ArrayToHex(offCurve)],
  [
    "the all-zero 64 bytes",
    uint8ArrayToHex(new Uint8Array(COORDINATE_BYTES * 2)),
  ],
  [
    "x equal to the field prime, y = 1",
    uint8ArrayToHex(
      concat(numberToUint256(FIELD_PRIME, "BE"), numberToUint256(1n, "BE")),
    ),
  ],
  [
    "a 65-byte 04-prefixed key off the curve",
    uint8ArrayToHex(concat(Uint8Array.of(UNCOMPRESSED_PREFIX), offCurve)),
  ],
  [
    "a real key's x with its last y byte flipped",
    uint8ArrayToHex(
      withLastByteFlipped(new PrivateKey(alice).publicKey().toUint8Array()),
    ),
  ],
  [
    "a 33-byte compressed key whose x has no point",
    uint8ArrayToHex(compressedWithoutPoint()),
  ],
]

describe("#407: a public key that is not a point on secp256k1 is refused before any chunk is written", () => {
  it.each(INVALID_PUBLIC_KEYS)("%s", async (_name, invalid) => {
    const store = createStore()
    const { result } = await publishContent(store, publisher, [alice])
    const refusedWithoutWriting = async (call: () => Promise<unknown>) => {
      const counted = store.counter.chunks
      const stored = store.chunks.size
      expect(await actErrorCode(call())).toBe("INVALID_PUBLIC_KEY")
      expect(store.counter.chunks).toBe(counted)
      expect(store.chunks.size).toBe(stored)
    }
    const content = await storeContent(store)

    await refusedWithoutWriting(() =>
      createActForContent(store.target, store.bee, content, publisher, [
        compressed(alice),
        invalid,
      ]),
    )
    await refusedWithoutWriting(() =>
      addGranteesToAct(
        store.target,
        store.bee,
        result.historyReference,
        publisher,
        [invalid],
      ),
    )
    await refusedWithoutWriting(() =>
      revokeGranteesFromAct(
        store.target,
        store.bee,
        result.historyReference,
        result.encryptedReference,
        publisher,
        [compressed(alice), invalid],
      ),
    )
    expect(
      await actErrorCode(
        decryptActReference(
          store.bee,
          result.encryptedReference,
          result.historyReference,
          invalid,
          alice,
        ),
      ),
    ).toBe("INVALID_PUBLIC_KEY")
  })
})

describe("what the reader is handed", () => {
  it("a chunk the node serves under the wrong address is refused", async () => {
    const store = createStore()
    const { content, result } = await publishContent(store, publisher, [alice])
    const forged = await publishContent(store, mallory, [alice])
    const read = () =>
      decryptActReference(
        store.bee,
        result.encryptedReference,
        result.historyReference,
        result.publisherPubKey,
        alice,
      )
    expect(await read()).toBe(hex(content))

    const swapped = await store.read(forged.result.actReference)
    store.serve = async (address) =>
      address === result.actReference ? swapped : store.read(address)

    const refusal = read()
    await expect(refusal).rejects.toBeInstanceOf(ActError)
    expect(await actErrorCode(refusal)).toBe("INVALID_DATA")
  })

  it("a share made by a stranger for the reader does not read as the publisher's", async () => {
    const store = createStore()
    const { content, result } = await publishContent(store, mallory, [alice])
    const read = (publisherPubKey: string) =>
      decryptActReference(
        store.bee,
        result.encryptedReference,
        result.historyReference,
        publisherPubKey,
        alice,
      )

    // Positive control: as mallory's share, alice reads it
    expect(await read(compressed(mallory))).toBe(hex(content))
    expect(await actErrorCode(read(compressed(publisher)))).toBe(
      "NOT_A_GRANTEE",
    )
    expect(
      await getGranteesFromAct(store.bee, result.historyReference, mallory),
    ).toEqual([compressed(alice)])
  })
})
