// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest"
import { Identifier, PrivateKey, Stamper } from "@ethersphere/bee-js"
import { makeSOCAddress } from "@ethersphere/core-sdk"
import { Binary } from "cafe-utility"
import { makeContentAddressedChunk } from "../chunk"
import { isNotFoundError } from "../utils/bee-error"
import { createHoverflyBee, type HoverflyNode } from "./hoverfly-bee"

const STAMP_LENGTH = 113
const DEPTH = 17
const stamper = Stamper.fromBlank("11".repeat(32), "aa".repeat(32), DEPTH)

function fakeNode() {
  const store = new Map<string, Uint8Array>()
  const node: HoverflyNode = {
    async pushChunk(address, data, stamp) {
      expect(stamp.length).toBe(STAMP_LENGTH)
      store.set(address, data)
    },
    async fetchChunk(address) {
      const data = store.get(address)
      if (data) return data
      const error = new Error(`chunk ${address}: not found`)
      error.name = "NotFound"
      throw error
    },
    peerCount() {
      return 1
    },
  }
  return { node, store }
}

describe("createHoverflyBee", () => {
  it("pushes a stamped chunk and reads it back", async () => {
    const bee = createHoverflyBee(Promise.resolve(fakeNode().node))
    const chunk = makeContentAddressedChunk(new TextEncoder().encode("hi"))

    const { reference } = await bee.chunk.upload(
      stamper.stamp(chunk.address.toUint8Array()),
      chunk.data,
    )

    expect(reference.toHex()).toBe(chunk.address.toHex())
    expect(await bee.chunk.download(reference.toHex())).toEqual(chunk.data)
    expect(await bee.connectivity.isConnected()).toBe(true)
  })

  it("reads a miss as a 404", async () => {
    const bee = createHoverflyBee(Promise.resolve(fakeNode().node))
    const error = await bee.chunk.download("bb".repeat(32)).catch((e) => e)
    expect(isNotFoundError(error)).toBe(true)
    // Not from the message: the error's name decides, as hoverfly documents.
    expect(error.status).toBe(404)
  })

  it("keeps any other failure inconclusive", async () => {
    const node: HoverflyNode = {
      ...fakeNode().node,
      async fetchChunk() {
        throw new Error("all peers failed: timeout")
      },
    }
    const bee = createHoverflyBee(Promise.resolve(node))
    const error = await bee.chunk.download("bb".repeat(32)).catch((e) => e)
    expect(error.status).toBeUndefined()
  })

  it("reads a SOC's payload through the SOC reader", async () => {
    const { node, store } = fakeNode()
    const bee = createHoverflyBee(Promise.resolve(node))
    const owner = new PrivateKey("cc".repeat(32)).publicKey().address()
    const identifier = new Identifier("dd".repeat(32))
    const payload = new TextEncoder().encode("roster entry")
    const span = new Uint8Array(8)
    span[0] = payload.length
    store.set(
      makeSOCAddress(identifier, owner).toHex(),
      Binary.concatBytes(
        identifier.toUint8Array(),
        new Uint8Array(65),
        span,
        payload,
      ),
    )

    const soc = await bee.soc.makeReader(owner).download(identifier)

    expect(soc.payload.toUint8Array()).toEqual(payload)
  })
})
