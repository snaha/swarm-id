// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * One device, two contexts publishing its device-state feed: the identity UI
 * through the account's default drive, and a same-site app's proxy (same
 * storage, so the same device id) through the app's own drive. Each holds the
 * Web Lock of its own batch (#1113).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  DEVICE_STATE_LOCK_WAIT_MS,
  writeDeviceState,
  type DeviceStateView,
} from "./device-state"
import { FakeLockManager } from "../utils/fake-web-locks"
import { TimeoutError } from "../utils/promise"
import { uint8ArrayToHex } from "../utils/hex"
import {
  MockBee,
  MockChunkStore,
  createMockStamper,
  createTestSigner,
  mockFetch,
} from "../proxy/feeds/epochs/test-utils"

const ACCOUNT_ID = "aa".repeat(20)
const DEVICE_ID = "device-d"
const ENCRYPTION_KEY = "e1".repeat(32)
const ACCOUNT_CREATED_AT = 1_000_000
const PARTITION_COUNT = 2

function view(accountName: string): DeviceStateView {
  return {
    connectedApps: [],
    postageStamps: [],
    accountName: { value: accountName, at: 2 },
    defaultPostageStampBatchID: { value: undefined, at: 1 },
    settings: { value: undefined, at: 1 },
    deleted: { value: false, at: 1 },
    accountPublicKey: "02" + "ab".repeat(32),
    accountCreatedAt: ACCOUNT_CREATED_AT,
    partitionCount: PARTITION_COUNT,
  }
}

describe("two contexts of one device publishing its device state", () => {
  const accountKey = createTestSigner()
  let store: MockChunkStore
  let bee: MockBee

  beforeEach(() => {
    store = new MockChunkStore()
    bee = new MockBee(store)
    mockFetch(store, accountKey.publicKey().address())
    vi.stubGlobal("navigator", { locks: new FakeLockManager() })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const write = (accountName: string) =>
    writeDeviceState({
      accountId: ACCOUNT_ID,
      deviceId: DEVICE_ID,
      accountKey,
      encryptionKey: ENCRYPTION_KEY,
      view: view(accountName),
      target: { mode: "stamper", bee, stamper: createMockStamper() },
    })

  /** The feed update's SOC address, the last chunk `writeDeviceState` wrote. */
  async function publish(accountName: string): Promise<string> {
    const { chunkAddresses } = await write(accountName)
    return uint8ArrayToHex(chunkAddresses.at(-1)!)
  }

  for (const earlier of [false, true]) {
    const when = earlier ? "after an earlier update" : "as the first update"
    it(`write different addresses, ${when}`, async () => {
      if (earlier) await publish("before")
      const [ui, proxy] = await Promise.all([
        publish("from the UI"),
        publish("from the proxy"),
      ])
      expect(proxy).not.toBe(ui)
    })
  }

  it("gives up on a feed another context never lets go of, before uploading", async () => {
    let release = () => {}
    void navigator.locks.request(
      `swarm-devstate-${ACCOUNT_ID}-${DEVICE_ID}`,
      { mode: "exclusive" },
      () => new Promise<void>((resolve) => (release = resolve)),
    )
    vi.useFakeTimers()
    try {
      const outcome = expect(write("waits")).rejects.toBeInstanceOf(
        TimeoutError,
      )
      await vi.advanceTimersByTimeAsync(DEVICE_STATE_LOCK_WAIT_MS)
      await outcome
      // Nothing was stamped for a write that never ran, and it does not run
      // once the holder lets go.
      expect(store.size()).toBe(0)
      release()
      await vi.runAllTimersAsync()
      expect(store.size()).toBe(0)
    } finally {
      vi.useRealTimers()
      release()
    }
  })

  it("reports a write granted as its wait ran out by the write's own failure", async () => {
    // A lock manager that grants a request with a signal in the same task
    // that signal aborts, which the Web Locks API allows, and one without at
    // once.
    vi.stubGlobal("navigator", {
      locks: {
        request: <T>(
          _name: string,
          { signal }: { signal?: AbortSignal },
          callback: () => Promise<T>,
        ) =>
          signal
            ? new Promise<T>((resolve, reject) =>
                signal.addEventListener("abort", () =>
                  callback().then(resolve, reject),
                ),
              )
            : callback(),
      },
    })
    const beeDown = new Error("bee down")
    vi.stubGlobal("fetch", () => Promise.reject(beeDown))
    vi.useFakeTimers()
    try {
      const outcome = expect(write("granted late")).rejects.toThrow(
        beeDown.message,
      )
      await vi.advanceTimersByTimeAsync(DEVICE_STATE_LOCK_WAIT_MS)
      await outcome
    } finally {
      vi.useRealTimers()
    }
  })
})
