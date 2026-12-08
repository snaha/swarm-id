// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { SwarmIdClient } from "../swarm-id-client"
import type { NodeInfo } from "../types"

/** The client methods `Status` delegates to */
type ClientSlice = Pick<SwarmIdClient, "getNodeInfo">

/** What the Bee node says about itself: `client.status`, as bee-js 13's `bee.status` (#946). */
export class Status {
  private readonly client: ClientSlice

  constructor(client: ClientSlice) {
    this.client = client
  }

  /**
   * Gets information about the Bee node configuration.
   *
   * Needs a real Bee node: the public gateway has no `/node` endpoint, so this
   * rejects there. Do not gate uploads on it: no upload or download needs its
   * answer.
   *
   * This method retrieves the current Bee node's operating mode and feature flags.
   *
   * @returns A promise resolving to the node info object
   * @returns return.beeMode - The Bee node operating mode ("light", "full", "ultra-light")
   * @returns return.chequebookEnabled - Whether the chequebook is enabled
   * @returns return.swapEnabled - Whether SWAP is enabled
   * @throws {Error} If the client is not initialized
   * @throws {Error} If the Bee node is not reachable
   * @throws {Error} If the request times out
   *
   * @example
   * ```typescript
   * const nodeInfo = await client.status.getNodeInfo()
   * console.log('Bee mode:', nodeInfo.beeMode)
   * ```
   */
  getNodeInfo(): Promise<NodeInfo> {
    return this.client.getNodeInfo()
  }
}
