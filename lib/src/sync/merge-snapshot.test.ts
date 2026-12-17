// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "vitest"
import { BatchId, PrivateKey } from "@ethersphere/bee-js"
import {
  mergeAccountSettings,
  mergeSnapshotWithRemote,
  snapshotContainsContribution,
} from "./merge-snapshot"
import type { AccountStateSnapshot } from "../utils/account-state-snapshot"
import { ConnectedAppSchemaV1 } from "../schemas"
import type { Device, ConnectedApp, PostageStamp } from "../schemas"

const SELF_DEVICE_ID = "device-self-111"
const OTHER_DEVICE_ID = "device-other-222"
const ACCOUNT_ID = "aa".repeat(20)

function makeDevice(deviceId: string, lastSignedInAt = 1_000_000): Device {
  return {
    deviceId,
    name: `Device ${deviceId.slice(-3)}`,
    createdAt: 1_000_000,
    lastSignedInAt,
  }
}

function makeStamp(batchHex: string, createdAt = 1_000_000): PostageStamp {
  return {
    batchID: new BatchId(batchHex),
    signerKey: new PrivateKey("22".repeat(32)),
    utilization: 0,
    usable: true,
    depth: 24,
    amount: BigInt(100),
    bucketDepth: 16,
    blockNumber: 1,
    immutableFlag: true,
    exists: true,
    createdAt,
  }
}

function makeConnectedApp(appUrl: string): ConnectedApp {
  return {
    appUrl,
    appName: appUrl,
    lastConnectedAt: 1_000_000,
  }
}

function makeSnapshot(overrides: {
  devices?: Device[]
  connectedApps?: ConnectedApp[]
  postageStamps?: PostageStamp[]
  accountName?: string
  partitionCount?: number
}): AccountStateSnapshot {
  return {
    version: 1,
    timestamp: 1_000_000,
    accountId: ACCOUNT_ID,
    metadata: {
      accountName: overrides.accountName ?? "test account",
      defaultPostageStampBatchID: "cc".repeat(32),
      publicKey: "00".repeat(33),
      createdAt: 1_000_000,
      lastModified: 1_000_000,
      devices: overrides.devices ?? [],
      partitionCount: overrides.partitionCount ?? 4,
    },
    connectedApps: overrides.connectedApps ?? [],
    postageStamps: overrides.postageStamps ?? [],
  }
}

describe("mergeSnapshotWithRemote — devices union", () => {
  it("returns local unchanged when remote is undefined", () => {
    const local = makeSnapshot({ devices: [makeDevice(SELF_DEVICE_ID)] })
    const result = mergeSnapshotWithRemote(local, undefined)
    expect(result).toBe(local)
  })

  it("unions devices when each side has different entries", () => {
    const local = makeSnapshot({ devices: [makeDevice(SELF_DEVICE_ID)] })
    const remote = makeSnapshot({ devices: [makeDevice(OTHER_DEVICE_ID)] })
    const result = mergeSnapshotWithRemote(local, remote)
    const ids = result.metadata.devices.map((d) => d.deviceId).sort()
    expect(ids).toEqual([OTHER_DEVICE_ID, SELF_DEVICE_ID].sort())
  })

  it("prefers larger lastSignedInAt on duplicate deviceIds", () => {
    const local = makeSnapshot({
      devices: [makeDevice(SELF_DEVICE_ID, 5_000_000)],
    })
    const remote = makeSnapshot({
      devices: [makeDevice(SELF_DEVICE_ID, 1_000_000)],
    })
    const result = mergeSnapshotWithRemote(local, remote)
    const self = result.metadata.devices.find(
      (d) => d.deviceId === SELF_DEVICE_ID,
    )
    expect(self?.lastSignedInAt).toBe(5_000_000)
  })

  it("local wins on equal lastSignedInAt", () => {
    const local = makeSnapshot({
      devices: [{ ...makeDevice(SELF_DEVICE_ID, 1_000_000), name: "local" }],
    })
    const remote = makeSnapshot({
      devices: [{ ...makeDevice(SELF_DEVICE_ID, 1_000_000), name: "remote" }],
    })
    const result = mergeSnapshotWithRemote(local, remote)
    expect(
      result.metadata.devices.find((d) => d.deviceId === SELF_DEVICE_ID)?.name,
    ).toBe("local")
  })

  it("a removal tombstone supersedes an older sign-in (removal propagates)", () => {
    // device 1 removed device 2 and published the tombstone; device 2's older
    // snapshot still has itself active. The newer removal must win.
    const active = makeDevice(OTHER_DEVICE_ID, 1_000_000)
    const removed = {
      ...makeDevice(OTHER_DEVICE_ID, 1_000_000),
      removedAt: 5_000_000,
    }
    const result = mergeSnapshotWithRemote(
      makeSnapshot({ devices: [active] }), // local: still active
      makeSnapshot({ devices: [removed] }), // remote: removed (newer)
    )
    const entry = result.metadata.devices.find(
      (d) => d.deviceId === OTHER_DEVICE_ID,
    )
    expect(result.metadata.devices).toHaveLength(1) // tombstone retained, not dropped
    expect(entry?.removedAt).toBe(5_000_000)
  })

  // #643 corrects a partition device's label — three identical "Safari on Mac"
  // rows become one per dApp — on whichever context learned the better name.
  // A rename moves no clock this merge ranks on and a tie favours local, so the
  // name needs a clock of its own or every OTHER context keeps its stale copy (#663).
  it("a rename propagates though it carries no sign-in recency", () => {
    const stale = {
      ...makeDevice(OTHER_DEVICE_ID, 1_000_000),
      name: "Safari on Mac",
    }
    const renamed = {
      ...makeDevice(OTHER_DEVICE_ID, 1_000_000),
      name: "Safari on Mac · a.example",
      nameUpdatedAt: 7_000_000,
    }
    const result = mergeSnapshotWithRemote(
      makeSnapshot({ devices: [stale] }), // local: wins the recency tie
      makeSnapshot({ devices: [renamed] }), // remote: the correction
    )
    const entry = result.metadata.devices.find(
      (d) => d.deviceId === OTHER_DEVICE_ID,
    )
    expect(entry?.name).toBe("Safari on Mac · a.example")
    expect(entry?.nameUpdatedAt).toBe(7_000_000)
  })

  // The name rides its own clock and nothing else rides with it: a rename made
  // over a stale copy must not drag that copy's sign-in state along, or it
  // would resurrect a device somebody removed meanwhile.
  it("a rename does not carry the rest of its stale record", () => {
    const removed = {
      ...makeDevice(OTHER_DEVICE_ID, 1_000_000),
      removedAt: 5_000_000,
    }
    const renamed = {
      ...makeDevice(OTHER_DEVICE_ID, 1_000_000),
      name: "Safari on Mac · a.example",
      nameUpdatedAt: 7_000_000,
    }
    const result = mergeSnapshotWithRemote(
      makeSnapshot({ devices: [removed] }), // local: tombstoned, newer record
      makeSnapshot({ devices: [renamed] }), // remote: renamed, still active
    )
    const entry = result.metadata.devices.find(
      (d) => d.deviceId === OTHER_DEVICE_ID,
    )
    expect(entry?.removedAt).toBe(5_000_000) // tombstone stands
    expect(entry?.name).toBe("Safari on Mac · a.example") // name still lands
  })

  it("a newer sign-in resurrects a removed device", () => {
    // device 2 was removed (removedAt 5M) but has since signed in again
    // (lastSignedInAt 9M). The fresh sign-in re-activates it.
    const signedInAgain = makeDevice(OTHER_DEVICE_ID, 9_000_000)
    const removed = {
      ...makeDevice(OTHER_DEVICE_ID, 1_000_000),
      removedAt: 5_000_000,
    }
    const result = mergeSnapshotWithRemote(
      makeSnapshot({ devices: [signedInAgain] }), // local: re-signed-in (no tombstone)
      makeSnapshot({ devices: [removed] }), // remote: removed (older)
    )
    const entry = result.metadata.devices.find(
      (d) => d.deviceId === OTHER_DEVICE_ID,
    )
    expect(entry?.removedAt).toBeUndefined()
    expect(entry?.lastSignedInAt).toBe(9_000_000)
  })
})

describe("mergeSnapshotWithRemote — apps / stamps", () => {
  it("unions postage stamps by batchID, local wins on duplicate", () => {
    const localStamp = makeStamp("aa".repeat(32))
    const remoteStamp = makeStamp("bb".repeat(32))
    const result = mergeSnapshotWithRemote(
      makeSnapshot({ postageStamps: [localStamp] }),
      makeSnapshot({ postageStamps: [remoteStamp] }),
    )
    expect(result.postageStamps.map((s) => s.batchID.toHex()).sort()).toEqual(
      [localStamp.batchID.toHex(), remoteStamp.batchID.toHex()].sort(),
    )
  })

  it("a newer deletedAt tombstone supersedes a stale active stamp (deletion propagates)", () => {
    // device 1 deleted the stamp and published the tombstone; device 2 still
    // has it active. The newer tombstone must win so the deletion propagates.
    const batchHex = "dd".repeat(32)
    const active = makeStamp(batchHex, 1_000_000)
    const tombstone = {
      ...makeStamp(batchHex, 1_000_000),
      deletedAt: 5_000_000,
    }
    const result = mergeSnapshotWithRemote(
      makeSnapshot({ postageStamps: [active] }), // local (device 2): still active
      makeSnapshot({ postageStamps: [tombstone] }), // remote (device 1): deleted
    )
    expect(result.postageStamps).toHaveLength(1) // tombstone retained, not dropped
    expect(result.postageStamps[0].deletedAt).toBe(5_000_000)
  })

  it("local deletion is not undone by an older remote active copy (publish merge)", () => {
    // The publish case: device 1 deleted locally; the remote snapshot still has
    // the stamp active (older). LWW keeps the tombstone.
    const batchHex = "ee".repeat(32)
    const tombstone = {
      ...makeStamp(batchHex, 1_000_000),
      deletedAt: 5_000_000,
    }
    const staleActive = makeStamp(batchHex, 1_000_000)
    const result = mergeSnapshotWithRemote(
      makeSnapshot({ postageStamps: [tombstone] }), // local (device 1): deleted
      makeSnapshot({ postageStamps: [staleActive] }), // remote: still active (older)
    )
    expect(result.postageStamps).toHaveLength(1)
    expect(result.postageStamps[0].deletedAt).toBe(5_000_000)
  })

  it("a fresh re-add (createdAt newer than the tombstone) resurrects a deleted stamp", () => {
    // The stamp was deleted (deletedAt 5M) then the same batch re-added with a
    // fresh createdAt (9M > 5M). The re-add must win so it re-activates — mirrors
    // device resurrection via a newer lastSignedInAt.
    const batchHex = "ff".repeat(32)
    const tombstone = {
      ...makeStamp(batchHex, 1_000_000),
      deletedAt: 5_000_000,
    }
    const readded = makeStamp(batchHex, 9_000_000)
    const result = mergeSnapshotWithRemote(
      makeSnapshot({ postageStamps: [readded] }), // local: re-added (newer)
      makeSnapshot({ postageStamps: [tombstone] }), // remote: still deleted (older)
    )
    expect(result.postageStamps).toHaveLength(1)
    expect(result.postageStamps[0].deletedAt).toBeUndefined()
    expect(result.postageStamps[0].createdAt).toBe(9_000_000)
  })

  it("a newer nameUpdatedAt rename supersedes a stale copy (renames propagate)", () => {
    // device 1 renamed the stamp (nameUpdatedAt 5M); device 2 still has the old
    // copy with the same createdAt. Without the name clock the two would tie
    // and each device would keep its own copy — the rename must win.
    const batchHex = "ab".repeat(32)
    const stale = makeStamp(batchHex, 1_000_000)
    const renamed = {
      ...makeStamp(batchHex, 1_000_000),
      name: "Photos",
      nameUpdatedAt: 5_000_000,
    }
    const result = mergeSnapshotWithRemote(
      makeSnapshot({ postageStamps: [stale] }), // local (device 2): old copy
      makeSnapshot({ postageStamps: [renamed] }), // remote (device 1): renamed
    )
    expect(result.postageStamps).toHaveLength(1)
    expect(result.postageStamps[0].name).toBe("Photos")
    expect(result.postageStamps[0].nameUpdatedAt).toBe(5_000_000)
  })

  it("a newer tombstone still beats an older edit (deletion wins over stale dilute)", () => {
    const batchHex = "ba".repeat(32)
    const diluted = {
      ...makeStamp(batchHex, 1_000_000),
      depth: 26,
      updatedAt: 5_000_000,
    }
    const tombstone = {
      ...makeStamp(batchHex, 1_000_000),
      deletedAt: 9_000_000,
    }
    const result = mergeSnapshotWithRemote(
      makeSnapshot({ postageStamps: [diluted] }),
      makeSnapshot({ postageStamps: [tombstone] }),
    )
    expect(result.postageStamps).toHaveLength(1)
    expect(result.postageStamps[0].deletedAt).toBe(9_000_000)
  })

  it("a concurrent rename and dilute both survive the merge", () => {
    // device 1 diluted/topped-up (updatedAt 5M: new depth/amount/batchTTL);
    // device 2, not yet synced, renamed the SAME drive later (nameUpdatedAt 6M)
    // over its stale copy. Whole-record LWW would install device 2's record and
    // erase the paid dilution — the name must ride its own clock instead.
    const batchHex = "cd".repeat(32)
    const diluted = {
      ...makeStamp(batchHex, 1_000_000),
      depth: 26,
      amount: BigInt(400),
      batchTTL: 7_200,
      updatedAt: 5_000_000,
    }
    const renamedStale = {
      ...makeStamp(batchHex, 1_000_000),
      name: "Holiday photos",
      nameUpdatedAt: 6_000_000,
    }
    const result = mergeSnapshotWithRemote(
      makeSnapshot({ postageStamps: [renamedStale] }), // local (device 2)
      makeSnapshot({ postageStamps: [diluted] }), // remote (device 1)
    )
    expect(result.postageStamps).toHaveLength(1)
    expect(result.postageStamps[0].depth).toBe(26)
    expect(result.postageStamps[0].amount).toBe(BigInt(400))
    expect(result.postageStamps[0].batchTTL).toBe(7_200)
    expect(result.postageStamps[0].name).toBe("Holiday photos")
    expect(result.postageStamps[0].nameUpdatedAt).toBe(6_000_000)
  })

  it("a rename does not resurrect a deleted stamp (name-only overlay)", () => {
    // device 1 deleted the drive (deletedAt 5M); device 2 renamed it later
    // (nameUpdatedAt 6M) without having seen the deletion. Renames carry no
    // node-state recency, so the tombstone must survive — with the newer name
    // folded in for whenever the batch is re-added.
    const batchHex = "dc".repeat(32)
    const tombstone = {
      ...makeStamp(batchHex, 1_000_000),
      deletedAt: 5_000_000,
    }
    const renamedStale = {
      ...makeStamp(batchHex, 1_000_000),
      name: "Holiday photos",
      nameUpdatedAt: 6_000_000,
    }
    const result = mergeSnapshotWithRemote(
      makeSnapshot({ postageStamps: [renamedStale] }),
      makeSnapshot({ postageStamps: [tombstone] }),
    )
    expect(result.postageStamps).toHaveLength(1)
    expect(result.postageStamps[0].deletedAt).toBe(5_000_000)
    expect(result.postageStamps[0].name).toBe("Holiday photos")
  })

  it("unions connectedApps by appUrl", () => {
    const a = makeConnectedApp("https://app-a.example")
    const b = makeConnectedApp("https://app-b.example")
    const c = makeConnectedApp("https://app-c.example")
    const result = mergeSnapshotWithRemote(
      makeSnapshot({ connectedApps: [a] }),
      makeSnapshot({ connectedApps: [b, c] }),
    )
    expect(result.connectedApps).toHaveLength(3)
  })

  it("a newer remote revocation tombstone supersedes a stale local active app", () => {
    // The device-2 case: device 1 revoked the app and published a tombstone;
    // device 2 still has the app active. The newer tombstone must win so the
    // revocation propagates.
    const active = makeConnectedApp("https://app.example")
    const tombstone = {
      ...makeConnectedApp("https://app.example"),
      disconnectedAt: 5_000_000,
      revokedAt: 5_000_000,
      connectedUntil: undefined,
      appSecret: undefined,
    }
    const result = mergeSnapshotWithRemote(
      makeSnapshot({ connectedApps: [active] }), // local (device 2): still active
      makeSnapshot({ connectedApps: [tombstone] }), // remote (device 1): revoked
    )
    expect(result.connectedApps).toHaveLength(1)
    expect(result.connectedApps[0].revokedAt).toBe(5_000_000)
  })

  // #681: every write to an entry used to bump one `updatedAt` that ranked the
  // WHOLE entry, so an edit that says nothing about whether the app is still
  // connected — picking a drive for it, which the connect flow's own picker
  // does — outranked a revoke made elsewhere and took the tombstone with it,
  // credential included. Membership rides the markers that state it, exactly as
  // a device's does (`max(removedAt, lastSignedInAt)`).
  it("a drive picked on a stale copy does not undo a revoke", () => {
    const tombstone = {
      ...makeConnectedApp("https://app.example"),
      disconnectedAt: 5_000_000,
      revokedAt: 5_000_000,
      appSecret: undefined,
      connectedUntil: undefined,
    }
    // Device 2 has not seen the revoke and points the app at a drive: newer
    // than the revoke, and about something else entirely.
    const staleWithNewStamp = {
      ...makeConnectedApp("https://app.example"),
      appSecret: "33".repeat(32),
      drives: [new BatchId("cc".repeat(32))],
      drivesAt: 9_000_000,
    }
    const result = mergeSnapshotWithRemote(
      makeSnapshot({ connectedApps: [staleWithNewStamp] }),
      makeSnapshot({ connectedApps: [tombstone] }),
    )
    expect(result.connectedApps).toHaveLength(1)
    expect(result.connectedApps[0].revokedAt).toBe(5_000_000)
    expect(result.connectedApps[0].appSecret).toBeUndefined()
  })

  // The other half of the overlay, and the reason it has to exist: a drive
  // choice moves no membership field, so without a clock of its own it ties
  // with every stale copy of the entry and loses.
  it("a newer drive choice propagates between two live copies", () => {
    const chosen = {
      ...makeConnectedApp("https://app.example"),
      drives: [new BatchId("cc".repeat(32))],
      drivesAt: 9_000_000,
    }
    const stale = makeConnectedApp("https://app.example")
    const result = mergeSnapshotWithRemote(
      makeSnapshot({ connectedApps: [stale] }),
      makeSnapshot({ connectedApps: [chosen] }),
    )
    const { drives } = result.connectedApps[0]
    expect(drives !== "all" && drives?.map((b) => b.toHex())).toEqual([
      "cc".repeat(32),
    ])
  })

  // Each grant field rides its own clock (#885): a drive picked on a stale
  // copy carries that copy's switches, and must not revert a pin made elsewhere.
  it("a switch pinned on one copy survives a newer drive choice made on a stale one", () => {
    const pinned = {
      ...makeConnectedApp("https://app.example"),
      dataSharing: false,
      dataSharingAt: 8_000_000,
      writeAccess: false,
      writeAccessAt: 8_000_000,
      sessionDuration: 7,
      sessionDurationAt: 8_000_000,
    }
    const staleWithNewDrive = {
      ...makeConnectedApp("https://app.example"),
      drives: [new BatchId("cc".repeat(32))],
      drivesAt: 9_000_000,
    }
    const result = mergeSnapshotWithRemote(
      makeSnapshot({ connectedApps: [staleWithNewDrive] }),
      makeSnapshot({ connectedApps: [pinned] }),
    )
    expect(result.connectedApps[0]).toMatchObject({
      dataSharing: false,
      writeAccess: false,
      sessionDuration: 7,
      drivesAt: 9_000_000,
    })
    const { drives } = result.connectedApps[0]
    expect(drives !== "all" && drives?.map((b) => b.toHex())).toEqual([
      "cc".repeat(32),
    ])
  })

  // The drives clock is `drivesAt`, as main stores it: a record written by a
  // main-era client must keep its clock through the schema, or a stale copy
  // with newer membership recency wins the drives and reverts a narrowing.
  it("a main-shaped drive grant keeps its clock through the schema", () => {
    const narrowed = ConnectedAppSchemaV1.parse({
      appUrl: "https://app.example",
      appName: "https://app.example",
      lastConnectedAt: 100,
      drives: ["cc".repeat(32)],
      drivesAt: 200,
    })
    const stale = {
      ...makeConnectedApp("https://app.example"),
      lastConnectedAt: 300,
      drives: "all" as const,
    }
    const result = mergeSnapshotWithRemote(
      makeSnapshot({ connectedApps: [stale] }),
      makeSnapshot({ connectedApps: [narrowed] }),
    )
    const { drives } = result.connectedApps[0]
    expect(drives !== "all" && drives?.map((b) => b.toHex())).toEqual([
      "cc".repeat(32),
    ])
  })

  it("a newer switch pin propagates between two live copies", () => {
    const pinned = {
      ...makeConnectedApp("https://app.example"),
      writeAccess: false,
      writeAccessAt: 9_000_000,
    }
    const result = mergeSnapshotWithRemote(
      makeSnapshot({
        connectedApps: [makeConnectedApp("https://app.example")],
      }),
      makeSnapshot({ connectedApps: [pinned] }),
    )
    expect(result.connectedApps[0].writeAccess).toBe(false)
  })

  // A removal is not permanent: connecting again clears both markers and sets a
  // fresh `lastConnectedAt`, which is what has to outrank the tombstone.
  it("a genuine reconnect beats an older removal", () => {
    const tombstone = {
      ...makeConnectedApp("https://app.example"),
      disconnectedAt: 5_000_000,
      revokedAt: 5_000_000,
    }
    const reconnected = {
      ...makeConnectedApp("https://app.example"),
      lastConnectedAt: 9_000_000,
      appSecret: "44".repeat(32),
    }
    const result = mergeSnapshotWithRemote(
      makeSnapshot({ connectedApps: [reconnected] }),
      makeSnapshot({ connectedApps: [tombstone] }),
    )
    expect(result.connectedApps[0].revokedAt).toBeUndefined()
    expect(result.connectedApps[0].appSecret).toBe("44".repeat(32))
  })

  it("local revocation is not undone by an older remote active copy (publish merge)", () => {
    // The publish case: device 1 revoked locally; the remote snapshot still has
    // the app active (older). LWW keeps the tombstone.
    const tombstone = {
      ...makeConnectedApp("https://app.example"),
      disconnectedAt: 5_000_000,
      revokedAt: 5_000_000,
    }
    const staleActive = makeConnectedApp("https://app.example")
    const result = mergeSnapshotWithRemote(
      makeSnapshot({ connectedApps: [tombstone] }), // local (device 1): revoked
      makeSnapshot({ connectedApps: [staleActive] }), // remote: still active (older)
    )
    expect(result.connectedApps).toHaveLength(1)
    expect(result.connectedApps[0].revokedAt).toBe(5_000_000)
  })
})

// The figure is the fullest bucket a device has seen, and each device sees its
// own partition: the merge keeps the highest, whichever record wins.
describe("mergeSnapshotWithRemote — how full a drive is", () => {
  const BATCH = "bd".repeat(32)
  const merged = (local: PostageStamp, remote: PostageStamp) =>
    mergeSnapshotWithRemote(
      makeSnapshot({ postageStamps: [local], partitionCount: 2 }),
      makeSnapshot({ postageStamps: [remote], partitionCount: 2 }),
    ).postageStamps[0]

  it("is not lowered by a peer's newer record", () => {
    const result = merged(
      { ...makeStamp(BATCH), utilization: 0.9, updatedAt: 2_000_000 },
      { ...makeStamp(BATCH), utilization: 0.1, updatedAt: 5_000_000 },
    )
    expect(result.updatedAt).toBe(5_000_000)
    expect(result.utilization).toBe(0.9)
  })

  it("rises to a peer's figure, though ours is the newer record", () => {
    const result = merged(
      { ...makeStamp(BATCH), utilization: 0.1, updatedAt: 5_000_000 },
      { ...makeStamp(BATCH), utilization: 0.9, updatedAt: 2_000_000 },
    )
    expect(result.updatedAt).toBe(5_000_000)
    expect(result.utilization).toBe(0.9)
  })

  it("is brought to the depth of the record that wins", () => {
    // A partition's bucket holds 7 chunks at depth 20 and 15 at depth 21.
    const result = merged(
      { ...makeStamp(BATCH), depth: 20, utilization: 1 },
      { ...makeStamp(BATCH), depth: 21, utilization: 0, updatedAt: 5_000_000 },
    )
    expect(result.depth).toBe(21)
    expect(result.utilization).toBeCloseTo(7 / 15)
  })
})

describe("mergeSnapshotWithRemote — scalar metadata fields", () => {
  it("local wins for accountName / partitionCount", () => {
    const result = mergeSnapshotWithRemote(
      makeSnapshot({ accountName: "local name", partitionCount: 4 }),
      makeSnapshot({ accountName: "remote name", partitionCount: 2 }),
    )
    expect(result.metadata.accountName).toBe("local name")
    expect(result.metadata.partitionCount).toBe(4)
  })

  it("refreshes lastModified and snapshot timestamp to now", () => {
    const before = Date.now()
    const result = mergeSnapshotWithRemote(makeSnapshot({}), makeSnapshot({}))
    const after = Date.now()
    expect(result.timestamp).toBeGreaterThanOrEqual(before)
    expect(result.timestamp).toBeLessThanOrEqual(after)
    expect(result.metadata.lastModified).toBeGreaterThanOrEqual(before)
  })
})

describe("snapshotContainsContribution", () => {
  it("is true when latest is a superset of mine (co-writer published us)", () => {
    const mine = makeSnapshot({ devices: [makeDevice(SELF_DEVICE_ID)] })
    const latest = makeSnapshot({
      devices: [makeDevice(SELF_DEVICE_ID), makeDevice(OTHER_DEVICE_ID)],
    })
    expect(snapshotContainsContribution(mine, latest)).toBe(true)
  })

  it("is true for equal sets (ignoring timestamps)", () => {
    const mine = makeSnapshot({
      devices: [makeDevice(SELF_DEVICE_ID, 1_000_000)],
      connectedApps: [makeConnectedApp("https://app.example")],
    })
    const latest = makeSnapshot({
      devices: [makeDevice(SELF_DEVICE_ID, 9_000_000)],
      connectedApps: [makeConnectedApp("https://app.example")],
    })
    expect(snapshotContainsContribution(mine, latest)).toBe(true)
  })

  it("is false when latest is missing my device (genuine loss)", () => {
    const mine = makeSnapshot({ devices: [makeDevice(SELF_DEVICE_ID)] })
    const latest = makeSnapshot({ devices: [makeDevice(OTHER_DEVICE_ID)] })
    expect(snapshotContainsContribution(mine, latest)).toBe(false)
  })

  it("is false when latest is missing one of my connected apps", () => {
    const mine = makeSnapshot({
      connectedApps: [makeConnectedApp("https://app.example")],
    })
    const latest = makeSnapshot({ connectedApps: [] })
    expect(snapshotContainsContribution(mine, latest)).toBe(false)
  })

  it("is false when latest is missing one of my postage stamps", () => {
    const mine = makeSnapshot({ postageStamps: [makeStamp("aa".repeat(32))] })
    const latest = makeSnapshot({ postageStamps: [makeStamp("bb".repeat(32))] })
    expect(snapshotContainsContribution(mine, latest)).toBe(false)
  })
})

describe("mergeAccountSettings", () => {
  it("takes the newer settings whole", () => {
    expect(
      mergeAccountSettings(
        { value: { appSessionDuration: 1 }, at: 5 },
        { value: { appSessionDuration: 2 }, at: 9 },
      ),
    ).toEqual({ value: { appSessionDuration: 2 }, at: 9 })
    expect(
      mergeAccountSettings(
        { value: undefined, at: 0 },
        { value: undefined, at: 0 },
      ),
    ).toEqual({ value: undefined, at: 0 })
  })
})
