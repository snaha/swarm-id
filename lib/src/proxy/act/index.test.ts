// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, vi, beforeEach } from "vitest"
import { PrivateKey, calculateChunkAddress } from "@ethersphere/core-sdk"
import type { ChunkDownloader } from "../download-data"
import type { UploadTarget } from "../upload"
import { uint8ArrayToHex } from "../../utils/hex"
import {
  createActForContent,
  decryptActReference,
  addGranteesToAct,
  revokeGranteesFromAct,
  getGranteesFromAct,
} from "./index"

const KEY_LENGTH = 32
const ENCRYPTED_REFERENCE_LENGTH = 64
const ACT_REFERENCE_HEX_LENGTH = 162
const NOT_A_GRANTEE = "Access denied: no ACT entry found for this key"

/** Every chunk the module uploaded, by address: what the fake Bee serves */
const store = new Map<string, Uint8Array>()

vi.mock("../upload", () => ({
  uploadChunk: vi.fn(async (_target: unknown, data: Uint8Array) => {
    store.set(calculateChunkAddress(data).toHex(), data)
    return {}
  }),
}))

const bee: ChunkDownloader = {
  url: "http://bee.test",
  chunk: {
    download: async (address) => {
      const data = store.get(String(address))
      if (!data) throw new Error(`chunk ${String(address)} not found`)
      return data
    },
  },
}
// The upload is mocked, so the target is never read
const target = {} as UploadTarget

const random = (length: number) =>
  crypto.getRandomValues(new Uint8Array(length))
const publicKeyOf = (privateKey: Uint8Array) =>
  new PrivateKey(privateKey).publicKey().toCompressedHex()

describe("ACT over core-sdk", () => {
  const publisher = random(KEY_LENGTH)
  const alice = random(KEY_LENGTH)
  const bob = random(KEY_LENGTH)
  const content = random(ENCRYPTED_REFERENCE_LENGTH)
  const contentHex = uint8ArrayToHex(content)

  beforeEach(() => store.clear())

  const publish = (grantees: Uint8Array[]) =>
    createActForContent(target, content, publisher, grantees.map(publicKeyOf))
  const read = (
    act: { encryptedReference: string; historyReference: string },
    keys: Parameters<typeof decryptActReference>[4],
  ) =>
    decryptActReference(
      bee,
      act.encryptedReference,
      act.historyReference,
      publicKeyOf(publisher),
      keys,
    )

  it("publishes a version 1 reference the publisher and grantees read, and nobody else", async () => {
    const act = await publish([alice])

    expect(act.encryptedReference).toHaveLength(ACT_REFERENCE_HEX_LENGTH)
    expect(act.publisherPubKey).toBe(publicKeyOf(publisher))
    expect(await read(act, alice)).toBe(contentHex)
    expect(await read(act, publisher)).toBe(contentHex)
    await expect(read(act, bob)).rejects.toThrow(NOT_A_GRANTEE)
  })

  it("refuses an unencrypted (32-byte) content reference", async () => {
    await expect(
      createActForContent(target, random(KEY_LENGTH), publisher, []),
    ).rejects.toMatchObject({ code: "UNENCRYPTED_CONTENT" })
  })

  it("lets an added grantee read the reference already published", async () => {
    const act = await publish([alice])
    const added = await addGranteesToAct(
      target,
      bee,
      act.historyReference,
      publisher,
      [publicKeyOf(bob)],
    )

    expect(await read({ ...act, ...added }, bob)).toBe(contentHex)
    expect(
      await getGranteesFromAct(bee, added.historyReference, publisher),
    ).toEqual([publicKeyOf(alice), publicKeyOf(bob)])
  })

  // #408: a revoke rotates the access key, so what a revoked grantee holds
  // opens nothing published after it.
  it("revokes: the new reference is closed to the revoked key and open to the rest", async () => {
    const act = await publish([alice, bob])
    const revoked = await revokeGranteesFromAct(
      target,
      bee,
      act.historyReference,
      act.encryptedReference,
      publisher,
      [publicKeyOf(bob)],
    )

    expect(revoked.encryptedReference).not.toBe(act.encryptedReference)
    expect(await read(revoked, alice)).toBe(contentHex)
    expect(await read(revoked, publisher)).toBe(contentHex)
    await expect(read(revoked, bob)).rejects.toThrow(NOT_A_GRANTEE)
    // The reference sealed under the old access key does not open under the new one
    expect(
      await read(
        { ...revoked, encryptedReference: act.encryptedReference },
        alice,
      ),
    ).not.toBe(contentHex)
    expect(
      await getGranteesFromAct(bee, revoked.historyReference, publisher),
    ).toEqual([publicKeyOf(alice)])
  })

  describe("key candidates", () => {
    it("uses whichever candidate the ACT names", async () => {
      const act = await publish([alice])

      expect(await read(act, [bob, alice])).toBe(contentHex)
      expect(
        await getGranteesFromAct(bee, act.historyReference, [bob, publisher]),
      ).toEqual([publicKeyOf(alice)])
      const added = await addGranteesToAct(
        target,
        bee,
        act.historyReference,
        [bob, publisher],
        [publicKeyOf(bob)],
      )
      expect(await read({ ...act, ...added }, bob)).toBe(contentHex)
    })

    it("fails with a denied candidate's error when it is the one named", async () => {
      const act = await publish([alice])
      const denied = new Error("permission-denied")

      await expect(
        read(act, [bob, { privateKey: alice, denied }]),
      ).rejects.toBe(denied)
      await expect(
        getGranteesFromAct(bee, act.historyReference, [
          bob,
          { privateKey: publisher, denied },
        ]),
      ).rejects.toBe(denied)
      // A denied candidate the ACT does not name changes nothing
      expect(await read(act, [{ privateKey: bob, denied }, alice])).toBe(
        contentHex,
      )
    })

    it("writes nothing for a publisher the ACT does not name", async () => {
      const act = await publish([alice])
      const written = store.size

      await expect(
        addGranteesToAct(target, bee, act.historyReference, alice, [
          publicKeyOf(bob),
        ]),
      ).rejects.toThrow("Cannot find publisher entry in ACT")
      await expect(
        revokeGranteesFromAct(
          target,
          bee,
          act.historyReference,
          act.encryptedReference,
          alice,
          [publicKeyOf(alice)],
        ),
      ).rejects.toThrow("Cannot find publisher entry in ACT")
      expect(store.size).toBe(written)
    })
  })
})
