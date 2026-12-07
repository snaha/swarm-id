// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { SwarmIdClient } from "../swarm-id-client"

/** The client methods `Connectivity` delegates to */
type ClientSlice = Pick<SwarmIdClient, "isBeeConnected">

/** Whether the Bee node answers: `client.connectivity`, as bee-js 13's `bee.connectivity` (#946). */
export class Connectivity {
  private readonly client: ClientSlice

  constructor(client: ClientSlice) {
    this.client = client
  }

  /**
   * Checks whether the Bee node is reachable.
   *
   * This method never throws an exception. If the client is not initialized,
   * the request times out, or any other error occurs, it returns `false`.
   *
   * @returns A promise resolving to `true` if the Bee node is reachable, `false` otherwise
   *
   * @example
   * ```typescript
   * const connected = await client.connectivity.isConnected()
   * if (connected) {
   *   console.log('Bee node is online')
   * } else {
   *   console.log('Bee node is offline')
   * }
   * ```
   */
  isConnected(): Promise<boolean> {
    return this.client.isBeeConnected()
  }
}
