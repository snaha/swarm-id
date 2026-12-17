// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * What the account writes on the wire (GHSA-6fh9-7572-rmf9): every chunk the
 * device-state feed, the roster and the partition lease send to Bee, scanned
 * for the account's secrets and for a plaintext marker in the payload.
 * Whoever runs the node or gateway, and every node that stores a chunk, sees
 * these bytes, so none of the secrets may appear in them — not as raw bytes,
 * not as the hex text a JSON payload carries — and no payload goes out
 * unencrypted.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { BatchId, PrivateKey } from "@ethersphere/bee-js"
import {
  MockBee,
  MockChunkStore,
  createMockStamper,
  mockFetch,
} from "../proxy/feeds/epochs/test-utils"
import type { UploadTarget } from "../proxy/upload"
import type { ConnectedApp, Device, PostageStamp } from "../schemas"
import { hexToUint8Array } from "../utils/hex"
import {
  BACKUP_KEY_LABEL,
  deriveSecret,
  deriveSwarmEncryptionKey,
} from "../utils/key-derivation"
import { readRoster, resetRosterScanCache } from "./device-roster"
import { chooseFrame, encodeCounters } from "./counter-codec"
import { writePartitionState } from "./partition-state"
import {
  publishDeviceState,
  readLatestDeviceState,
  type DeviceStateView,
} from "./device-state"

const ACCOUNT_ID = "aa".repeat(20)
const DERIVATION_KEY = "d1".repeat(32)
const APP_SECRET = "a5".repeat(32)
const SIGNER_KEY = "5e".repeat(32)
/** Carried in every payload; seen on the wire, a payload went out in clear. */
const DEVICE_ID = "device-wire-marker-7f3a"

/** Every chunk handed to Bee, in the order it was sent. */
class RecordingStore extends MockChunkStore {
  readonly sent: Uint8Array[] = []

  async put(address: string, data: Uint8Array): Promise<void> {
    this.sent.push(data)
    return super.put(address, data)
  }
}

function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer
    }
    return true
  }
  return false
}

/** The forms a hex secret can travel in: raw bytes, and its hex as text. */
function formsOf(hex: string): Uint8Array[] {
  return [hexToUint8Array(hex), new TextEncoder().encode(hex)]
}

const device: Device = {
  deviceId: DEVICE_ID,
  name: DEVICE_ID,
  createdAt: 1_000_000,
  lastSignedInAt: 1_000_000,
}

const app: ConnectedApp = {
  appUrl: "https://app.example",
  appName: "app",
  lastConnectedAt: 1_000_000,
  appSecret: APP_SECRET,
}

const stamp: PostageStamp = {
  batchID: new BatchId("cc".repeat(32)),
  signerKey: new PrivateKey(SIGNER_KEY),
  utilization: 0,
  usable: true,
  depth: 24,
  amount: BigInt(100),
  bucketDepth: 16,
  blockNumber: 1,
  immutableFlag: true,
  exists: true,
  createdAt: 1_000_000,
}

const view: DeviceStateView = {
  connectedApps: [app],
  postageStamps: [stamp],
  accountName: { value: "account", at: 1 },
  defaultPostageStampBatchID: { value: undefined, at: 1 },
  settings: { value: undefined, at: 1 },
  deleted: { value: false, at: 1 },
  accountPublicKey: "02" + "ab".repeat(32),
  accountCreatedAt: 1_000_000,
  partitionCount: 2,
}

/** The account's keys, and a store recording what is sent to Bee. */
async function setUp() {
  const encryptionKey = await deriveSwarmEncryptionKey(DERIVATION_KEY)
  const backupKey = await deriveSecret(encryptionKey, BACKUP_KEY_LABEL)
  const accountKey = new PrivateKey(backupKey)
  const store = new RecordingStore()
  const bee = new MockBee(store)
  // SOC uploads go through fetch; they land in the same store.
  mockFetch(store)
  const secrets = {
    derivationKey: DERIVATION_KEY,
    encryptionKey,
    backupKey,
    appSecret: APP_SECRET,
    signerKey: SIGNER_KEY,
  }
  return { encryptionKey, accountKey, store, bee, secrets }
}

function expectNothingInClear(
  sent: Uint8Array[],
  secrets: Record<string, string>,
): void {
  expect(sent.length).toBeGreaterThan(0)
  for (const [name, hex] of Object.entries(secrets)) {
    for (const form of formsOf(hex)) {
      const leaks = sent.filter((chunk) => contains(chunk, form))
      expect(leaks, `${name} on the wire`).toHaveLength(0)
    }
  }
  const marker = new TextEncoder().encode(DEVICE_ID)
  const clear = sent.filter((chunk) => contains(chunk, marker))
  expect(clear, "a payload in clear").toHaveLength(0)
}

describe("an account publish on the wire", () => {
  const realFetch = globalThis.fetch
  beforeEach(() => {
    resetRosterScanCache()
  })
  afterEach(() => {
    globalThis.fetch = realFetch
  })

  it("carries none of the account's secrets, and reads back with its keys", async () => {
    const { encryptionKey, accountKey, store, bee, secrets } = await setUp()
    const owner = accountKey.publicKey().address()
    const target: UploadTarget = {
      mode: "stamper",
      bee,
      stamper: createMockStamper(),
    }

    await publishDeviceState({
      bee,
      accountId: ACCOUNT_ID,
      device,
      accountKey,
      owner,
      encryptionKey,
      view,
      target,
    })

    expectNothingInClear(store.sent, secrets)

    // The account itself still reads both back.
    const state = await readLatestDeviceState({
      bee,
      accountId: ACCOUNT_ID,
      deviceId: device.deviceId,
      owner,
      encryptionKey,
    })
    // The session's own credential stays on the device that holds it.
    expect(state?.connectedApps[0].appUrl).toBe(app.appUrl)
    expect(state?.connectedApps[0].appSecret).toBeUndefined()
    resetRosterScanCache()
    const roster = await readRoster({
      bee,
      accountId: ACCOUNT_ID,
      owner,
      encryptionKey,
    })
    expect(roster.map((entry) => entry.deviceId)).toEqual([device.deviceId])
  })
})

describe("a partition's state on the wire", () => {
  const realFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = realFetch
  })

  it("carries none of the account's secrets, and no payload in clear", async () => {
    const { encryptionKey, accountKey, store, bee, secrets } = await setUp()
    const stamper = createMockStamper()
    // Counters that differ, so the leaves hold more than a base.
    const BUCKETS = 1 << 16
    const SPREAD = 0xff
    const localCounter = Uint32Array.from(
      { length: BUCKETS },
      (_, bucket) => bucket & SPREAD,
    )

    // Writes the counter leaves, the reference chunk naming them, and the
    // pointer entry naming the reference chunk.
    const { referenceHex } = await writePartitionState({
      bee,
      stamper,
      backupSigner: accountKey,
      swarmEncryptionKey: hexToUint8Array(encryptionKey),
      batchId: stamper.batchId,
      partition: 0,
      localCounter,
      seq: 1,
    })

    // The pointer's payload is the state's reference, address and key; the
    // key half opens the state.
    const ENCRYPTED_REFERENCE_KEY_HEX = 64
    expectNothingInClear(store.sent, {
      ...secrets,
      stateKey: referenceHex.slice(-ENCRYPTED_REFERENCE_KEY_HEX),
    })
    // The counters are no hex secret; their packed leaves must not show.
    const LEAF_SAMPLE_BYTES = 64
    const { leaves } = encodeCounters(localCounter, chooseFrame(localCounter))
    expect(leaves.length).toBeGreaterThan(0)
    for (const leaf of leaves) {
      const sample = leaf.subarray(0, LEAF_SAMPLE_BYTES)
      expect(store.sent.filter((chunk) => contains(chunk, sample))).toEqual([])
    }
  })
})
