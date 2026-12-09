// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest"

import {
  GRANT_CLOCKS,
  effectivePermissions,
  overlayNewer,
  stampClocks,
} from "./permissions"

describe("effectivePermissions", () => {
  it("is off unless turned on for the app (#998)", () => {
    expect(effectivePermissions(undefined)).toEqual({
      dataSharing: false,
      writeAccess: false,
    })
    expect(effectivePermissions({ writeAccess: true })).toEqual({
      dataSharing: false,
      writeAccess: false,
    })
    expect(effectivePermissions({ dataSharing: true })).toEqual({
      dataSharing: true,
      writeAccess: false,
    })
    expect(
      effectivePermissions({ dataSharing: true, writeAccess: true }),
    ).toEqual({ dataSharing: true, writeAccess: true })
  })
})

// Each field of an app's grant rides its own last-writer-wins clock: an
// unrelated edit made on a stale copy must not take an "off" with it.
describe("per-field clocks", () => {
  it("stamp the clock of each field a patch names, present or cleared", () => {
    expect(
      stampClocks({ dataSharing: false, drives: undefined }, GRANT_CLOCKS, 7),
    ).toEqual({
      dataSharing: false,
      dataSharingAt: 7,
      drives: undefined,
      drivesAt: 7,
    })
    expect(stampClocks({ appName: "x" }, GRANT_CLOCKS, 7)).toEqual({
      appName: "x",
    })
  })

  it("overlay each field whose clock is newer on the loser, and nothing else", () => {
    const winner = {
      appName: "a",
      dataSharing: true,
      writeAccess: true,
      writeAccessAt: 3,
    }
    const loser = {
      appName: "b",
      dataSharing: false,
      dataSharingAt: 2,
      writeAccess: false,
      writeAccessAt: 1,
    }
    expect(overlayNewer(winner, loser, GRANT_CLOCKS)).toEqual({
      appName: "a",
      dataSharing: false,
      dataSharingAt: 2,
      writeAccess: true,
      writeAccessAt: 3,
    })
  })
})
