// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { SwarmIdClient } from "../swarm-id-client"
import type { EthAddress, PrivateKey } from "@ethersphere/bee-js"
import type { RequestOptions, SOCReader, SOCWriter } from "../types"

/** The client methods `Soc` delegates to */
type ClientSlice = Pick<SwarmIdClient, "makeSOCReader" | "makeSOCWriter">

/** Single owner chunks: `client.soc`, as bee-js 13's `bee.soc` (#946). */
export class Soc {
  private readonly client: ClientSlice

  constructor(client: ClientSlice) {
    this.client = client
  }

  /**
   * Returns an object for reading single owner chunks (SOC).
   *
   * @param ownerAddress - Ethereum address of the SOC owner
   * @param requestOptions - Optional request configuration (timeout, headers, endlesslyRetry). `timeout` replaces the client default for this call's whole round trip, not only the Bee request
   * @returns SOCReader with `download` (encrypted) and `rawDownload` (unencrypted)
   * @throws {Error} If the client is not initialized
   * @throws {Error} If the request times out
   *
   * @example
   * ```typescript
   * const reader = client.soc.makeReader(owner)
   * const soc = await reader.download(identifier, encryptionKey)
   * console.log('Payload:', new TextDecoder().decode(soc.payload))
   * ```
   */
  makeReader(
    ownerAddress: EthAddress | Uint8Array | string,
    requestOptions?: RequestOptions,
  ): SOCReader {
    return this.client.makeSOCReader(ownerAddress, requestOptions)
  }

  /**
   * Returns an object for reading and writing single owner chunks (SOC).
   *
   * Uploads are encrypted by default. Use `rawUpload` for unencrypted SOCs.
   *
   * @param signer - Optional SOC signer private key. If omitted, the proxy uses the app signer.
   * @param requestOptions - Optional request configuration (timeout, headers, endlesslyRetry). `timeout` replaces the client default for this call's whole round trip, not only the Bee request. Time queued behind another write on the same drive is not counted past its first second, and is unbounded: pass `requestOptions.signal` to cap it
   * @returns SOCWriter with `upload`, `rawUpload`, `download`, and `rawDownload`
   * @throws {Error} If the client is not initialized
   * @throws {Error} If the request times out
   *
   * @example
   * ```typescript
   * const writer = client.soc.makeWriter()
   * const upload = await writer.upload(identifier, payload)
   * const soc = await writer.download(identifier, upload.encryptionKey)
   * ```
   */
  makeWriter(
    signer?: PrivateKey | Uint8Array | string,
    requestOptions?: RequestOptions,
  ): SOCWriter {
    return this.client.makeSOCWriter(signer, requestOptions)
  }
}
