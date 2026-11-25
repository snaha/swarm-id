// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Experimental (#306): a `Bee` whose chunk I/O goes through hoverfly, a Swarm
 * light client running in the browser (https://github.com/omnipin/hoverfly),
 * instead of a Bee's HTTP API.
 *
 * Only what hoverfly can stand in for is rerouted: stamped chunk and SOC
 * pushes, chunk and SOC reads, the connectivity check, and tags (reported
 * unsupported). Every other call keeps going to `HOVERFLY_BEE_URL`, which
 * resolves nowhere, so a gap fails loudly instead of quietly reaching a real
 * node.
 */

import { Bee, EthAddress, Identifier } from "@ethersphere/bee-js"
import type { EnvelopeWithBatchId } from "@ethersphere/bee-js"
import {
  Bytes,
  convertEnvelopeToMarshaledStamp,
  makeSOCAddress,
} from "@ethersphere/core-sdk"
import { Binary } from "cafe-utility"
import { calculateChunkAddress } from "../chunk"

/** The part of hoverfly's `HoverflyClient` this adapter needs. */
export interface HoverflyNode {
  fetchChunk(addressHex: string, maxRetries: number): Promise<Uint8Array>
  pushChunk(
    addressHex: string,
    data: Uint8Array,
    stamp: Uint8Array,
    maxRetries: number,
  ): Promise<void>
  /** Known peers; hoverfly dials them on demand, per read or push. */
  peerCount(): number
}

/** `.invalid` never resolves (RFC 2606). */
export const HOVERFLY_BEE_URL = "http://hoverfly.invalid"

/** Peers tried per chunk before giving up; hoverfly reads `0` as "all". */
const MAX_RETRIES = 8
const NOT_FOUND = 404
/** A SOC in wire form: identifier ‖ signature ‖ span ‖ payload. */
const SOC_IDENTIFIER_SIZE = 32
const SOC_SIGNATURE_SIZE = 65
const SPAN_SIZE = 8
const SOC_HEADER_SIZE = SOC_IDENTIFIER_SIZE + SOC_SIGNATURE_SIZE

type Push = (
  data: Uint8Array,
  address: Uint8Array,
  stamp: EnvelopeWithBatchId,
) => Promise<void>

const pushers = new WeakMap<Bee, Push>()

/** The hoverfly push behind `bee`, for the SOC upload that bypasses bee-js. */
export function hoverflyPush(bee: Bee): Push | undefined {
  return pushers.get(bee)
}

function toHex(reference: Uint8Array | string | { toHex(): string }): string {
  if (typeof reference === "string") return reference
  if (reference instanceof Uint8Array) return Binary.uint8ArrayToHex(reference)
  return reference.toHex()
}

export function createHoverflyBee(node: Promise<HoverflyNode>): Bee {
  const bee = new Bee(HOVERFLY_BEE_URL)

  const push: Push = async (data, address, stamp) => {
    await (
      await node
    ).pushChunk(
      Binary.uint8ArrayToHex(address),
      data,
      convertEnvelopeToMarshaledStamp(stamp).toUint8Array(),
      MAX_RETRIES,
    )
  }
  pushers.set(bee, push)

  const download = async (hex: string): Promise<Uint8Array> => {
    try {
      return await (await node).fetchChunk(hex, MAX_RETRIES)
    } catch (error) {
      if (error instanceof Error && error.name === "NotFoundError") {
        // Shaped like `BeeResponseError`, so `isNotFoundError` reads a miss.
        throw Object.assign(error, { status: NOT_FOUND })
      }
      throw error
    }
  }

  Object.assign(bee.chunk, {
    async upload(stamp: EnvelopeWithBatchId, data: Uint8Array) {
      const address = calculateChunkAddress(data)
      await push(data, address.toUint8Array(), stamp)
      return { reference: address }
    },
    async download(reference: Uint8Array | string | { toHex(): string }) {
      return download(toHex(reference))
    },
  })
  Object.assign(bee.soc, {
    makeReader(ownerAddress: EthAddress | Uint8Array | string) {
      const owner = new EthAddress(ownerAddress)
      return {
        owner,
        async download(identifier: Identifier | Uint8Array | string) {
          const id = new Identifier(identifier)
          const address = makeSOCAddress(id, owner)
          // ponytail: hoverfly validated the SOC (address and signature), so
          // this only slices it; returns the fields the lib reads.
          const data = await download(address.toHex())
          return {
            data,
            identifier: id,
            signature: new Bytes(
              data.slice(SOC_IDENTIFIER_SIZE, SOC_HEADER_SIZE),
            ),
            span: new Bytes(
              data.slice(SOC_HEADER_SIZE, SOC_HEADER_SIZE + SPAN_SIZE),
            ),
            payload: new Bytes(data.slice(SOC_HEADER_SIZE + SPAN_SIZE)),
            address,
            owner,
          }
        },
      }
    },
  })
  Object.assign(bee.tag, {
    async create() {
      throw Object.assign(new Error("hoverfly has no tags"), {
        status: NOT_FOUND,
      })
    },
  })
  Object.assign(bee.connectivity, {
    async isConnected() {
      return (await node).peerCount() > 0
    },
  })

  return bee
}
