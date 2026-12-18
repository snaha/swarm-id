// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * ACT against a live Bee: the library's own round trip (publish, read, add,
 * revoke), and both directions of interop with the node's ACT.
 */

import { describe, it, expect, beforeAll, inject } from "vitest"
import type { Bee } from "@ethersphere/bee-js"
import { NULL_ADDRESS } from "@ethersphere/bee-js"
import { MantarayNode, PrivateKey } from "@ethersphere/core-sdk"
import {
  uploadChunk,
  uploadData,
  type UploadTarget,
} from "../../src/proxy/upload"
import { saveMantarayTree } from "../../src/proxy/mantaray"
import { downloadDataWithChunkAPI } from "../../src/proxy/download-data"
import {
  createActForContent,
  decryptActReference,
  addGranteesToAct,
  revokeGranteesFromAct,
  getGranteesFromAct,
} from "../../src/proxy/act"
import { hexToUint8Array } from "../../src/utils/hex"
import { createClusterContext, QUEEN_KEY, QUEEN_URL } from "./cluster"

const KEY_LENGTH = 32
const PAYLOAD_SIZE = 10_000
const FILENAME = "index.bin"
const NOT_A_GRANTEE = "Access denied: no ACT entry found for this key"

const random = (length: number) =>
  crypto.getRandomValues(new Uint8Array(length))
const publicKeyOf = (privateKey: Uint8Array | string) =>
  new PrivateKey(privateKey).publicKey().toCompressedHex()

describe("ACT against live cluster", () => {
  let bee: Bee
  let target: UploadTarget
  let batchId: string

  beforeAll(() => {
    batchId = inject("clusterBatchId")
    ;({ bee, target } = createClusterContext(batchId))
  })

  /** Encrypted content, and an ACT over its reference published by `publisher` */
  async function publish(publisher: Uint8Array, grantees: Uint8Array[]) {
    const data = random(PAYLOAD_SIZE)
    const { reference } = await uploadData(target, data, {
      encryptionKey: true,
    })
    const act = await createActForContent(
      target,
      hexToUint8Array(reference),
      publisher,
      grantees.map(publicKeyOf),
    )
    return { data, reference, act }
  }

  it("publishes, reads, adds and revokes, every chunk through the node", async () => {
    const publisher = random(KEY_LENGTH)
    const alice = random(KEY_LENGTH)
    const bob = random(KEY_LENGTH)
    const { data, reference, act } = await publish(publisher, [alice])
    const read = (
      current: { encryptedReference: string; historyReference: string },
      key: Uint8Array,
    ) =>
      decryptActReference(
        bee,
        current.encryptedReference,
        current.historyReference,
        act.publisherPubKey,
        key,
      )

    expect(await read(act, alice)).toBe(reference)
    expect(await read(act, publisher)).toBe(reference)
    await expect(read(act, bob)).rejects.toThrow(NOT_A_GRANTEE)
    expect(await downloadDataWithChunkAPI(bee, await read(act, alice))).toEqual(
      data,
    )

    const added = await addGranteesToAct(
      target,
      bee,
      act.historyReference,
      publisher,
      [publicKeyOf(bob)],
    )
    expect(await read({ ...act, ...added }, bob)).toBe(reference)
    expect(
      await getGranteesFromAct(bee, added.historyReference, publisher),
    ).toEqual([publicKeyOf(alice), publicKeyOf(bob)])

    const revoked = await revokeGranteesFromAct(
      target,
      bee,
      added.historyReference,
      act.encryptedReference,
      publisher,
      [publicKeyOf(bob)],
    )
    expect(await read(revoked, alice)).toBe(reference)
    await expect(read(revoked, bob)).rejects.toThrow(NOT_A_GRANTEE)
  })

  it("is read by the node as a grantee, over /bytes with the ACT headers", async () => {
    const publisher = random(KEY_LENGTH)
    const { data, act } = await publish(publisher, [hexToUint8Array(QUEEN_KEY)])

    const response = await fetch(
      `${QUEEN_URL}/bytes/${act.encryptedReference}`,
      {
        headers: {
          "Swarm-Act": "true",
          "Swarm-Act-Publisher": act.publisherPubKey,
          "Swarm-Act-History-Address": act.historyReference,
        },
      },
    )
    const body = new Uint8Array(await response.arrayBuffer())
    expect({
      status: response.status,
      body: response.ok ? body : new TextDecoder().decode(body),
    }).toEqual({ status: 200, body: data })
  })

  // What `client.grantee.upload` publishes: the ACT seals an encrypted
  // manifest that names the content.
  it("is served by the node over /bzz when the ACT seals an encrypted manifest", async () => {
    const publisher = random(KEY_LENGTH)
    const data = random(PAYLOAD_SIZE)
    const content = await uploadData(target, data, { encryptionKey: true })
    const manifest = new MantarayNode()
    manifest.addFork(FILENAME, hexToUint8Array(content.reference), {
      "Content-Type": "application/octet-stream",
      Filename: FILENAME,
    })
    manifest.addFork("/", NULL_ADDRESS, { "website-index-document": FILENAME })
    const { rootReference } = await saveMantarayTree(
      manifest,
      async (chunk) => {
        await uploadChunk(target, chunk)
        return {}
      },
      { encrypt: true },
    )
    const act = await createActForContent(
      target,
      hexToUint8Array(rootReference),
      publisher,
      [publicKeyOf(QUEEN_KEY)],
    )

    const response = await fetch(
      `${QUEEN_URL}/bzz/${act.encryptedReference}/`,
      {
        headers: {
          "Swarm-Act": "true",
          "Swarm-Act-Publisher": act.publisherPubKey,
          "Swarm-Act-History-Address": act.historyReference,
        },
      },
    )
    const body = new Uint8Array(await response.arrayBuffer())
    expect({
      status: response.status,
      body: response.ok ? body : new TextDecoder().decode(body),
    }).toEqual({ status: 200, body: data })
  })

  it("reads an ACT the node published", async () => {
    const data = random(PAYLOAD_SIZE)
    const response = await fetch(`${QUEEN_URL}/bytes`, {
      method: "POST",
      headers: {
        "Swarm-Postage-Batch-Id": batchId,
        "Swarm-Act": "true",
        "Swarm-Encrypt": "true",
        "Content-Type": "application/octet-stream",
      },
      body: data,
    })
    expect(response.status).toBe(201)
    const { reference: encryptedReference } = (await response.json()) as {
      reference: string
    }
    const historyReference = response.headers.get("swarm-act-history-address")!

    const reference = await decryptActReference(
      bee,
      encryptedReference,
      historyReference,
      publicKeyOf(QUEEN_KEY),
      hexToUint8Array(QUEEN_KEY),
    )
    expect(await downloadDataWithChunkAPI(bee, reference)).toEqual(data)
  })
})
