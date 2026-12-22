// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest"
import { SlotGrants } from "./slot-grants"
import type { SlotMessage } from "./slot-messages"

const UPLOAD = "upload-1"
const VALID_MS = 5000
const settle = () => new Promise((resolve) => setTimeout(resolve))

async function granting() {
  const sent: SlotMessage[] = []
  const grants = new SlotGrants({
    send: (message) => sent.push(message),
    leader: "me",
    nameOf: (hold) => `me#${hold}`,
    isOwn: (name) => name.startsWith("me#"),
    begin: async () => 1,
    assign: async (_hold, buckets) => ({
      slots: buckets.map(() => 0),
      counters: buckets.map(() => 1),
      validForMs: VALID_MS,
    }),
    commit: async () => {},
    reasonOf: () => ({ reason: "lane-lost", message: "lost" }),
    onEnd: vi.fn(),
  })
  grants.receive({ type: "open", upload: UPLOAD, wait: "block" })
  await settle()
  const ask = async (hold: string) => {
    sent.length = 0
    const buckets = [0]
    grants.receive({ type: "ask", upload: UPLOAD, hold, request: 1, buckets })
    await settle()
    return sent.map(({ type }) => type)
  }
  return { grants, ask }
}

describe("SlotGrants — uploads that go from one leader to the next", () => {
  it("grants nothing more once it has left them to the next leader", async () => {
    const { grants, ask } = await granting()
    expect(await ask("me#1")).toEqual(["granted"])

    grants.abandon()
    expect(await ask("me#1")).not.toContain("granted")
  })

  it("says nothing to an upload of another leader's hold", async () => {
    const { grants, ask } = await granting()
    grants.clear()
    expect(await ask("other#1")).toEqual([])
    expect(await ask("me#1")).toEqual(["failed"])
  })

  it("grants to an upload it has taken over, in its own hold", async () => {
    const { grants, ask } = await granting()
    grants.clear()
    grants.takeOver(UPLOAD, 2)
    expect(await ask("me#2")).toEqual(["granted"])
  })
})
