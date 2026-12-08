// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { SwarmIdClient } from "../swarm-id-client"
import type { PostageBatch, RequestOptions } from "../types"

/** The client methods `Stamp` delegates to */
type ClientSlice = Pick<SwarmIdClient, "getPostageBatch">

/** The postage batch writes are stamped with: `client.stamp`, as bee-js 13's `bee.stamp` (#946). */
export class Stamp {
  private readonly client: ClientSlice

  constructor(client: ClientSlice) {
    this.client = client
  }

  /**
   * Gets the current postage batch for the authenticated identity.
   *
   * Returns information about the postage stamp associated with the
   * connected identity, including batch ID, utilization, depth, and TTL.
   *
   * @param requestOptions - Request configuration, `signal` included
   * @returns A promise resolving to the PostageBatch or undefined if none is configured
   * @throws {Error} If the client is not initialized
   * @throws {Error} If the request times out
   *
   * @example
   * ```typescript
   * const batch = await client.stamp.get()
   * if (batch) {
   *   console.log('Batch ID:', batch.batchID)
   *   console.log('Utilization:', batch.utilization)
   *   console.log('Depth:', batch.depth)
   *   console.log('TTL:', batch.batchTTL)
   * } else {
   *   console.log('No postage batch configured')
   * }
   * ```
   */
  get(requestOptions?: RequestOptions): Promise<PostageBatch | undefined> {
    return this.client.getPostageBatch(requestOptions)
  }
}
