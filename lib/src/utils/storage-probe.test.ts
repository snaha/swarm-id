// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from "vitest"
import { isAppStorageApart, markAppStorageApart } from "./storage-probe"

describe("the mark that apps keep their storage apart", () => {
  afterEach(() => vi.unstubAllGlobals())

  it("is read back once left, and not before", () => {
    const store = new Map<string, string>()
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
    })

    expect(isAppStorageApart()).toBe(false)
    markAppStorageApart()
    expect(isAppStorageApart()).toBe(true)
  })

  it("reads as not left where storage throws", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("denied")
      },
      setItem: () => {
        throw new Error("denied")
      },
    })

    markAppStorageApart()
    expect(isAppStorageApart()).toBe(false)
  })
})
