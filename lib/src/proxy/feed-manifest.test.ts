// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest"
import { createFeedManifestDirect } from "./feed-manifest"
import { loadMantarayTreeWithChunkAPI } from "./mantaray"
import type { UploadTarget } from "./upload"
import {
  MockBee,
  MockChunkStore,
  createMockStamper,
} from "./feeds/epochs/test-utils"

const TOPIC = "ab".repeat(32)
const OWNER = "cd".repeat(20)

describe("createFeedManifestDirect", () => {
  // Bee resolves a manifest on /bzz from these three, and only for a
  // Sequence feed (#1228).
  it("names the owner, the topic and a Sequence feed on the '/' node", async () => {
    const bee = new MockBee(new MockChunkStore())
    const target: UploadTarget = {
      mode: "stamper",
      bee,
      stamper: createMockStamper(),
    }

    const { reference } = await createFeedManifestDirect(
      target,
      TOPIC,
      `0x${OWNER}`,
      { encrypt: false },
    )

    const manifest = await loadMantarayTreeWithChunkAPI(bee, reference)
    expect(manifest.forks.get("/".charCodeAt(0))?.node.metadata).toEqual({
      "swarm-feed-owner": OWNER,
      "swarm-feed-topic": TOPIC,
      "swarm-feed-type": "Sequence",
    })
  })
})
