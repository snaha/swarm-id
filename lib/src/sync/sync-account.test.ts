// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, vi, beforeEach } from "vitest"
import { EthAddress, BatchId, type Bee } from "@ethersphere/bee-js"
import { createSyncAccount } from "./sync-account"
import { deserializeDeviceState } from "./device-state"
import { ensureInRoster, rosterRetryDelayMs } from "./device-roster"
import type {
  AccountsStoreInterface,
  PostageStampsStoreInterface,
} from "./store-interfaces"
import type { UtilizationStoreDB } from "../storage/utilization-store"
import {
  TEST_ETH_ADDRESS_HEX,
  TEST_BATCH_ID_HEX,
  createAccount,
  createConnectedApp,
  createPostageStamp,
} from "../test-fixtures"
import { PartitionContendedError } from "./batch-write-coordinator"
import {
  NUM_BUCKETS,
  calculateUtilization,
  updateAfterWrite,
} from "../utils/batch-utilization"
import { readPublishedCounter } from "./published-counter"

// ============================================================================
// Mock Factories
// ============================================================================

function createMockStores(
  accountOverrides?: Partial<ReturnType<typeof createAccount>>,
) {
  const connectedApp = createConnectedApp({ appSecret: undefined })
  const stamp = createPostageStamp()
  const account = createAccount({
    name: "Test Account",
    defaultPostageStampBatchID: new BatchId(TEST_BATCH_ID_HEX),
    connectedApps: [connectedApp],
    postageStamps: [stamp],
    ...accountOverrides,
  })

  const accountsStore: AccountsStoreInterface = {
    getAccount: vi.fn((id: EthAddress) =>
      id.toHex() === TEST_ETH_ADDRESS_HEX ? account : undefined,
    ),
  }

  // Built on the mock stamper class's prototype so sync-account's
  // `instanceof UtilizationAwareStamper` narrowing accepts it.
  const mockStamper = Object.assign(
    Object.create(MockUtilizationAwareStamper.prototype) as Record<
      string,
      unknown
    >,
    {
      stamp: vi.fn().mockResolvedValue({
        batchId: new Uint8Array(32),
        index: new Uint8Array(8),
        timestamp: new Uint8Array(8),
        signature: new Uint8Array(65),
      }),
      flush: vi.fn().mockResolvedValue(undefined),
    },
  )

  const postageStampsStore: PostageStampsStoreInterface = {
    getStamp: vi.fn((batchID: BatchId) =>
      batchID.toHex() === TEST_BATCH_ID_HEX ? stamp : undefined,
    ),
    getStamper: vi.fn().mockResolvedValue(mockStamper),
    updateStampUtilization: vi.fn(),
  }

  return {
    accountsStore,
    postageStampsStore,
    mockStamper,
  }
}

// Bee mock with a downloadChunk that succeeds, so the post-upload verification
// probe in syncAccount sees the root chunk as retrievable and returns status
// "success" rather than "success-unverified".
function createMockBee(): Bee {
  return {
    url: "http://mock-bee",
    downloadChunk: vi.fn().mockResolvedValue(new Uint8Array(105)),
  } as unknown as Bee
}

// ============================================================================
// Upload & Epoch Mock Setup
// ============================================================================

// Track what was uploaded. Phase 3a writes TWO feeds per sync (the device-state
// blob, then the device-registry blob), so capture every upload in order;
// `capturedUploadData` keeps the last for back-compat.
let capturedUploads: Uint8Array[]
let capturedUploadData: Uint8Array | undefined
let capturedEncryptionKey: Uint8Array | undefined
let uploadCallCount: number
let epochUpdateCallCount: number
let capturedEpochReference: Uint8Array | undefined

const FAKE_UPLOAD_REFERENCE = "ab".repeat(32)
const FAKE_SOC_ADDRESS = new Uint8Array(32).fill(0xee)

vi.mock("../proxy/upload", () => ({
  uploadData: vi.fn(
    async (
      _target: unknown,
      data: Uint8Array,
      options?: { encryptionKey?: Uint8Array | boolean },
    ) => {
      capturedUploads.push(data)
      capturedUploadData = data
      capturedEncryptionKey = options?.encryptionKey as Uint8Array | undefined
      uploadCallCount++
      return {
        reference: FAKE_UPLOAD_REFERENCE,
        chunkAddresses: [new Uint8Array(32).fill(0xaa)],
      }
    },
  ),
}))

// Use a real class for the mock so `new BasicEpochUpdater(...)` works
const mockUpdate = vi.fn()
// Shared across all AsyncEpochFinder instances so a test can sequence both the
// pre-write remote fetch and the post-write verify reads (both go via findAt).
const mockFindAt = vi.fn(async (): Promise<Uint8Array | undefined> => undefined)

vi.mock("../proxy/feeds/epochs", () => {
  return {
    BasicEpochUpdater: class MockBasicEpochUpdater {
      update = mockUpdate
      getOwner = vi.fn(() => new EthAddress("a".repeat(40)))
    },
    // Pre-write remote-snapshot fetch + post-write verify both read via
    // AsyncEpochFinder; default returns empty so the merge sees no remote
    // state and the verify treats the write as "won".
    AsyncEpochFinder: class MockAsyncEpochFinder {
      findAt = mockFindAt
    },
  }
})

// tryFetchLatestSnapshot downloads + deserializes the snapshot the finder
// points at. Default is never reached (findAt → undefined); the verify-retry
// tests override it with a serialized peer snapshot. `vi.hoisted` so the
// reference is initialized before the hoisted `vi.mock` factory runs.
const mockDownloadData = vi.hoisted(() =>
  vi.fn(async (): Promise<Uint8Array> => new Uint8Array()),
)
vi.mock("../proxy/download-data", () => ({
  downloadDataWithChunkAPI: mockDownloadData,
}))

// Mock utilization to avoid complexity in these tests. Partial mock: real
// constants (e.g. NUM_BUCKETS) stay available to transitive imports like
// partition-state's module-scope schema. The stamper class override is a real
// (mock) class because sync-account narrows the store's stamper with
// `instanceof UtilizationAwareStamper` before handing it to the coordinator.
const MockUtilizationAwareStamper = vi.hoisted(
  () => class MockUtilizationAwareStamper {},
)
vi.mock("../utils/batch-utilization", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/batch-utilization")>()),
  updateAfterWrite: vi.fn().mockResolvedValue({}),
  calculateUtilization: vi.fn().mockReturnValue(0.01),
  UtilizationAwareStamper: MockUtilizationAwareStamper,
}))

vi.mock("./published-counter", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./published-counter")>()),
  readPublishedCounter: vi.fn().mockResolvedValue(undefined),
}))

// The write path (lock + partition lease + stamp flush) is the coordinator's
// job and is unit-tested in batch-write-coordinator.test.ts. Here we mock it so
// these tests cover sync-account's *use* of it: by default `withWrite` runs the
// publish op against a stamper target; a test can override `withWrite` to reject
// `PartitionContendedError` (the genuine-contention skip path).
const coordinatorController = vi.hoisted(() => ({
  withWrite: undefined as
    | undefined
    | ((op: (target: unknown) => Promise<unknown>) => Promise<unknown>),
}))
vi.mock("./batch-write-coordinator", () => ({
  BatchWriteCoordinator: class MockBatchWriteCoordinator {
    teardown() {}
    withWrite(op: (target: unknown) => Promise<unknown>) {
      return coordinatorController.withWrite
        ? coordinatorController.withWrite(op)
        : op({ mode: "stamper" })
    }
  },
  PartitionContendedError: class PartitionContendedError extends Error {
    accountId?: string
    constructor(message?: string, accountId?: string) {
      super(message ?? "All partitions are held by other devices.")
      this.name = "PartitionContendedError"
      this.accountId = accountId
    }
  },
}))

// The append-only roster does its own Swarm I/O (sequential feed + makeSOCReader)
// that the bee mock here doesn't cover; mock it so these tests focus on the
// device-state write. Roster behaviour is exercised by the integration test.
vi.mock("./device-roster", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./device-roster")>()),
  ensureInRoster: vi.fn(async () => true),
  readRoster: vi.fn(async () => []),
}))

// device-id uses localStorage which isn't available in this test environment;
// stub it out with a fixed value.
vi.mock("../utils/device-id", () => ({
  getOrCreateDeviceId: vi.fn(() => "test-device-self"),
  mergeDevices: vi.fn((existing: unknown[]) => existing),
  detectDeviceName: vi.fn(() => "Test Device"),
}))

// ============================================================================
// Tests
// ============================================================================

describe("createSyncAccount", () => {
  beforeEach(() => {
    capturedUploads = []
    capturedUploadData = undefined
    capturedEncryptionKey = undefined
    capturedEpochReference = undefined
    uploadCallCount = 0
    epochUpdateCallCount = 0

    coordinatorController.withWrite = undefined

    mockFindAt.mockReset()
    mockFindAt.mockResolvedValue(undefined)
    mockDownloadData.mockReset()
    mockDownloadData.mockResolvedValue(new Uint8Array())

    mockUpdate.mockReset()
    mockUpdate.mockImplementation(
      async (_timestamp: bigint, reference: Uint8Array) => {
        capturedEpochReference = reference
        epochUpdateCallCount++
        return {
          socAddress: FAKE_SOC_ADDRESS,
          epoch: { start: 0n, level: 0 },
          timestamp: BigInt(Math.floor(Date.now() / 1000)),
        }
      },
    )
  })

  // An app's iframe in a partitioned browser saves its counters where this
  // page cannot read them (#1215).
  describe("the drive's used share", () => {
    const LOCAL = 0.01
    const PUBLISHED = 0.4
    /** A lane's published counter; `calculateUtilization` is mocked to tell
     *  it from the local one by its first bucket. */
    const published = (first: number) => ({
      dataCounters: new Uint32Array(NUM_BUCKETS).fill(first, 0, 1),
      pointer: undefined,
    })
    const used = (stores: ReturnType<typeof createMockStores>) =>
      vi
        .mocked(stores.postageStampsStore.updateStampUtilization)
        .mock.calls.at(-1)?.[1]

    beforeEach(() => {
      vi.mocked(readPublishedCounter).mockReset()
      vi.mocked(calculateUtilization).mockImplementation((state) =>
        state.dataCounters?.[0] ? PUBLISHED : LOCAL,
      )
    })

    it("comes from this browser's own counters alone where apps share its storage", async () => {
      const stores = createMockStores()
      await createSyncAccount({
        bee: createMockBee(),
        ...stores,
        utilizationStore: {} as UtilizationStoreDB,
      })(TEST_ETH_ADDRESS_HEX)

      expect(used(stores)).toBe(LOCAL)
      expect(readPublishedCounter).not.toHaveBeenCalled()
    })

    it("counts what every lane published where apps have storage of their own", async () => {
      vi.mocked(readPublishedCounter).mockImplementation(
        async ({ partition }) => published(partition),
      )
      const stores = createMockStores()
      await createSyncAccount({
        bee: createMockBee(),
        ...stores,
        utilizationStore: {} as UtilizationStoreDB,
        appsHaveOwnStorage: () => true,
      })(TEST_ETH_ADDRESS_HEX)

      await vi.waitFor(() => expect(used(stores)).toBe(PUBLISHED))
      expect(
        vi.mocked(readPublishedCounter).mock.calls.map(([o]) => o.partition),
      ).toEqual([0, 1])
    })

    // The read takes seconds, and fails at times.
    it("goes on showing what the lanes published last while it reads them again", async () => {
      vi.mocked(readPublishedCounter).mockImplementation(
        async ({ partition }) => published(partition),
      )
      const stores = createMockStores()
      const syncAccount = createSyncAccount({
        bee: createMockBee(),
        ...stores,
        utilizationStore: {} as UtilizationStoreDB,
        appsHaveOwnStorage: () => true,
      })
      await syncAccount(TEST_ETH_ADDRESS_HEX)
      await vi.waitFor(() => expect(used(stores)).toBe(PUBLISHED))
      const reads = vi.mocked(readPublishedCounter)
      reads.mockClear()
      reads.mockRejectedValue(new Error("offline"))
      const shown = vi.mocked(stores.postageStampsStore.updateStampUtilization)
      shown.mockClear()

      await syncAccount(TEST_ETH_ADDRESS_HEX)

      await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2))
      expect(shown.mock.calls.map(([, share]) => share)).toEqual([PUBLISHED])
      expect(reads.mock.calls.map(([, known]) => known)).toEqual([
        published(0),
        published(1),
      ])
    })

    // A node reports an entry absent at times, and the lane then reads as
    // one nothing was published on. Published counters only grow.
    it("keeps a lane's counter over a read that fails or finds an older entry", async () => {
      const at = (partition: number, seq: number) => ({
        ...published(partition),
        pointer: { seq, referenceHex: "ab".repeat(32) },
      })
      const reads = vi.mocked(readPublishedCounter)
      reads.mockImplementation(async ({ partition }) => at(partition, 3))
      const stores = createMockStores()
      const syncAccount = createSyncAccount({
        bee: createMockBee(),
        ...stores,
        utilizationStore: {} as UtilizationStoreDB,
        appsHaveOwnStorage: () => true,
      })
      await syncAccount(TEST_ETH_ADDRESS_HEX)
      await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2))

      reads.mockImplementation(async ({ partition }) =>
        partition === 0 ? undefined : published(0),
      )
      await syncAccount(TEST_ETH_ADDRESS_HEX)
      await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(4))
      reads.mockClear()
      await syncAccount(TEST_ETH_ADDRESS_HEX)
      await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2))

      expect(reads.mock.calls.map(([, known]) => known)).toEqual([
        at(0, 3),
        at(1, 3),
      ])
    })

    it("keeps its own count when the published counters cannot be read", async () => {
      vi.mocked(readPublishedCounter).mockRejectedValue(new Error("offline"))
      const stores = createMockStores()
      const result = await createSyncAccount({
        bee: createMockBee(),
        ...stores,
        utilizationStore: {} as UtilizationStoreDB,
        appsHaveOwnStorage: () => true,
      })(TEST_ETH_ADDRESS_HEX)

      await vi.waitFor(() => expect(readPublishedCounter).toHaveBeenCalled())
      expect(result?.status).toBe("success")
      expect(used(stores)).toBe(LOCAL)
    })
  })

  it("should upload encrypted data and update epoch feed", async () => {
    const stores = createMockStores()

    const syncAccount = createSyncAccount({
      bee: createMockBee(),
      ...stores,
      utilizationStore: {} as UtilizationStoreDB,
    })

    const result = await syncAccount(TEST_ETH_ADDRESS_HEX)

    // Narrow instead of asserting with `!`: the later reads of `result` are
    // outside the `expect`, so only a real narrowing carries to them.
    if (!result) throw new Error("expected syncAccount to return a result")
    expect(result.status).toBe("success")
    if (result.status !== "success") return

    // Phase 3a writes the device-state feed (the roster append is mocked here).
    expect(uploadCallCount).toBe(1)
    expect(capturedUploadData).toBeDefined()
    expect(capturedEncryptionKey).toBeDefined()
    expect(epochUpdateCallCount).toBe(1)
    expect(capturedEpochReference).toBeDefined()

    // Verify result contains reference and chunk addresses (data chunk + SOC).
    expect(result.reference).toBe(FAKE_UPLOAD_REFERENCE)
    expect(result.chunkAddresses.length).toBeGreaterThanOrEqual(2)
  })

  // The counters travel as the lane's published state. Rows written beside
  // it would be stamped by a stamper bound to no lane, into another lane's
  // reserved slot.
  it("writes no utilisation rows to Swarm after its upload", async () => {
    const stores = createMockStores()

    const syncAccount = createSyncAccount({
      bee: createMockBee(),
      ...stores,
      utilizationStore: {} as UtilizationStoreDB,
    })
    const result = await syncAccount(TEST_ETH_ADDRESS_HEX)

    expect(result?.status).toBe("success")
    expect(updateAfterWrite).toHaveBeenCalled()
    // Once, for the write path itself.
    expect(stores.postageStampsStore.getStamper).toHaveBeenCalledTimes(1)
  })

  it("writes this device's view to its own device-state feed", async () => {
    const stores = createMockStores()

    const syncAccount = createSyncAccount({
      bee: createMockBee(),
      ...stores,
      utilizationStore: {} as UtilizationStoreDB,
    })

    await syncAccount(TEST_ETH_ADDRESS_HEX)

    // First upload is the device-state blob (the second is the registry).
    const view = deserializeDeviceState(capturedUploads[0])
    expect(view.version).toBe(1)
    expect(view.accountId).toBe(TEST_ETH_ADDRESS_HEX)
    expect(view.accountName.value).toBe("Test Account")
    expect(view.defaultPostageStampBatchID.value).toBe(TEST_BATCH_ID_HEX)
    expect(view.connectedApps).toHaveLength(1)
    expect(view.connectedApps[0].appName).toBe("Test App")
    expect(view.postageStamps).toHaveLength(1)
    expect(view.postageStamps[0].depth).toBe(20)
  })

  it("keeps an unedited scalar's clock at createdAt, not lastModified", async () => {
    // The account was created long ago and NEVER renamed (accountNameAt unset),
    // but a later edit to a different field bumped lastModified. The published
    // view's scalar clocks must stay at the stable createdAt — restamping them
    // with a fresh lastModified would let this device clobber a peer's genuine
    // concurrent rename / default-stamp / settings change under per-field LWW
    // (docs/Account-State.md "Convergence rules" — the hazard
    // accountStateToDeviceView's createdAt fallback guards).
    const CREATED_AT = 1_000
    const LAST_MODIFIED = 5_000
    const stores = createMockStores({
      createdAt: CREATED_AT,
      lastModified: LAST_MODIFIED,
      // accountNameAt / defaultStampAt / settingsAt intentionally unset.
    })

    const syncAccount = createSyncAccount({
      bee: createMockBee(),
      ...stores,
      utilizationStore: {} as UtilizationStoreDB,
    })

    await syncAccount(TEST_ETH_ADDRESS_HEX)

    const view = deserializeDeviceState(capturedUploads[0])
    expect(view.accountName.at).toBe(CREATED_AT)
    expect(view.defaultPostageStampBatchID.at).toBe(CREATED_AT)
    expect(view.settings.at).toBe(CREATED_AT)
  })

  it("should return undefined when account not found", async () => {
    const stores = createMockStores()
    ;(
      stores.accountsStore.getAccount as ReturnType<typeof vi.fn>
    ).mockReturnValue(undefined)

    const syncAccount = createSyncAccount({
      bee: createMockBee(),
      ...stores,
      utilizationStore: {} as UtilizationStoreDB,
    })

    const result = await syncAccount(TEST_ETH_ADDRESS_HEX)
    expect(result).toBeUndefined()
    expect(uploadCallCount).toBe(0)
  })

  it("should return undefined when no default stamp available", async () => {
    const stores = createMockStores()
    const account = createAccount({
      defaultPostageStampBatchID: new BatchId(TEST_BATCH_ID_HEX),
    })
    ;(
      stores.accountsStore.getAccount as ReturnType<typeof vi.fn>
    ).mockReturnValue({
      ...account,
      defaultPostageStampBatchID: undefined,
    })

    const syncAccount = createSyncAccount({
      bee: createMockBee(),
      ...stores,
      utilizationStore: {} as UtilizationStoreDB,
    })

    const result = await syncAccount(TEST_ETH_ADDRESS_HEX)
    expect(result).toBeUndefined()
    expect(uploadCallCount).toBe(0)
  })

  it("announces the publishing device in the roster", async () => {
    const stores = createMockStores()

    const syncAccount = createSyncAccount({
      bee: createMockBee(),
      ...stores,
      utilizationStore: {} as UtilizationStoreDB,
    })

    await syncAccount(TEST_ETH_ADDRESS_HEX)

    expect(ensureInRoster).toHaveBeenCalledWith(
      expect.objectContaining({
        device: expect.objectContaining({ deviceId: "test-device-self" }),
      }),
    )
  })

  it("reports a partial publish when the roster append was skipped, and retries it (#920)", async () => {
    // The gateway 500s during the cold roster scan → ensureInRoster cannot
    // confirm membership and skips the append. The publish must say so, and a
    // retry must run on its own: nothing else re-runs the append until the user
    // edits the account, so the second device stays signed out.
    vi.useFakeTimers()
    try {
      const stores = createMockStores()
      const syncAccount = createSyncAccount({
        bee: createMockBee(),
        ...stores,
        utilizationStore: {} as UtilizationStoreDB,
      })
      vi.mocked(ensureInRoster).mockClear().mockResolvedValueOnce(false)

      const result = await syncAccount(TEST_ETH_ADDRESS_HEX)
      expect(result?.status).toBe("partial")
      expect(ensureInRoster).toHaveBeenCalledTimes(1)

      // The scan is clean on the retry: it confirms the roster and stops. The
      // retried sync awaits real WebCrypto work, so wait for it after the timer.
      await vi.advanceTimersByTimeAsync(rosterRetryDelayMs(0))
      await vi.waitFor(() => expect(ensureInRoster).toHaveBeenCalledTimes(2))
      await vi.advanceTimersByTimeAsync(rosterRetryDelayMs(1))
      expect(ensureInRoster).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("should include SOC address in returned chunk addresses", async () => {
    const stores = createMockStores()

    const syncAccount = createSyncAccount({
      bee: createMockBee(),
      ...stores,
      utilizationStore: {} as UtilizationStoreDB,
    })

    const result = await syncAccount(TEST_ETH_ADDRESS_HEX)
    // Narrow instead of asserting with `!`: the later reads of `result` are
    // outside the `expect`, so only a real narrowing carries to them.
    if (!result) throw new Error("expected syncAccount to return a result")
    expect(result.status).toBe("success")
    if (result.status !== "success") return

    // Last address should be the SOC address from epoch feed update
    const lastAddress = result.chunkAddresses[result.chunkAddresses.length - 1]
    expect(lastAddress).toEqual(FAKE_SOC_ADDRESS)
  })

  it("publishes for a multi-device account when the coordinator holds a partition", async () => {
    const stores = createMockStores()
    const baseAccount = stores.accountsStore.getAccount(
      new EthAddress(TEST_ETH_ADDRESS_HEX),
    )!
    stores.accountsStore.getAccount = vi.fn((id: EthAddress) =>
      id.toHex() === TEST_ETH_ADDRESS_HEX
        ? { ...baseAccount, partitionCount: 2 }
        : undefined,
    )

    // Default coordinator mock runs the publish op (i.e. a partition was held /
    // claimed). The claim/skip decision itself is covered by
    // batch-write-coordinator.test.ts.
    const syncAccount = createSyncAccount({
      bee: createMockBee(),
      ...stores,
      utilizationStore: {} as UtilizationStoreDB,
    })

    const result = await syncAccount(TEST_ETH_ADDRESS_HEX)
    expect(result).toBeDefined()
    expect(result!.status).toBe("success")
    // device-state write (roster append mocked).
    expect(uploadCallCount).toBe(1)
  })

  it("skips sync (returns undefined, no upload) when the coordinator reports contention", async () => {
    const stores = createMockStores()
    const baseAccount = stores.accountsStore.getAccount(
      new EthAddress(TEST_ETH_ADDRESS_HEX),
    )!
    stores.accountsStore.getAccount = vi.fn((id: EthAddress) =>
      id.toHex() === TEST_ETH_ADDRESS_HEX
        ? { ...baseAccount, partitionCount: 2 }
        : undefined,
    )

    // Every partition held by a live foreign device → withWrite throws
    // PartitionContendedError → sync-account skips quietly.
    coordinatorController.withWrite = () =>
      Promise.reject(
        new PartitionContendedError(undefined, TEST_ETH_ADDRESS_HEX),
      )

    const syncAccount = createSyncAccount({
      bee: createMockBee(),
      ...stores,
      utilizationStore: {} as UtilizationStoreDB,
    })

    const result = await syncAccount(TEST_ETH_ADDRESS_HEX)
    expect(result).toBeUndefined()
    expect(uploadCallCount).toBe(0)
    expect(epochUpdateCallCount).toBe(0)
  })

  it("returns a status:error result when the coordinator write fails operationally", async () => {
    const stores = createMockStores()

    // A non-contention failure (e.g. a stamp/SOC error) must surface as an
    // error result, NOT be swallowed as contention.
    coordinatorController.withWrite = () =>
      Promise.reject(new Error("SOC upload failed: 400 invalid batch id"))

    const syncAccount = createSyncAccount({
      bee: createMockBee(),
      ...stores,
      utilizationStore: {} as UtilizationStoreDB,
    })

    const result = await syncAccount(TEST_ETH_ADDRESS_HEX)
    expect(result).toBeDefined()
    expect(result!.status).toBe("error")
    expect(uploadCallCount).toBe(0)
  })

  // Two publishes of one account contend for the same partition lease, and the
  // loser fails (`PartitionLeaseLostError`) — the debounced sync hook firing
  // while an account deletion awaits its own publish did exactly that.
  it("runs one sync of an account at a time, the later after the earlier", async () => {
    const stores = createMockStores()
    let active = 0
    let maxActive = 0
    const releases: (() => void)[] = []
    coordinatorController.withWrite = async (op) => {
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise<void>((resolve) => releases.push(resolve))
      try {
        return await op({ mode: "stamper" })
      } finally {
        active--
      }
    }
    const syncAccount = createSyncAccount({
      bee: createMockBee(),
      ...stores,
      utilizationStore: {} as UtilizationStoreDB,
    })

    const first = syncAccount(TEST_ETH_ADDRESS_HEX)
    const second = syncAccount(TEST_ETH_ADDRESS_HEX)
    await vi.waitFor(() => expect(releases).toHaveLength(1))
    releases[0]()
    await vi.waitFor(() => expect(releases).toHaveLength(2))
    releases[1]()

    expect((await first)?.status).toBe("success")
    expect((await second)?.status).toBe("success")
    expect(maxActive).toBe(1)
  })

  // Every call made while one runs would publish the same account as it is
  // once that one ends, so they share one publish instead of queueing several.
  it("merges the calls made while one runs into a single later sync", async () => {
    const stores = createMockStores()
    let calls = 0
    let release: (() => void) | undefined
    coordinatorController.withWrite = async (op) => {
      calls++
      if (calls === 1) await new Promise<void>((resolve) => (release = resolve))
      return op({ mode: "stamper" })
    }
    const syncAccount = createSyncAccount({
      bee: createMockBee(),
      ...stores,
      utilizationStore: {} as UtilizationStoreDB,
    })

    const first = syncAccount(TEST_ETH_ADDRESS_HEX)
    const second = syncAccount(TEST_ETH_ADDRESS_HEX)
    const third = syncAccount(TEST_ETH_ADDRESS_HEX)
    await vi.waitFor(() => expect(release).toBeDefined())
    release?.()

    await Promise.all([first, second, third])
    expect(calls).toBe(2)
    expect(third).toBe(second)
  })

  it("still runs a later sync when the earlier one failed", async () => {
    const stores = createMockStores()
    let calls = 0
    coordinatorController.withWrite = (op) => {
      calls++
      return calls === 1
        ? Promise.reject(new Error("SOC upload failed"))
        : op({ mode: "stamper" })
    }
    const syncAccount = createSyncAccount({
      bee: createMockBee(),
      ...stores,
      utilizationStore: {} as UtilizationStoreDB,
    })

    const first = syncAccount(TEST_ETH_ADDRESS_HEX)
    const second = syncAccount(TEST_ETH_ADDRESS_HEX)

    expect((await first)?.status).toBe("error")
    expect((await second)?.status).toBe("success")
  })

  // (Removed: the shared-feed verifyWon re-merge/republish + success-unverified
  // tests — Phase 3a writes each device's own feed, so there is no shared-feed
  // collision to verify against. Per-device convergence is covered by
  // device-state.test.ts (differential fold) and the integration test.)
})
