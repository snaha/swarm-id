// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Basic Sequential Feed Updater
 *
 * Handles writing updates to sequential feeds by incrementing the index.
 */

import type { Bee } from "@ethersphere/bee-js"
import { EthAddress, Topic, PrivateKey } from "@ethersphere/bee-js"
import { uploadSOC, type ChunkStamper, type UploadTarget } from "../../upload"
import { sequentialFeedIdentifier } from "./identifier"
import type { SequentialUpdater } from "./types"

export class BasicSequentialUpdater implements SequentialUpdater {
  private nextIndex: bigint = 0n

  constructor(
    private readonly bee: Bee,
    private readonly topic: Topic,
    private readonly signer: PrivateKey,
  ) {}

  async update(
    payload: Uint8Array,
    stamper: ChunkStamper,
    encryptionKey?: Uint8Array,
  ): Promise<Uint8Array> {
    const identifier = sequentialFeedIdentifier(this.topic, this.nextIndex)

    const target: UploadTarget = {
      mode: "stamper",
      bee: this.bee,
      stamper,
    }

    const result = await uploadSOC(target, this.signer, identifier, payload, {
      encryptionKey,
    })

    this.nextIndex += 1n

    return result.socAddress
  }

  getOwner(): EthAddress {
    return this.signer.publicKey().address()
  }

  getState(): { nextIndex: bigint } {
    return { nextIndex: this.nextIndex }
  }

  setState(state: { nextIndex: bigint }): void {
    this.nextIndex = state.nextIndex
  }

  reset(): void {
    this.nextIndex = 0n
  }
}
