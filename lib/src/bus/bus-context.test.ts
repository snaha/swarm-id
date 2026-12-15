// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "vitest"
import { deriveBusContext } from "./bus-context"
import { deriveSecret } from "../utils/key-derivation"

const DERIVATION_KEY = "f".repeat(64)

// Code from before the key rotation of GHSA-6fh9-7572-rmf9 sends drives whose
// signer keys are public; it must not reach a context that dropped them.
describe("deriveBusContext", () => {
  it("is not the room code from before the key rotation joins", async () => {
    const { topic } = await deriveBusContext(DERIVATION_KEY)

    expect(topic).not.toBe(
      await deriveSecret(DERIVATION_KEY, "swarm-id/account-bus/topic/v1"),
    )
  })
})
