// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { SwarmIdClient } from "../swarm-id-client"
import type { ChunkUploadOptions, RequestOptions, UploadResult } from "../types"

/** The client methods `Messaging` delegates to */
type ClientSlice = Pick<SwarmIdClient, "gsocMine" | "gsocSend">

/** GSOC messages: `client.messaging`, as bee-js 13's `bee.messaging` (#946). */
export class Messaging {
  private readonly client: ClientSlice

  constructor(client: ClientSlice) {
    this.client = client
  }

  /**
   * Mines a private key whose SOC address is proximate to a target overlay.
   *
   * This is a synchronous, pure computation that does not require authentication.
   * The mined signer can be used with `client.messaging.gsocSend` to send GSOC messages
   * that route to the target overlay node.
   *
   * @param targetOverlay - The target overlay address to mine proximity for
   * @param identifier - The GSOC identifier
   * @param proximity - Optional proximity depth (defaults to 12 in bee-js)
   * @returns A promise resolving to the mined signer as a hex string (private key)
   * @throws {Error} If the client is not initialized
   * @throws {Error} If no valid signer can be mined
   * @throws {Error} If the request times out
   *
   * @example
   * ```typescript
   * const signer = await client.messaging.gsocMine(targetOverlay, identifier)
   * // Use signer with client.messaging.gsocSend
   * await client.messaging.gsocSend(signer, identifier, data)
   * ```
   */
  gsocMine(
    targetOverlay: string,
    identifier: string,
    proximity?: number,
  ): Promise<string> {
    return this.client.gsocMine(targetOverlay, identifier, proximity)
  }

  /**
   * Sends a GSOC (Global Single Owner Chunk) message using a mined signer.
   *
   * The signer should be obtained from `client.messaging.gsocMine`. The message is sent
   * using the proxy's stored postage batch ID.
   *
   * @param signer - The mined signer as a hex string (from `client.messaging.gsocMine`)
   * @param identifier - The GSOC identifier
   * @param data - The message data to send
   * @param options - Optional upload configuration
   * @param requestOptions - Optional request configuration (timeout, headers, endlesslyRetry). `timeout` replaces the client default for this call's whole round trip, not only the Bee request. Time queued behind another write on the same drive is not counted past its first second, and is unbounded: pass `requestOptions.signal` to cap it
   * @returns A promise resolving to the upload result with reference and optional tagUid
   * @throws {Error} If the client is not initialized
   * @throws {Error} If the user is not authenticated
   * @throws {Error} If no postage batch ID is available
   * @throws {Error} If the request times out
   *
   * @example
   * ```typescript
   * const signer = await client.messaging.gsocMine(targetOverlay, identifier)
   * const result = await client.messaging.gsocSend(signer, identifier, new TextEncoder().encode('Hello!'))
   * console.log('GSOC reference:', result.reference)
   * ```
   */
  gsocSend(
    signer: string,
    identifier: string,
    data: Uint8Array,
    options?: ChunkUploadOptions,
    requestOptions?: RequestOptions,
  ): Promise<UploadResult> {
    return this.client.gsocSend(
      signer,
      identifier,
      data,
      options,
      requestOptions,
    )
  }
}
