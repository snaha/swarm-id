// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from "vitest"

import { UtilizationStoreDB } from "./utilization-store"

const BATCH_ID = "ab".repeat(32)

describe("the word that a batch's counters were saved", () => {
  const stores: UtilizationStoreDB[] = []
  const store = () => {
    const created = new UtilizationStoreDB()
    stores.push(created)
    return created
  }
  const stops: (() => void)[] = []

  afterEach(() => {
    for (const stop of stops.splice(0)) stop()
    for (const opened of stores.splice(0)) opened.close()
    vi.unstubAllGlobals()
  })

  it("reaches the browser's other contexts, and this one", async () => {
    const saving = store()
    const inAnother = vi.fn()
    const inThis = vi.fn()
    stops.push(store().onSaved(inAnother), saving.onSaved(inThis))

    saving.announceSaved(BATCH_ID)

    await vi.waitFor(() => {
      expect(inAnother.mock.calls).toEqual([[BATCH_ID]])
      expect(inThis.mock.calls).toEqual([[BATCH_ID]])
    })
  })

  it("no longer reaches a listener that stopped", async () => {
    const saving = store()
    const stopped = vi.fn()
    const listening = vi.fn()
    saving.onSaved(stopped)()
    stops.push(saving.onSaved(listening))

    saving.announceSaved(BATCH_ID)

    await vi.waitFor(() => expect(listening).toHaveBeenCalled())
    expect(stopped).not.toHaveBeenCalled()
  })

  it("is not needed: a browser without the channel saves all the same", () => {
    vi.stubGlobal("BroadcastChannel", undefined)
    const saving = store()
    const stop = saving.onSaved(vi.fn())
    expect(() => saving.announceSaved(BATCH_ID)).not.toThrow()
    expect(stop).not.toThrow()
  })
})
