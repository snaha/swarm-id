// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { SwarmIdError, abortedError } from "./errors"
import { toWireError } from "./proxy/errors"
import type {
  ParentToIframeMessage,
  ParentIdentifyMessage,
  RequestOptions,
  IframeToParentMessage,
  ButtonConfig,
  UploadDataMessage,
  DownloadDataMessage,
  DownloadDataStreamMessage,
  PulledSource,
  DeriveAppSecretMessage,
  UploadFileMessage,
  DownloadFileMessage,
  DownloadFileStreamMessage,
  UploadFilesMessage,
  ListFilesMessage,
  UploadChunkMessage,
  DownloadChunkMessage,
  IsConnectedMessage,
  GetNodeInfoMessage,
  GsocMineMessage,
  GsocSendMessage,
  SocUploadMessage,
  SocRawUploadMessage,
  SocDownloadMessage,
  SocRawDownloadMessage,
  SocGetOwnerMessage,
  EpochFeedDownloadReferenceMessage,
  EpochFeedUploadReferenceMessage,
  FeedGetOwnerMessage,
  SequentialFeedGetOwnerMessage,
  SequentialFeedDownloadPayloadMessage,
  SequentialFeedDownloadRawPayloadMessage,
  SequentialFeedDownloadReferenceMessage,
  SequentialFeedUploadPayloadMessage,
  SequentialFeedUploadRawPayloadMessage,
  SequentialFeedUploadReferenceMessage,
  ActUploadDataMessage,
  ActDownloadDataMessage,
  ActDownloadDataStreamMessage,
  ActAddGranteesMessage,
  ActRevokeGranteesMessage,
  ActGetGranteesMessage,
  GetPostageBatchMessage,
  GetDrivesMessage,
  GetPermissionsMessage,
  FitProbabilityMessage,
  GetDriveCapacityMessage,
  PermissionName,
  RequestPermissionsMessage,
  Drive,
  DriveCapacity,
  Permissions,
  CreateFeedManifestMessage,
  AppMetadata,
  PostageStamp,
  PostageBatch,
  ConnectedApp,
  ConnectionInfo,
  UploadUnavailableReason,
  AuthData,
  PartitionSession,
} from "./types"
import {
  type BatchTTLSource,
  ParentToIframeMessageSchema,
  ParentIdentifyMessageSchema,
  PopupToIframeMessageSchema,
  STORAGE_CHALLENGE_KEY,
  STORAGE_KEY_NETWORK_SETTINGS,
  partitionSessionStorageKey,
  PartitionSessionSchemaV1,
  leaseCacheStorageKey,
} from "./types"
import type { PopupToIframeMessage } from "./types"
import {
  Bee,
  BatchId,
  EthAddress,
  PrivateKey,
  Identifier,
  Topic,
  NULL_ADDRESS,
  MantarayNode as BeeMantarayNode,
} from "@ethersphere/bee-js"
import { MantarayNode, Bytes } from "@ethersphere/core-sdk"
import { makeContentAddressedChunk } from "./chunk"
import { AccountBus, BroadcastChannelTransport } from "./bus/account-bus"
import { SignalingTransport } from "./bus/signaling-transport"
import { deriveBusContext } from "./bus/bus-context"
import type { BusContext } from "./bus/bus-context"
import { PresenceTracker, PRESENCE_INTERVAL_MS } from "./bus/presence"
import type { BeeRequestOptions } from "@ethersphere/bee-js"
import {
  uploadData,
  uploadDataStream,
  type UploadDataResult,
  type UploadDataStreamOptions,
  uploadSOC,
  uploadChunk,
  uploadReplicas,
  refuseChunkStreamConflicts,
  stamperUploadTag,
  type ChunkCounter,
  type UploadTarget,
} from "./proxy/upload"
import {
  downloadDataWithChunkAPI,
  openDataStream,
  downloadSOC,
  downloadEncryptedSOC,
} from "./proxy/download-data"
import type { UploadProgress } from "./proxy/types"
import { DriveWritePath } from "./proxy/drive-write-path"
import {
  loadMantarayTreeWithChunkAPI,
  saveMantarayTree,
} from "./proxy/mantaray"
import {
  uploadCollection,
  listCollection,
  manifestEncryption,
  type WriteSession,
} from "./proxy/collection"
import { createFeedManifestDirect } from "./proxy/feed-manifest"
import {
  isScratchDrive,
  resolveStampForApp,
  stampsReachableByApp,
} from "./utils/postage-stamp-association"
import {
  nextRemeasureMs,
  REMEASURE_MIN_MS,
  sameStampLifetime,
  stampRefusal,
  type StampLifetimeFields,
  type StampRefusal,
} from "./utils/stamp-lifespan"
import {
  accountStateToDeviceView,
  foldAccount,
  foldedToSyncedAccount,
  publishDeviceState,
  readRoster,
} from "./sync"
import type { DeviceStateSnapshot } from "./sync"
import { RosterScanInconclusiveError } from "./sync/device-roster"
import { mergeDevicesList } from "./sync/merge-snapshot"
import { rosterRetryDelayMs } from "./sync/device-roster"
import { foldAccountFromSwarm } from "./sync/fold-account-from-swarm"
import {
  accountDeltaFromSnapshot,
  restoreLocalSessionFields,
} from "./bus/account-delta"
import {
  UtilizationAwareStamper,
  loadUtilizationState,
} from "./utils/batch-utilization"
import {
  chunksForBytes,
  estimateDriveCapacity,
  fitProbability,
  headroomHistogram,
} from "./utils/drive-capacity"
import {
  PUBLISHED_COUNTER_READ_TIMEOUT_MS,
  readPublishedCounter,
  type PublishedCounter,
} from "./sync/published-counter"
import { deviceHomePartition } from "./sync/partition-lock"
import { TimeoutError, withTimeout } from "./utils/promise"
import {
  downloadReaderIdleTimeout,
  uploadSourceIdleTimeout,
} from "./utils/stream-deadline"
import { Inbox } from "./utils/inbox"
import { STREAM_PIECE_SIZE, rechunk } from "./proxy/chunking"
import { UtilizationStoreDB } from "./storage/utilization-store"
import type { PartitionLeaseStateSnapshot } from "./sync/partition-lease"
import { BatchWriteCoordinator } from "./sync/batch-write-coordinator"
import {
  getOrCreateDeviceId,
  deviceRegistryChanged,
  mergeDevices,
  detectDeviceName,
  partitionDeviceName,
} from "./utils/device-id"
import {
  createNetworkSettingsStorageManager,
  createAccountsStorageManager,
  serializeSyncedAccount,
} from "./utils/storage-managers"
import { isStorageShared } from "./utils/storage-probe"
import {
  deriveSecret,
  deriveSecretSync,
  deriveSharingKey,
  derivePostageSignerKeySync,
  deriveSwarmEncryptionKey,
  BACKUP_KEY_LABEL,
} from "./utils/key-derivation"
import { hexToUint8Array, uint8ArrayToHex, webBytes } from "./utils/hex"
import { generatedAvatar } from "./utils/avatar"
import { connectionInfoEqual } from "./utils/connection-info"
import {
  activeDeviceIds,
  KNOWN_DEVICE_MAX_AGE_MS,
} from "./utils/active-devices"
import {
  createAsyncEpochFinder,
  createEpochUpdater,
} from "./proxy/feeds/epochs"
import {
  createAsyncSequentialFinder,
  sequentialFeedIdentifier,
} from "./proxy/feeds/sequence"
import {
  GNOSIS_BLOCK_TIME,
  calculateTTLSeconds,
  fetchBatchDetails,
  fetchSwarmPrice,
} from "./utils/ttl"
import {
  BATCH_USABLE_BLOCKS,
  type BatchTTLReading,
  blocksUntilUsable,
  fetchAuthoritativeBatchTTL,
  fetchBlockNumber,
  POSTAGE_STAMP_CONTRACT_ADDRESS,
} from "./utils/postage-contract"
import { tryCreateTag } from "./utils/tag"
import { accountToStateSnapshot } from "./utils/account-state-snapshot"
import {
  DEFAULT_BEE_NODE_URL,
  DEFAULT_GNOSIS_RPC_URL,
  isSignedOutAccount,
  type AccountStateSnapshot,
  type SignedInAccount,
  type SyncedAccount,
  type NetworkSettings,
} from "./schemas"
import {
  PROGRESS_INTERVAL_MS,
  REQUEST_QUEUED_ANNOUNCE_DELAY_MS,
  REQUEST_QUEUED_INTERVAL_MS,
  appSessionDuration,
} from "./utils/constants"
import { PERMISSIONS_POPUP_MAX_MS, untilPopupClosed } from "./utils/popup"
import { effectivePermissions } from "./permissions"
import type { ActKeyCandidate } from "./proxy/act"
import { buildAuthUrl } from "./utils/url"
import {
  createActForContent,
  decryptActReference,
  addGranteesToAct,
  revokeGranteesFromAct,
  getGranteesFromAct,
  parseCompressedPublicKey,
  publicKeyFromPrivate,
  compressPublicKey,
} from "./proxy/act"

/**
 * Debounce window for proxy-side account-state publishing. Coalesces a burst of
 * triggers (lease acquisition + storage changes) into a single feed write.
 */
export const PUBLISH_DEBOUNCE_MS = 1500

/** Min interval between pre-acquire device-registry pulls (throttles the
 *  slot-wait loop's repeated acquires from hammering the feed). */
const DEVICE_REGISTRY_REFRESH_THROTTLE_MS = 8_000

/**
 * Gap between consecutive ranks when holders take turns answering a peer's
 * `lease-request` (`yieldRankDelayMs`). It budgets ONE bus hop — the winner's
 * `lease-claim`, which it publishes before it starts releasing (instant over
 * BroadcastChannel, a server round trip over signaling) — and nothing else.
 * Sizing it against the release itself would be hopeless: that is two stamped
 * Swarm writes, so no step short enough to keep the fallthrough useful could
 * ever gate it.
 */
const PEER_YIELD_RANK_STEP_MS = 250

/** Hex chars of request id — parsed straight into the rank seed. */
const LEASE_REQUEST_ID_LENGTH = 8

/** Request ids remembered as already answered, so a `lease-claim` can still
 *  call off a yield whose rank timer has fired. Small: a round's id is spent
 *  the moment a holder claims it, and stale entries only cost a `Set` slot. */
const ANSWERED_REQUEST_MEMORY = 32

/** Identifies one slot-wait round, so every holder ranks itself the same way.
 *  A UUID's first block is hex, so this is hex without any rewriting. */
function newLeaseRequestId(): string {
  return crypto.randomUUID().slice(0, LEASE_REQUEST_ID_LENGTH)
}

const DEFAULT_ACT_FILENAME = "index.bin"
const DEFAULT_ACT_CONTENT_TYPE = "application/octet-stream"
const SEQUENTIAL_INDEX_LOOKUP_TIMEOUT_MS = 2000
const MS_PER_SECOND = 1000
/**
 * A drive whose record is younger than this may still be warming up (#924):
 * Bee stamps with a batch ten blocks after it was minted, under a minute on
 * Gnosis, so the chain head is read only for records this fresh. Older ones
 * are past the threshold whatever the head says.
 */
const WARM_UP_WINDOW_MS = 10 * 60 * MS_PER_SECOND
const BLOCK_MS = GNOSIS_BLOCK_TIME * MS_PER_SECOND

/**
 * localStorage key holding optional partition-coordination timing overrides
 * (`{ guardWindowMs?, guardPollMs?, readTimeoutMs? }`). Lets the gateway's
 * propagation tuning be adjusted at runtime (set by the /dev "Partition tuning"
 * panel) and picked up on the next connect — no rebuild. Absent → code defaults.
 */
const PARTITION_TUNING_KEY = "swarm-id-partition-tuning"

function readPartitionTuningOverride():
  | { guardWindowMs?: number; guardPollMs?: number; readTimeoutMs?: number }
  | undefined {
  try {
    if (typeof localStorage === "undefined") return undefined
    const raw = localStorage.getItem(PARTITION_TUNING_KEY)
    if (!raw) return undefined
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== "object" || parsed === null) return undefined
    const pick = (v: unknown): number | undefined =>
      typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined
    const o = parsed as Record<string, unknown>
    return {
      guardWindowMs: pick(o.guardWindowMs),
      guardPollMs: pick(o.guardPollMs),
      readTimeoutMs: pick(o.readTimeoutMs),
    }
  } catch {
    return undefined
  }
}

/**
 * A hydrated account as the account-state snapshot the fold consumes.
 *
 * The record's OWN `lastModified` is the snapshot clock, never `Date.now()`:
 * this side of the fold is a record being re-read, not a change being made, and
 * a fresh clock on it would let this session outrank the peer's genuine edit.
 * (`accountToStateSnapshot` keeps the same rule per scalar field.)
 */
function accountAsStateSnapshot(
  account: SignedInAccount,
): AccountStateSnapshot {
  return accountToStateSnapshot(
    account,
    account.id.toHex(),
    account.lastModified ?? account.createdAt,
  )
}

/**
 * One side of an `account-delta` fold, in the shape `foldAccount` merges.
 *
 * Both sides go through it so the bus fold IS the Swarm fold — same collection
 * tombstone clocks, same per-field scalar clocks, same `BatchId` revival — with
 * no rule stated twice. `deviceId` and `timestamp` are inert here: `foldAccount`
 * keys collections by their own natural keys, takes the device list from its
 * second argument, and reads neither field — `deltaFoldView` pins that in a
 * test, since it is an assumption about another module's internals.
 */
function deltaFoldView(snapshot: AccountStateSnapshot): DeviceStateSnapshot {
  return {
    version: 1,
    accountId: snapshot.accountId,
    deviceId: "",
    timestamp: snapshot.timestamp,
    ...accountStateToDeviceView(snapshot),
  }
}

/** A parent message as its handler gets it, the request's abort signal on it. */
type Abortable<M> = M & {
  requestOptions: NonNullable<RequestOptions> & { signal: AbortSignal }
}

/** An upload's progress on its way to the parent, throttled. */
interface ProgressReporter {
  report: (progress: UploadProgress) => void
  /**
   * Post the latest report held back, before the upload's answer or its
   * error. Not every
   * last report says `processed >= total`: a stream of unknown length counts
   * what it has seen, so its total keeps pace with what has landed.
   */
  flush: () => void
}

/** The parent's request a write answers: where `requestQueued` goes. */
interface WriteRequest {
  event: MessageEvent
  message: Abortable<{ requestId: string }>
}

/**
 * The next value the dApp hands `inbox`, within `deadline` ms: a streaming
 * transfer it leaves silent for longer ends with `timeout`, rather than
 * holding the request, and the drive's write lock for an upload, for good.
 */
function nextWithin<T>(
  inbox: Inbox<T>,
  deadline: number,
  message: string,
): Promise<T> {
  return withTimeout(inbox.next(), deadline, message).catch(
    (error: unknown) => {
      if (!(error instanceof TimeoutError)) throw error
      throw new SwarmIdError("timeout", error.message, { cause: error })
    },
  )
}

/**
 * Swarm ID Proxy - Runs inside the iframe
 *
 * Responsibilities:
 * - Receive app-specific secrets from auth popup
 * - Keep a partitioned session in this partition's own localStorage (#635)
 * - Proxy Bee API calls from parent dApp
 * - Augment requests with authentication
 * - Return responses to parent dApp
 */
export class SwarmIdProxy {
  private parentOrigin: string | undefined
  private parentIdentified: boolean = false
  private authenticated: boolean = false
  private authLoading: boolean = true // Start in loading state
  private appSecret: string | undefined
  /**
   * The write path of each granted drive this session writes to, by batch id
   * (#862): its stamp, and the stamper and coordinator built from it. The
   * primary's is built when the session resolves it; any other's on its first
   * write (`writePathFor`), since each costs a lane. An entry goes as a unit
   * when its stamp changes or leaves the grant (`reconcileDrives`). The proxy
   * delegates all writes to these coordinators via `withModeAwareWriteLock`.
   */
  private drives = new Map<string, DriveWritePath>()
  /** The parent's requests being handled, for `abortRequest` to stop. */
  private inFlightRequests = new Map<string, AbortController>()
  /**
   * Pulled uploads waiting on their next piece, by request id: the source
   * being pulled, and which of a folder's files it is. A folder's files are
   * pulled one at a time, so one request has one source here at most.
   */
  private uploadSources = new Map<
    string,
    { index: number | undefined; inbox: Inbox<Uint8Array | undefined> }
  >()
  /** Streaming downloads waiting to be asked for their next piece. */
  private downloadPulls = new Map<string, Inbox<undefined>>()
  /**
   * The drives `connectionInfoChanged` last went out with (see `driveState`).
   * Starts unset, not empty, so the first emit carries `drivesChanged` for
   * an app with no drives too.
   */
  private lastDriveState: string | undefined
  /** Armed for the earliest expiry among the granted drives (#793), see `armExpiryTimer`. */
  private expiryTimer: ReturnType<typeof setTimeout> | undefined
  /** When the pending `expiryTimer` fires, so a re-arm keeps the earlier of two. */
  private expiryDueAt = 0
  /**
   * What the chain last said about each granted drive's lifetime (#927), by
   * batch id: a remaining-seconds reading, when it was taken, and the
   * measurement instant of the record it was taken over. Laid over the stored
   * record for as long as that record stands (`lifetimeOf`), so the refusal,
   * the expiry timer and `getDrives()` all follow one reading. Never written
   * back: the record is the identity UI's.
   */
  private liveLifetimes = new Map<
    string,
    {
      batchTTL: number
      measuredAt: number
      recordMeasuredAt: number
      /** The contract holds no such batch (#1151). */
      gone: boolean
    }
  >()
  /**
   * The chain head last read for the warm-up rule (#924), and when a read
   * was last attempted, so a failing RPC is retried at the re-measure floor
   * rather than on every reconcile.
   */
  private chainHead: number | undefined
  /** When `chainHead` was read, so it can be advanced by the time since. */
  private chainHeadReadAt = 0
  private chainHeadAttemptedAt = 0
  private chainHeadRead: Promise<void> | undefined
  /** Re-reads the head while a drive may be warming up, see `armWarmUpTimer`. */
  private warmUpTimer: ReturnType<typeof setTimeout> | undefined
  private destroyed = false
  /**
   * Other partitions' counters as last read, per batch and then per
   * `<account>:<partition>`, so a capacity read skips the download while a
   * partition is unchanged. A batch's entry goes with its write path.
   */
  private publishedCounters = new Map<string, Map<string, PublishedCounter>>()
  /** The primary drive's batch: where a write that names no drive goes. */
  private primaryBatchId: string | undefined
  /**
   * The user's say on the app's own storage (#999), off the grant like the
   * primary: `true` writes through the app's gateway even with a drive to
   * stamp with, `false` never falls back to it, absent falls back when no
   * drive is usable.
   */
  private appStorage: boolean | undefined
  private storagePartitioned: boolean = false
  private pendingChallenge: string | undefined
  /**
   * The permissions popups this session opened (#711), by challenge: only
   * their hand-off is folded, once, and only from that window. An entry
   * goes when its popup closes.
   */
  private pendingGrants = new Map<string, Window>()
  /**
   * Hydrated account view for the storage-partitioning fallback: the synced
   * projection handed over by the connect popup (`AuthData.account`), held in
   * memory only — the stored-account schema requires a vault. What survives a
   * reload is the handover itself, under its own key (#635), which this view
   * is then rebuilt from. When set, the proxy is a
   * first-class writer despite the partition (docs/Account-Bus.md, phase 3).
   */
  private partitionAccount: SignedInAccount | undefined
  /** Account-derived topic the attached bus transports share; undefined when
   *  none are attached. */
  private busTopic: string | undefined
  private removeBusLocal: (() => void) | undefined
  private removeBusSignaling: (() => void) | undefined
  /** Derivation key of a join that attached everything it wanted. Lets the
   *  synchronous `joinAccountBus` return without re-deriving, and — because it
   *  stays unset when a transport failed to attach — makes the next join a
   *  RETRY rather than a dedup'd no-op. */
  private busJoinedKey: string | undefined
  /** Bumped by every bus join and by `clearAuthData`, so a join whose key
   *  derivation is still in flight can tell it has been superseded. */
  private busJoinGeneration = 0
  /** Account whose room the attached transports currently speak into. A
   *  transport encrypts with its construction-time key, so this — not whichever
   *  connection resolves now — is who a publish actually reaches. */
  private busBoundAccountId: string | undefined
  /** Scheduled answers to peers' `lease-request`s, by request id, so a peer
   *  earlier in the rank order can call ours off (`yieldRankDelayMs`). Each
   *  names the batch it would yield, so tearing one drive down cancels only
   *  that drive's. */
  private pendingYields = new Map<
    string,
    { batchId: string; timer: ReturnType<typeof setTimeout> }
  >()
  /** Request ids somebody has claimed (us or a peer). Insertion-ordered and
   *  capped at `ANSWERED_REQUEST_MEMORY`. Separate from `pendingYields`
   *  because the cancel window has to outlive the rank timer: the timer only
   *  starts the yield, whose first Swarm write is still ahead of it. */
  private answeredRequests = new Set<string>()
  /**
   * Utilization deltas that arrived while the stamper had no lane, held until
   * a bind names one (`applyPendingLaneUpdate`). Keyed by lane so a delta for
   * a lane we do not end up binding cannot displace the one we do — the point
   * of buffering is that nothing is silently lost. Buckets merge per index
   * with `max`, matching `applyUtilizationUpdate`'s own monotonic rule.
   * Bounded by the account's partition count.
   */
  private pendingLaneUpdates = new Map<string, Map<number, number>>()
  private utilizationStore: UtilizationStoreDB | undefined
  private beeApiUrl: string
  private gnosisRpcUrl: string
  private postageStampContractAddress: string
  private signalingUrl: string | undefined
  private authButtonContainer: HTMLElement | undefined
  private buttonConfig: ButtonConfig | undefined
  private popupMode: "popup" | "window" = "window"
  private appMetadata: AppMetadata | undefined
  /** What the dApp asks for, carried to the connect popup (#862). */
  private permissionsRequest: Permissions | undefined
  /**
   * The last Bee client built, with the URL it was asked for. Keyed on that
   * input URL, not on the client's own `url`, which bee-js keeps without the
   * trailing slash.
   */
  private beeClient: { url: string; bee: Bee } | undefined
  private unsubscribeStorageListeners: Array<() => void> = []
  private storageWorkQueue: Promise<void> = Promise.resolve()
  private lastConnectionInfo: ConnectionInfo | undefined
  private isConnecting: boolean = false
  private parentWindow: WindowProxy | undefined
  private bus: AccountBus
  /** Who else is live in the account's room, from their `presence` beats. */
  private presence = new PresenceTracker()
  private presenceTimer: ReturnType<typeof setInterval> | undefined
  private subsidisedGatewayUrl: string | undefined
  /**
   * The client for the node the current mode writes to: the dApp's gateway
   * while the session is subsidised, the configured node otherwise. Reads have
   * to come from where the uploads go, or a dApp reads back a 404 for the
   * chunk it just wrote.
   *
   * Derived on every read rather than assigned, because a mode change is not
   * always an event — a drive's expiry is read off the clock — and a client
   * picked once keeps pointing wherever the session started: at the gateway
   * for a session that connected after the page loaded, or at the node for
   * one whose drive has since run out or been removed.
   */
  private get bee(): Bee {
    return this.beeClientFor(
      this.isSubsidisedModeActive()
        ? this.subsidisedGatewayUrl!
        : this.beeApiUrl,
    )
  }

  /**
   * The client for the configured node, whatever the mode. The coordinator
   * writes there, and only there: it runs in user-stamp mode alone, and a
   * refused drive (expired, unusable) keeps one while `bee` points at the
   * gateway. What it writes — the roster, this device's state — is read back
   * through this client too.
   */
  private get nodeBee(): Bee {
    return this.beeClientFor(this.beeApiUrl)
  }

  /** A client for `url`, rebuilt only when the URL differs from the last. */
  private beeClientFor(url: string): Bee {
    if (this.beeClient?.url !== url) {
      this.beeClient = { url, bee: new Bee(url) }
    }
    return this.beeClient.bee
  }

  /**
   * Debounce timer + in-flight guard for proxy-side account-state publishing.
   * The proxy publishes the account snapshot to the shared sync feed when it
   * first acquires a partition (so the device announces itself — see #336
   * motivation #4) and when account state changes while a lease is held.
   */
  private publishTimer: ReturnType<typeof setTimeout> | undefined
  // Re-arms the announce publish after a partial one (roster append skipped
  // on an inconclusive scan, #920); attempt drives the backoff.
  private rosterRetryTimer: ReturnType<typeof setTimeout> | undefined
  private rosterRetryAttempt = 0
  private publishInFlight: boolean = false
  /**
   * Why the next debounced publish was scheduled. `"acquired"` (announce on
   * lease acquisition) is gated on this device not yet being in the feed, so a
   * plain reload doesn't republish. `"change"` (account-state delta) always
   * publishes. `"change"` dominates a coalesced burst — a real delta must never
   * be skipped just because an acquisition was also pending.
   */
  private publishReason: "acquired" | "change" | undefined
  /**
   * This device's identity, captured ONCE at authentication and reused for
   * every lease operation. Never re-read from `getOrCreateDeviceId()` mid-
   * session, so acquire / refresh / validate always agree on one identity.
   */
  private deviceId: string | undefined

  constructor(config?: ProxyConfig) {
    // Load Bee API URL from network settings, falling back to default
    const networkSettings = createNetworkSettingsStorageManager().load()
    this.beeApiUrl = networkSettings?.beeNodeUrl || DEFAULT_BEE_NODE_URL
    this.gnosisRpcUrl = networkSettings?.gnosisRpcUrl || DEFAULT_GNOSIS_RPC_URL
    // PostageStamp contract address for on-chain TTL reads. The host app
    // supplies this from a build-time env so local dev can point at the
    // bee-compose anvil deployment; defaults to the Gnosis mainnet contract.
    this.postageStampContractAddress =
      config?.postageStampContractAddress || POSTAGE_STAMP_CONTRACT_ADDRESS
    this.signalingUrl = config?.signalingUrl
    if (!this.signalingUrl) {
      // Said out loud because the alternative is silence: without a URL the
      // bus never leaves this origin+partition, and a static build that lost
      // its `PUBLIC_BUS_SIGNALING_URL` looks exactly like a healthy one.
      console.info(
        "[Proxy] No account-bus signaling URL configured — cross-partition and cross-device coordination is off (docs/Account-Bus.md).",
      )
    }
    this.setupMessageListener()
    this.setupStorageListeners()

    // Multi-tab coordination rides the account bus (docs/Account-Bus.md).
    this.bus = new AccountBus([])
    this.setupBusListeners()

    // Announce readiness to parent window immediately
    // This signals that our message listener is ready to receive parentIdentify
    this.announceReady()
  }

  /**
   * Subscribe to shared localStorage changes that can affect the dApp-visible
   * ConnectionInfo (auth state, identity, postage stamps, account type).
   *
   * - `connectedApps` drives auth transitions (new connection / identity switch /
   *   disconnect) and triggers `authSuccess` / `disconnectResponse` to the parent.
   * - `identities`, `accounts`, `postageStamps` may change the derived
   *   ConnectionInfo without flipping auth state (e.g. rename, default-stamp
   *   change, local→synced migration). On change we re-derive ConnectionInfo
   *   and emit `connectionInfoChanged` if it actually differs.
   *
   * Note: We always set up these listeners, even when storage might be partitioned.
   * In some browsers/configurations (like localhost development), storage events
   * work between same-origin windows even in iframes. If storage IS partitioned,
   * the listeners simply won't fire, and we fall back to postMessage from the popup.
   */
  private setupStorageListeners(): void {
    // Avoid duplicate subscriptions
    if (this.unsubscribeStorageListeners.length > 0) {
      return
    }

    // The account is the single nested document of record (it owns its
    // connected apps and postage stamps), so one subscription covers every
    // change that can affect auth or derived ConnectionInfo.
    const accountsManager = createAccountsStorageManager()
    this.unsubscribeStorageListeners.push(
      accountsManager.subscribe((_, change) => {
        this.enqueueReconcile("handleAccountStorageChange", () =>
          this.handleAccountStorageChange(
            change?.noRepublish ? "bus" : "storage",
          ),
        )
      }),
    )

    // The user can change the Bee node URL at runtime via the trusted UI's
    // network-settings dialog. That localStorage write fires a `storage` event
    // in this same-origin dApp iframe — repoint the Bee client so the newly
    // configured node is in effect before the next write (#515). The
    // network-settings manager has no `subscribe`, so listen for the raw event.
    if (typeof window !== "undefined") {
      const onNetworkSettingsChange = (event: StorageEvent): void => {
        if (event.key !== STORAGE_KEY_NETWORK_SETTINGS) {
          return
        }
        // Never for a partitioned session: its settings came over the handover,
        // and the store this event points at is the PARTITION's, which holds
        // none. Re-reading it loads `undefined` and falls through to the public
        // gateway and the default RPC, moving a user on a local or custom Bee
        // node onto neither (#580). A settings change made in the first-party
        // tab does not reach such a session at all — it is picked up at the
        // next connect (docs/Account-Bus.md, Known gaps).
        if (this.partitionAccount) {
          return
        }
        this.applyNetworkSettings()
        // The node decides `uploadMode` and `ownBeeNode`, so the app is told.
        this.emitConnectionInfoIfChanged()
      }
      window.addEventListener("storage", onNetworkSettingsChange)
      this.unsubscribeStorageListeners.push(() =>
        window.removeEventListener("storage", onNetworkSettingsChange),
      )
    }
  }

  /**
   * Queue a reconcile behind whatever reconcile is already running.
   *
   * `refreshStampFromStorage` / `initializeStamper` mutate shared
   * `stamper` / `postageBatchId` state across awaits, so two of them in flight
   * at once emit inconsistent ConnectionInfo. ONE queue for every source: a
   * storage event and an `account-delta` fold are the same work arriving two
   * ways, and a queue each would serialize neither against the other.
   *
   * Rejections are caught and logged here — the chain must survive one failure,
   * and nothing else catches them (the bus dispatch's try/catch only covers a
   * synchronous throw).
   */
  private enqueueReconcile(where: string, work: () => Promise<void>): void {
    this.storageWorkQueue = this.storageWorkQueue.then(() =>
      work().catch((error: unknown) => {
        console.error(`[Proxy] ${where} failed:`, error)
      }),
    )
  }

  /**
   * Re-read network settings. `beeApiUrl` / `gnosisRpcUrl` are read fresh per
   * call — by the TTL/contract helpers, and by `bee`, which builds the client
   * for a changed URL on its next read — so updating them is all it takes.
   */
  private applyNetworkSettings(): void {
    this.applyNetworkSettingsValues(
      createNetworkSettingsStorageManager().load(),
    )
  }

  /**
   * The body of `applyNetworkSettings`, taking the settings as a value: a
   * partitioned session cannot read them from storage and is handed them by
   * the connect popup instead (`hydratePartitionAccount`). One implementation,
   * or the two paths drift — an RPC-only change is invisible to a `beeNodeUrl`
   * guard, and the subsidised-gateway rules below are easy to forget.
   */
  private applyNetworkSettingsValues(
    settings: NetworkSettings | undefined,
  ): void {
    this.gnosisRpcUrl = settings?.gnosisRpcUrl || DEFAULT_GNOSIS_RPC_URL

    const beeNodeUrl = settings?.beeNodeUrl || DEFAULT_BEE_NODE_URL
    if (beeNodeUrl === this.beeApiUrl) {
      return
    }
    this.beeApiUrl = beeNodeUrl

    // A custom node disables the dApp-provided subsidised gateway (mirrors the
    // parentIdentify override). ponytail: reverting to the default URL won't
    // re-enable a dropped subsidised gateway — that needs a fresh parentIdentify
    // (dApp reload); rare enough to not build for.
    if (this.beeApiUrl !== DEFAULT_BEE_NODE_URL) {
      this.subsidisedGatewayUrl = undefined
    }
  }

  /**
   * Handle changes to the nested account document. Covers auth transitions
   * (connect / secret change / disconnect) AND derived-ConnectionInfo changes
   * (default-stamp change, new stamp purchased, account rename) — all of which
   * now live in one document.
   *
   * `"storage"`: a `storage` event from another window, or a same-window write
   * the shell made on its own — this device's change, so it publishes.
   * `"bus"`: a same-window write the shell marked `noRepublish` — a peer's
   * delta it folded, a volatile field, a device-local sign-out. The shell
   * sharing this window (the identity UI runs inside the proxy iframe too)
   * makes those beside the proxy, and they reconcile the way a bus delta does,
   * without a publish: republishing a fold stamped a fresh clock on every hop
   * and kept two devices publishing at each other every few seconds (#707).
   */
  private async handleAccountStorageChange(
    source: "storage" | "bus" = "storage",
  ): Promise<void> {
    await this.reevaluateConnection(source)
  }

  /**
   * Re-resolve this origin's connection and reconcile the session with it.
   *
   * `source` is where the news came from, and only the disconnect branch cares.
   * A partitioned iframe cannot see connected apps in storage, so a storage
   * event saying "no valid connection" means nothing there — but an
   * `account-delta` from a peer is authoritative, and acting on it is the whole
   * point of that message (docs/Account-Bus.md).
   */
  private async reevaluateConnection(source: "storage" | "bus"): Promise<void> {
    if (!this.parentOrigin) {
      return
    }

    const connection = this.findConnectionForParent()

    if (connection) {
      const { app } = connection
      if (!this.authenticated || app.appSecret !== this.appSecret) {
        // New connection, or the connected account / secret changed.
        await this.authenticateFromStorage(app)
      } else {
        // Same connection — related metadata (default stamp, the app's
        // drive grant, rename) may have changed. A partitioned session skips this
        // for a storage event, whose account document it cannot read; after a
        // bus fold it must NOT skip it, because the hydrated view it just
        // folded into is exactly what the refresh reads (the same call
        // `hydratePartitionAccount` makes). Otherwise a rotated signer key or a
        // deleted stamp updates the view and leaves the live stamper stale for
        // the page's life.
        if (!this.storagePartitioned || source === "bus") {
          await this.refreshStampFromStorage()
        }
        this.emitConnectionInfoIfChanged()
      }

      // Propagate the account-state change to peers: over the bus always, and
      // to the shared feed when we hold a partition. Debounced so a burst
      // collapses into one of each. A delta we folded ourselves is not
      // re-broadcast (`source === "bus"`) — the publisher already reached
      // everyone in the room, and echoing it back is a loop.
      //
      // No coordinator gate: a session without one (a stamp-less account never
      // gets past `initializeStamper`) has nothing to write to the feed, but a
      // bus message needs no lease — and a stamp-less account still has apps to
      // revoke and partitioned sessions to tell.
      if (source === "storage") {
        this.schedulePublish("change")
      }
    } else if (
      this.authenticated &&
      (!this.storagePartitioned || source === "bus")
    ) {
      // No valid connection any more, and we're authenticated — disconnect.
      // A storage event is skipped while partitioned: the iframe can't see
      // connected apps, and auth was established via postMessage. A bus delta
      // is not — it IS the channel a revoke reaches a partitioned session by.
      // `clearAuthData` emits the ConnectionInfo update; no need to do so again.
      if (source === "storage") {
        // Relay the end of the session to peers that cannot see it. With only
        // this dApp open, this iframe is the ONLY context that reads the
        // account document, so its own partitioned sessions hear about the
        // revoke here or not at all. Storage-sourced only: a bus-sourced
        // disconnect came from a peer that already told the room, and echoing
        // it back is a loop. Ahead of `clearAuthData`, which detaches the
        // transports and rewrites the entry we are reporting.
        this.publishAccountDelta({ ofEndedConnection: true })
      }
      this.clearAuthData(false)
      this.sendToParent({
        type: "disconnectResponse",
        requestId: source === "bus" ? "account-delta" : "storage-event",
        success: true,
      })
    }
  }

  /**
   * Re-resolve the drives and account inputs for the current connection from
   * shared storage, and bring the write paths in line (`reconcileDrives`).
   */
  private async refreshStampFromStorage(): Promise<void> {
    // A rebound account is a different bus topic.
    this.joinAccountBus()
    await this.reconcileDrives()
  }

  /** The primary drive's write path, if the session has one. */
  private get drive(): DriveWritePath | undefined {
    return this.primaryBatchId === undefined
      ? undefined
      : this.drives.get(this.primaryBatchId)
  }

  /**
   * Brings the write paths in line with the grant. Each belongs to the stamp
   * it was built for, so it goes whenever that stamp leaves the grant or the fields
   * naming it change — the batch's signer key, its lifetime (a renewal keeps
   * the batch and the key), or the account inputs baked into its stamper (a
   * local account migrating to a synced one keeps the stamp) — before
   * anything is built for the next one. Otherwise a coordinator outlives its
   * stamp: after the drive is removed, or the connection moves to another
   * account, an upload still takes that coordinator's lease and spends the old
   * batch while the dApp is told there is no stamp at all. Tearing it down
   * aborts an upload in flight on it.
   *
   * Then the primary is built if it has no write path yet; any other granted
   * drive waits for its first write (`writePathFor`).
   */
  private async reconcileDrives(): Promise<void> {
    const { primary, granted, appStorage } = this.lookupDrivesForApp()
    this.appStorage = appStorage
    if (this.drives.size > 0) {
      const account =
        granted.length > 0 ? await this.lookupAccountForApp() : undefined
      const fingerprint = account
        ? `${account.owner.toHex()}-${uint8ArrayToHex(account.encryptionKey)}`
        : undefined
      for (const drive of [...this.drives.values()]) {
        const stamp = granted.find(
          (candidate) => candidate.batchID.toHex() === drive.batchId,
        )
        const unchanged =
          stamp !== undefined &&
          stamp.signerKey.toHex() === drive.signerKey &&
          fingerprint === drive.accountFingerprint &&
          sameStampLifetime(stamp, drive.lifetime)
        if (!unchanged) this.teardownDrive(drive)
      }
    }
    this.primaryBatchId = primary?.batchID.toHex()
    // The grant is what expires, so it is re-read here, not as write paths
    // come and go.
    this.armExpiryTimer()
    if (primary && !this.drives.has(primary.batchID.toHex())) {
      await this.addDrive(primary).ready
    }
  }

  /** Register a write path for `stamp` and start building it. */
  private addDrive(stamp: PostageStamp): DriveWritePath {
    const drive = new DriveWritePath(
      stamp.batchID.toHex(),
      stamp.signerKey.toHex(),
      stamp,
    )
    this.drives.set(drive.batchId, drive)
    drive.ready = this.initializeStamper(
      drive,
      stamp.depth,
      isScratchDrive(stamp),
    )
    return drive
  }

  /**
   * The write path for `batchId`, built on the first write to it (#862).
   * Refuses a drive the app was not granted.
   */
  private async writePathFor(batchId: string): Promise<DriveWritePath> {
    let drive = this.drives.get(batchId)
    if (!drive) {
      const stamp = this.lookupDrivesForApp().granted.find(
        (candidate) => candidate.batchID.toHex() === batchId,
      )
      if (!stamp) {
        throw new SwarmIdError(
          "drive-not-granted",
          "This app has not been granted that drive in Swarm ID.",
        )
      }
      drive = this.addDrive(stamp)
    }
    await drive.ready
    // A reconcile may have replaced or dropped the entry while it built; ask
    // again, which waits for its replacement or refuses a drive now gone.
    // ponytail: unbounded only if every build is superseded by the next.
    if (this.drives.get(batchId) !== drive) return this.writePathFor(batchId)
    return drive
  }

  /** Tear one drive's write path down and forget it. */
  private teardownDrive(drive: DriveWritePath): void {
    // Scheduled answers describe a lease we are about to drop anyway, and
    // buffered lane deltas a lane we will not bind.
    this.cancelPendingYields(drive.batchId)
    this.dropBufferedLanes(drive.batchId)
    drive.teardown()
    this.drives.delete(drive.batchId)
    this.publishedCounters.delete(drive.batchId)
  }

  /**
   * One timer for the earliest expiry among the granted drives, built or not,
   * so the flip to `stamp-expired` reaches the dApp at the stored expiry
   * rather than on the next unrelated event (#793, #933). Re-armed as drives
   * come and go (`reconcileDrives`), cleared with them (`teardownDrives`), and
   * re-armed from its own tick.
   *
   * A stored expiry is exact only until the chain's price moves, so the tick
   * comes earlier than the expiry — halfway there, within
   * `REMEASURE_MIN_MS`..`REMEASURE_MAX_MS`, or at the expiry itself when that
   * is sooner — and every tick re-reads the chain
   * before it trusts the record (#927): a price rise is caught early, and a
   * price fall or a top-up made elsewhere does not refuse a drive the chain
   * still funds. A hidden tab's timers are throttled, so "at" means within
   * about a minute.
   */
  private armExpiryTimer(): void {
    const now = Date.now()
    const { granted } = this.lookupDrivesForApp()
    if (granted.length === 0) {
      clearTimeout(this.expiryTimer)
      this.expiryTimer = undefined
      return
    }
    this.armWarmUpTimer(granted, now)
    const delay = nextRemeasureMs(
      granted.map((stamp) => this.lifetimeOf(stamp.batchID.toHex(), stamp)),
      now,
    )
    // Keep an earlier tick already pending: an early one only re-reads, and
    // re-arming from now on every `getPostageBatch()` would keep pushing a
    // halfway re-read of the other drives back.
    if (this.expiryTimer !== undefined && this.expiryDueAt <= now + delay) {
      return
    }
    clearTimeout(this.expiryTimer)
    this.expiryDueAt = now + delay
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = undefined
      void this.onExpiryTick()
    }, delay)
  }

  /**
   * A timer of its own for a drive that may be warming up (#924), set for
   * the moment its countdown should clear: then the head is re-read, or for
   * a record with no block nothing is read, and the readings adopted. A
   * read that says the chain is slower re-arms for what is left; one that
   * fails leaves the countdown running on the clock (`estimatedHead`), so a
   * failing RPC is asked once per drive, not every block. With no head yet
   * it is read at once, then at most once a minute until one answers; that
   * first read is kicked synchronously, so nothing emitted before it lands
   * calls a fresh drive ready. Never while a read is in flight: whoever
   * started it adopts when it lands, and that re-arms this.
   */
  private armWarmUpTimer(granted: PostageStamp[], now: number): void {
    clearTimeout(this.warmUpTimer)
    this.warmUpTimer = undefined
    const fresh = granted.filter((stamp) => this.mayBeWarmingUp(stamp, now))
    if (fresh.length === 0 || this.chainHeadRead !== undefined) return
    const needsHead = fresh.some((stamp) => stamp.blockNumber > 0)
    const readThenAdopt = () =>
      this.refreshChainHead().then(() => {
        if (!this.destroyed) this.adoptLifetimeReadings()
      })
    if (needsHead && this.chainHead === undefined) {
      const delay = Math.max(
        0,
        REMEASURE_MIN_MS - (now - this.chainHeadAttemptedAt),
      )
      if (delay === 0) {
        void readThenAdopt()
        return
      }
      this.warmUpTimer = setTimeout(() => void readThenAdopt(), delay)
      return
    }
    const waits = fresh
      .map((stamp) => this.blocksUntilUsable(stamp, now))
      .filter((blocks) => blocks > 0)
    if (waits.length === 0) return
    this.warmUpTimer = setTimeout(
      () => void (needsHead ? readThenAdopt() : this.adoptLifetimeReadings()),
      Math.min(...waits) * BLOCK_MS,
    )
  }

  /** Whether the record is fresh enough for the warm-up rule to apply at all. */
  private mayBeWarmingUp(
    stamp: StampLifetimeFields,
    now = Date.now(),
  ): boolean {
    return now - stamp.createdAt < WARM_UP_WINDOW_MS
  }

  /**
   * The last head read, advanced by the blocks the clock says have passed
   * since; `undefined` before any read answered.
   */
  private estimatedHead(now: number): number | undefined {
    if (this.chainHead === undefined) return undefined
    return this.chainHead + Math.floor((now - this.chainHeadReadAt) / BLOCK_MS)
  }

  /**
   * Blocks the batch still has to wait before Bee would stamp with it
   * (#924); `0` for a record too old to be warming up. A record with no
   * block (a purchase whose read-back failed records `0`) counts its blocks
   * from when it was written. Otherwise from the head, advanced by the
   * clock since it was read. With no head yet: the full wait while the
   * first read is in flight, so a fresh drive is never called ready and
   * then refused a moment later; `0` once a read has failed, since refusing
   * on missing data would keep a good drive off.
   */
  private blocksUntilUsable(
    stamp: StampLifetimeFields,
    now = Date.now(),
  ): number {
    if (!this.mayBeWarmingUp(stamp, now)) return 0
    const blockNumber = stamp.blockNumber ?? 0
    if (blockNumber <= 0) {
      const passed = Math.floor((now - stamp.createdAt) / BLOCK_MS)
      return Math.max(0, BATCH_USABLE_BLOCKS - passed)
    }
    const head = this.estimatedHead(now)
    if (head === undefined) {
      return this.chainHeadRead === undefined ? 0 : BATCH_USABLE_BLOCKS
    }
    return blocksUntilUsable(blockNumber, head)
  }

  /**
   * One chain head read at a time; a failure keeps the last head, which
   * `estimatedHead` keeps advancing. The caller adopts once it lands.
   */
  private refreshChainHead(): Promise<void> {
    this.chainHeadRead ??= (async () => {
      const attemptedAt = Date.now()
      this.chainHeadAttemptedAt = attemptedAt
      const head = await fetchBlockNumber(this.gnosisRpcUrl)
      if (head !== undefined) {
        this.chainHead = head
        this.chainHeadReadAt = attemptedAt
      }
      this.chainHeadRead = undefined
    })()
    return this.chainHeadRead
  }

  /**
   * Re-read every granted drive, then announce what moved and re-arm. The
   * reads swallow their own failures; this catches anyway, because a throw
   * here would end expiry tracking for the session with nothing to show.
   */
  private async onExpiryTick(): Promise<void> {
    try {
      // ponytail: every granted drive, not only the one nearest expiry; a
      // grant is a handful of drives and the reads go out as one batch each.
      await Promise.all(
        this.lookupDrivesForApp().granted.map((stamp) =>
          this.measureLifetime(stamp),
        ),
      )
    } catch (error) {
      console.warn("[Proxy] Re-reading drive lifetimes failed:", error)
    }
    if (this.destroyed) return
    this.adoptLifetimeReadings()
  }

  /** Let the refusal and the expiry timer follow the latest chain readings. */
  private adoptLifetimeReadings(): void {
    this.emitConnectionInfoIfChanged()
    this.armExpiryTimer()
  }

  /**
   * One authoritative read of a drive's remaining lifetime (#927): the
   * PostageStamp contract, then the Bee node. A reading is kept in
   * `liveLifetimes`; a failed read keeps whatever was known. So does a
   * contract that holds no such batch while the batch may be warming up: an
   * RPC node that has not seen the purchase yet answers that too (#1151).
   */
  private async measureLifetime(
    stamp: PostageStamp,
  ): Promise<(BatchTTLReading & { measuredAt: number }) | undefined> {
    const batchId = stamp.batchID.toHex()
    const measuredAt = Date.now()
    const [reading] = await Promise.all([
      fetchAuthoritativeBatchTTL(
        this.gnosisRpcUrl,
        this.beeApiUrl,
        batchId,
        this.postageStampContractAddress,
      ),
      this.mayBeWarmingUp(stamp, measuredAt) && stamp.blockNumber > 0
        ? this.refreshChainHead()
        : undefined,
    ])
    if (reading === undefined) return undefined
    if (reading.gone && this.mayBeWarmingUp(stamp, measuredAt)) return undefined
    this.liveLifetimes.set(batchId, {
      batchTTL: reading.batchTTL,
      measuredAt,
      recordMeasuredAt: stamp.updatedAt ?? stamp.createdAt,
      gone: reading.gone,
    })
    return { ...reading, measuredAt }
  }

  /**
   * The stored lifetime with the chain's reading laid over it, for as long as
   * the record is the one the reading was taken over: a renewal or a
   * reconcile written since is the fresher of the two. Matched by the
   * record's own measurement instant, not by comparing clocks, so a top-up
   * recorded on a device whose clock runs behind still displaces the reading.
   */
  private lifetimeOf(
    batchId: string,
    stored: StampLifetimeFields,
  ): StampLifetimeFields {
    const live = this.liveReading(batchId, stored)
    if (!live) return stored
    return { ...stored, batchTTL: live.batchTTL, updatedAt: live.measuredAt }
  }

  /** The chain's reading for the record it was taken over, if any. */
  private liveReading(batchId: string, stored: StampLifetimeFields) {
    const live = this.liveLifetimes.get(batchId)
    return live?.recordMeasuredAt === (stored.updatedAt ?? stored.createdAt)
      ? live
      : undefined
  }

  /** Why the session refuses to stamp with `drive`, if it does. */
  private refusalOf(drive: DriveWritePath): StampRefusal | undefined {
    return this.refusalOfStamp(drive.batchId, drive.lifetime)
  }

  /**
   * Expiry and the record's own verdict first (`stampRefusal`), then the
   * warm-up rule (#924): a batch younger than the blocks Bee waits for is
   * refused as `stamp-warming-up` until the tick sees them pass.
   */
  private refusalOfStamp(
    batchId: string,
    stamp: StampLifetimeFields,
  ): StampRefusal | undefined {
    return (
      stampRefusal(this.lifetimeOf(batchId, stamp)) ??
      (this.blocksUntilUsable(stamp) > 0 ? "stamp-warming-up" : undefined)
    )
  }

  /**
   * Tear every write path down, announcing each partition held so waiting
   * peers wake now instead of sleeping out their poll interval
   * (docs/Account-Bus.md, bus-accelerated leases). The announcement races the
   * Swarm release it describes, which is harmless: the lock SOCs stay the
   * authority, so a peer woken too early just spends one extra read round.
   */
  private teardownDrives(): void {
    for (const drive of [...this.drives.values()]) this.teardownDrive(drive)
    this.publishedCounters.clear()
    this.primaryBatchId = undefined
    this.appStorage = undefined
    clearTimeout(this.expiryTimer)
    this.expiryTimer = undefined
    clearTimeout(this.warmUpTimer)
    this.warmUpTimer = undefined
    this.liveLifetimes.clear()
  }

  /** Tear everything down and build the write paths afresh. */
  private async rebuildDrives(): Promise<void> {
    this.teardownDrives()
    await this.reconcileDrives()
  }

  /**
   * Authenticate using data from connected apps storage
   */
  private async authenticateFromStorage(
    connectedApp: ConnectedApp,
  ): Promise<void> {
    this.appSecret = connectedApp.appSecret
    this.authenticated = true
    this.storagePartitioned = false
    this.partitionAccount = undefined
    this.authLoading = false
    this.isConnecting = false
    // Capture the device identity once, now, while we can read first-party
    // localStorage. Reused for every lease op so the identity never shifts
    // mid-session.
    this.deviceId = getOrCreateDeviceId()
    this.joinAccountBus()

    // Look up postage stamp. When switching identities, the new identity may
    // not have a stamp at all, and the previous identity's write path must not
    // survive into it either way.
    await this.rebuildDrives()

    this.showAuthButton()
    this.sendToParent({
      type: "authSuccess",
      origin: this.parentOrigin!,
    })
    this.emitConnectionInfoIfChanged()
  }

  /**
   * Handle messages from the auth popup (same-origin postMessage).
   * Used as storage partitioning fallback when storage events don't fire due to partitioning.
   */
  private async handlePopupMessage(
    message: PopupToIframeMessage,
    source: MessageEventSource | null,
  ): Promise<void> {
    if (message.type === "grantUpdated") {
      // Only the popup this session opened, from that window, for this
      // session's app, and once: a stale or replayed challenge, another
      // window or another origin is ignored, never folded.
      const popup = this.pendingGrants.get(message.challenge)
      if (
        !popup ||
        source !== popup ||
        message.appOrigin !== this.parentOrigin
      ) {
        console.warn("[Proxy] grantUpdated from another popup — ignoring")
        return
      }
      this.pendingGrants.delete(message.challenge)
      this.applyAccountDelta(message.delta.snapshot)
      return
    }
    if (message.type === "setSecret") {
      // Challenge FIRST, so the origin check below can tell whose handover it
      // is refusing. Both are guards before anything is read out of the
      // payload, and the message is already same-origin (the listener checks
      // that), so the order is free — what it buys is that a mismatch past
      // this line is provably THIS attempt's popup answering.
      if (
        !this.pendingChallenge ||
        message.challenge !== this.pendingChallenge
      ) {
        // Not this attempt's: a stale popup from a previous round, or one for
        // another dApp. Ending the attempt on it would let a leftover message
        // cancel a connect in flight, so this one only logs.
        console.warn("[Proxy] setSecret challenge mismatch — ignoring")
        return
      }

      if (message.appOrigin !== this.parentOrigin) {
        console.warn(
          "[Proxy] setSecret appOrigin mismatch:",
          message.appOrigin,
          "!==",
          this.parentOrigin,
        )
        // Our challenge, so this IS the handover this attempt was waiting for
        // — refused for naming an origin that is not our parent, which an
        // origin-normalisation drift is the realistic way to reach. The
        // spinner would hang exactly as it did on the schema gate (#587).
        this.endRefusedConnect()
        return
      }

      // Clean up challenge
      this.pendingChallenge = undefined
      localStorage.removeItem(STORAGE_CHALLENGE_KEY)

      // Authenticate in storage-partitioned mode (no stamps available via postMessage)
      this.appSecret = message.data.secret
      this.authenticated = true
      this.storagePartitioned = true
      this.authLoading = false
      this.isConnecting = false
      this.deviceId = getOrCreateDeviceId()

      // The projection is required by `AuthDataSchema`, so by here it is
      // present: a payload without one never parses. The identity the dApp is
      // shown comes off the same account, which is why nothing separate is
      // carried for it.
      await this.hydratePartitionAccount(
        message.data.account,
        message.data.secret,
        message.data.networkSettings,
        // A handover is a genuine connect — the same reasoning as the
        // `reactivateThisDevice()` below, one field over.
        Date.now(),
      )

      // A handover IS the genuine sign-in for a partition device: the user
      // clicked connect and unlocked the account in the popup. That, and not a
      // background poll, is what lifts a tombstone (#337 via #611).
      // Deliberately not on `restorePartitionSession` — a reload is not a
      // sign-in, and treating it as one is how the removal stopped sticking.
      this.reactivateThisDevice()

      // Keep it, so a reload does not log the user out of the dApp (#635).
      // On Safari the partitioned path is the ordinary one, and re-running the
      // popup per page load is not a session — the deadline below is.
      this.savePartitionSession(message.data)

      this.showAuthButton()
      this.sendToParent({
        type: "authSuccess",
        origin: this.parentOrigin!,
      })
      this.emitConnectionInfoIfChanged()
    }
  }

  /**
   * End the connect attempt a refused handover belonged to.
   *
   * The popup cannot be told it was refused — there is no channel back — so it
   * shows "Connected!" while the button here spins on, and the only other
   * thing that ever cleared the flag was the user closing that popup
   * (`checkPopupClosed`), which nothing gave them a reason to do.
   *
   * `isConnecting` first: `showAuthButton` early-returns while it is set, so
   * clearing the flag is what lets the button come back. `authLoading` is
   * already false on every path that reaches here — belt-and-braces, not a
   * second fix.
   *
   * The challenge is deliberately kept. The popup is still open and may yet
   * send a payload this bundle can read; refusing one message ends the
   * attempt's spinner, not the ceremony behind it.
   */
  private endRefusedConnect(): void {
    this.isConnecting = false
    this.authLoading = false
    this.showAuthButton()
  }

  /**
   * Write the handed-over session to this partition's own store.
   *
   * The wire form, not the parsed one: `AuthDataSchema` revives `BatchId` and
   * `PrivateKey` instances, which do not survive `JSON.stringify`, so what goes
   * in is what the popup sent and what comes back out is parsed the same way it
   * was on arrival.
   *
   * The deadline is the one `hydratePartitionAccount` just computed, read back
   * off the connection rather than recomputed, so the session at rest and the
   * session in memory cannot disagree about when it ends.
   */
  private savePartitionSession(data: AuthData): void {
    if (!this.parentOrigin) return
    const connection = this.partitionAccount?.connectedApps.find(
      (app) => app.appUrl === this.parentOrigin,
    )
    const record: unknown = {
      version: 1,
      parentOrigin: this.parentOrigin,
      connectedUntil:
        connection?.connectedUntil ??
        Date.now() +
          appSessionDuration(this.partitionAccount?.settings, connection),
      data: {
        ...data,
        // The projection carries `BatchId`/`PrivateKey`/`EthAddress`; this is
        // the same serializer the popup used to build it.
        account: serializeSyncedAccount(data.account),
      },
    }
    try {
      localStorage.setItem(
        partitionSessionStorageKey(this.parentOrigin),
        JSON.stringify(record),
      )
    } catch (error) {
      // A session that cannot be stored still works for this page load.
      console.warn("[Proxy] Could not persist the partitioned session:", error)
    }
  }

  /**
   * Re-persist the stored session's account view after a live fold moved it.
   *
   * Without this the record is frozen at the handover: a rotated signer key or
   * a moved default stamp arrives over the bus, updates `partitionAccount`, and
   * then a reload resurrects the pre-fold copy and uploads with it until the
   * next live overlap.
   *
   * Only the account. The deadline stays the one the handover recorded, because
   * `hydratePartitionAccount` recomputes `connectedUntil` on every call — write
   * the in-memory one back and a session extends itself for as long as deltas
   * keep arriving. And the record is edited in the shape it was WRITTEN in
   * (raw JSON), not the parsed one: `AuthDataSchema` revives byte classes that
   * do not survive a second `JSON.stringify`.
   *
   * Never creates a record — a session that failed to persist stays unpersisted.
   */
  private refreshStoredPartitionAccount(): void {
    if (!this.partitionAccount || !this.parentOrigin) return
    const key = partitionSessionStorageKey(this.parentOrigin)
    try {
      const raw = localStorage.getItem(key)
      if (!raw) return
      const record = JSON.parse(raw) as { data?: Record<string, unknown> }
      if (!record.data) return
      record.data.account = serializeSyncedAccount(this.partitionAccount)
      localStorage.setItem(key, JSON.stringify(record))
    } catch (error) {
      // As on write: a session that cannot be stored still works for this load.
      console.warn("[Proxy] Could not persist the folded session:", error)
    }
  }

  /** Forget the stored session. Every path that ends one calls this. */
  private clearPartitionSession(): void {
    if (!this.parentOrigin) return
    try {
      localStorage.removeItem(partitionSessionStorageKey(this.parentOrigin))
    } catch {
      // Nothing to do: an unreadable store cannot hold a session either.
    }
  }

  /**
   * The stored session for THIS parent, if it is still within its deadline.
   *
   * The key is per dApp origin, because the partition is not: it is scoped to
   * the top-level SITE, so same-site dApps share this store (#671). The
   * `parentOrigin` check below is now the belt to that pair of braces rather
   * than the only thing keeping two dApps apart. An expired or malformed
   * record is removed on the way past: it will never become valid again.
   */
  private readPartitionSession(): PartitionSession | undefined {
    if (!this.parentOrigin) return undefined
    let raw: string | null = null
    try {
      raw = localStorage.getItem(partitionSessionStorageKey(this.parentOrigin))
    } catch {
      return undefined
    }
    if (!raw) return undefined

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      this.clearPartitionSession()
      return undefined
    }
    const result = PartitionSessionSchemaV1.safeParse(parsed)
    if (!result.success) {
      this.clearPartitionSession()
      return undefined
    }
    if (result.data.parentOrigin !== this.parentOrigin) return undefined
    if (result.data.connectedUntil <= Date.now()) {
      this.clearPartitionSession()
      return undefined
    }
    return result.data
  }

  /**
   * Build the in-memory account view for a partitioned session and initialize
   * the write path from it. The vault fields are inert placeholders — the
   * record never touches storage and the seed never leaves first-party
   * context; `SignedInAccount` merely requires their presence.
   */
  private async hydratePartitionAccount(
    account: SyncedAccount,
    appSecret: string,
    networkSettings: NetworkSettings | undefined,
    connectedAt: number,
  ): Promise<void> {
    const now = Date.now()
    const existing = account.connectedApps.find(
      (app) => app.appUrl === this.parentOrigin,
    )
    const connection: ConnectedApp = {
      ...(existing ?? {
        appUrl: this.parentOrigin!,
        appName: this.appMetadata?.name ?? this.parentOrigin!,
        lastConnectedAt: connectedAt,
      }),
      appSecret,
      // From the CALLER, never `now`: a handover is a connection and a restore
      // is not, and this clock is what every reader compares a Disconnect
      // against (`restoreLocalSessionFields`, `verifyRestoredSession`).
      // Restamping it on a reload made a disconnect made while the tab was
      // closed read as stale, and the session came back undead (#670).
      lastConnectedAt: connectedAt,
      // The deadline IS this context's to issue, which is why it is `now`-based
      // while the line above is not: `savePartitionSession` reads it straight
      // back off this connection, and a restore is bounded by the deadline the
      // stored record already carries (`readPartitionSession`).
      connectedUntil: now + appSessionDuration(account.settings, existing),
    }
    this.partitionAccount = {
      ...account,
      connectedApps: [
        connection,
        ...account.connectedApps.filter(
          (app) => app.appUrl !== this.parentOrigin,
        ),
      ],
      access: { type: "password", kdfSalt: "", kdfIterations: 0 },
      encryptedSeed: "",
    }

    this.applyNetworkSettingsValues(networkSettings)

    await this.refreshStampFromStorage()
  }

  /**
   * Join the account bus for whatever connection is resolvable right now
   * (idempotent per account). Called from every path that establishes or
   * re-resolves a connection — the unpartitioned ones included, or the bus
   * would never reach past this origin+partition outside Safari.
   */
  private joinAccountBus(): void {
    const connection = this.findConnectionForParent()
    if (!connection) return
    const { derivationKey } = connection.account
    const accountId = connection.account.id.toHex()
    // Already joined for this account, with everything it wanted attached.
    // This runs on every accounts storage event, so returning here (rather
    // than after the derivation) saves two HMACs and an `importKey` per event
    // — and avoids bumping `busJoinGeneration`, which retires a join still in
    // flight. A join left incomplete (a transport that threw) does not latch
    // the key, so it retries here instead.
    if (derivationKey === this.busJoinedKey) return
    void this.ensureAccountBusTransports(derivationKey, accountId)
  }

  /**
   * Attach the account's bus transports (docs/Account-Bus.md). Idempotent per
   * account; same code path on every browser — Safari is not special.
   *
   * BOTH transports hang off the account-derived topic, so a context only ever
   * shares a channel with other contexts of the same account. The local one is
   * attached whether or not a signaling URL is configured: without it there is
   * still same-device tab↔tab traffic to carry, and a build with no bus server
   * (GitHub Pages, plain `pnpm dev`) must not lose cross-tab utilization.
   *
   * Because the topic is derived, both transports now attach a few ticks after
   * an auth event rather than at construction, so a peer publishing inside
   * that window loses that one message. Bounded by a single HMAC derivation,
   * and no worse than a tab that has not finished loading — which has no
   * listener either; durable counters reconcile on the next read. `busTopic`
   * is set exactly when the local transport goes live, so it is the signal to
   * wait on.
   *
   * The two attaches are INDEPENDENT. `SignalingTransport` connects in its
   * constructor, where `new URL` / `new WebSocket` throw synchronously on a
   * url that is set but unusable (`ws://` from an https page, a CSP that omits
   * the bus host, a typo) — and that must cost the signaling transport only.
   * Letting it take the local one down produces "no bus at all, for the whole
   * session", silently and indistinguishably from a healthy build with no
   * signaling url at all.
   */
  private async ensureAccountBusTransports(
    derivationKey: string,
    accountId: string,
  ): Promise<void> {
    const generation = ++this.busJoinGeneration
    let context: BusContext
    try {
      context = await deriveBusContext(derivationKey)
    } catch (error) {
      console.error("[Proxy] Failed to derive the account bus context:", error)
      // Fail safe, not fail wrong: we no longer know this session's room, so
      // the previous account's must not stay attached under it.
      if (generation === this.busJoinGeneration) this.detachBusTransports()
      return
    }
    // Superseded while the key derivation was in flight — by a later join
    // (another account) or by `clearAuthData`, which drops the removers
    // synchronously. Attaching now would put a socket in a room this session
    // no longer belongs to, and overwrite a remover that a live join owns.
    if (generation !== this.busJoinGeneration) return

    const joiningRoom = this.busTopic !== context.topic
    if (joiningRoom) {
      // Leave the old room BEFORE anything can throw. A switch that fails
      // otherwise leaves this session publishing the new account's traffic
      // into the previous account's channel — the leak the account-derived
      // topic closes, surviving in the error path.
      this.detachBusTransports()
      try {
        this.removeBusLocal = this.bus.addTransport(
          new BroadcastChannelTransport(context.topic),
        )
      } catch (error) {
        // `new BroadcastChannel` throws in a detaching document. Nothing to
        // unwind: the signaling transport is constructed below, so this order
        // never leaves a live socket with no handle to close it.
        console.error(
          "[Proxy] Failed to attach the local bus transport:",
          error,
        )
        return
      }
      this.busTopic = context.topic
      // One beat per room, started here rather than below: the lines below
      // run again on every storage event while the signaling attach keeps
      // failing (`busJoinedKey` stays unset), and a second interval would
      // double the beat for the life of the page.
      this.presenceTimer = setInterval(
        () => this.publishPresence(),
        PRESENCE_INTERVAL_MS,
      )
    }
    // Reached only with the local transport live for `context.topic`, so this
    // is the account a publish now actually reaches — whether the room was just
    // switched or was already the right one.
    this.busBoundAccountId = accountId
    // Announce at once, so a sibling context does not wait a whole interval to
    // count us. Remote peers hear the first interval beat: the signaling
    // socket below has not opened yet, and a publish with no peers is dropped.
    if (joiningRoom) this.publishPresence()

    if (this.signalingUrl && !this.removeBusSignaling) {
      try {
        this.removeBusSignaling = this.bus.addTransport(
          new SignalingTransport({
            url: this.signalingUrl,
            topic: context.topic,
            encryptionKey: context.encryptionKey,
            createPeerConnection:
              typeof RTCPeerConnection !== "undefined"
                ? () => new RTCPeerConnection()
                : undefined,
          }),
        )
      } catch (error) {
        console.error(
          "[Proxy] Failed to attach the bus signaling transport:",
          error,
        )
        // Leaves `busJoinedKey` unset, so the next join retries it — against
        // a local transport that is already live and stays that way.
        return
      }
    }
    this.busJoinedKey = derivationKey
  }

  /**
   * "This device is live", to the account's room. Reads the room and the
   * device id at fire time — the same guard `publishAccountDelta` carries —
   * so a beat scheduled for one account can never name it into another's
   * room during a switch, and one that fires before auth finished says nothing.
   */
  private publishPresence(): void {
    const accountId = this.busBoundAccountId
    const deviceId = this.deviceId
    if (!accountId || !deviceId) return
    this.bus.publish({ type: "presence", accountId, fromDeviceId: deviceId })
  }

  /** Stop beating and forget who was live: the next room starts from nothing. */
  private stopPresence(): void {
    if (this.presenceTimer !== undefined) {
      clearInterval(this.presenceTimer)
      this.presenceTimer = undefined
    }
    this.presence.clear()
  }

  /** Leave the account's bus room: both transports detached and closed, and
   *  every latch cleared so the next join is a fresh one. */
  private detachBusTransports(): void {
    this.stopPresence()
    this.removeBusSignaling?.()
    this.removeBusSignaling = undefined
    this.removeBusLocal?.()
    this.removeBusLocal = undefined
    this.busTopic = undefined
    this.busJoinedKey = undefined
    this.busBoundAccountId = undefined
  }

  /**
   * Clean up resources when the proxy is destroyed.
   * Call this method when the proxy iframe is being unloaded.
   */
  destroy(): void {
    for (const unsubscribe of this.unsubscribeStorageListeners) {
      unsubscribe()
    }
    this.unsubscribeStorageListeners = []

    // Release the partition leases (best-effort) so peers see this device
    // vacate its partitions promptly.
    this.destroyed = true
    // Also clears the expiry timer: nothing is left to expire.
    this.teardownDrives()
    this.cancelScheduledPublish()
    this.clearRosterRetry()

    // Retire any join still deriving its key — its continuation would
    // otherwise attach a freshly-opened socket to the bus we are closing,
    // with no handle left to close it. (`AccountBus.addTransport` also
    // refuses once closed; this just avoids opening the socket at all.)
    this.busJoinGeneration += 1
    this.stopPresence()
    this.removeBusLocal = undefined
    this.removeBusSignaling = undefined
    this.busTopic = undefined
    this.busJoinedKey = undefined
    this.busBoundAccountId = undefined
    this.bus.close()
  }

  private static laneKey(
    batchId: string,
    partition: number,
    partitionCount: number,
  ): string {
    return `${batchId}:${partition}/${partitionCount}`
  }

  /**
   * Hold a lane-scoped delta that arrived with no lane bound to compare it
   * against, merged into whatever that lane already has.
   */
  private bufferLaneUpdate(message: {
    batchId: string
    partition: number
    partitionCount: number
    buckets: Array<{ index: number; value: number }>
  }): void {
    const key = SwarmIdProxy.laneKey(
      message.batchId,
      message.partition,
      message.partitionCount,
    )
    const buckets =
      this.pendingLaneUpdates.get(key) ?? new Map<number, number>()
    for (const { index, value } of message.buckets) {
      const current = buckets.get(index)
      if (current === undefined || value > current) buckets.set(index, value)
    }
    this.pendingLaneUpdates.set(key, buckets)
  }

  /**
   * Fold the buffered delta for the lane `drive` just bound in, then drop
   * that batch's other buffered lanes — they are another device's business.
   * Other batches' stay: their drives have not bound yet.
   * Called on every lease acquire: on the cold path the counters are already
   * seeded from the durable partition-state feed, so this is a harmless
   * monotonic no-op; on the adopt fast path they are not, and this is the
   * whole point.
   */
  private applyPendingLaneUpdate(drive: DriveWritePath): void {
    const stamper = drive.stamper
    const lane = stamper?.currentPartition
    const key =
      stamper && lane !== undefined
        ? SwarmIdProxy.laneKey(drive.batchId, lane, stamper.partitionCount)
        : undefined
    const buckets =
      key === undefined ? undefined : this.pendingLaneUpdates.get(key)
    this.dropBufferedLanes(drive.batchId)
    if (!stamper || !buckets) return
    stamper.applyUtilizationUpdate(
      [...buckets].map(([index, value]) => ({ index, value })),
    )
  }

  /** Forget every lane buffered for `batchId`. */
  private dropBufferedLanes(batchId: string): void {
    for (const lane of [...this.pendingLaneUpdates.keys()]) {
      if (lane.startsWith(`${batchId}:`)) this.pendingLaneUpdates.delete(lane)
    }
  }

  /**
   * Run this holder's answer to a peer's `lease-request`, announcing the
   * partition it gave up so the waiter (and holders further down the rank
   * order) hear about it.
   *
   * The `lease-claim` goes out FIRST. Releasing is two stamped Swarm writes
   * (`yieldIdleLease` → `lease.release()`), which is orders of magnitude
   * longer than a rank step, so announcing only on completion would reach the
   * other holders long after every one of them had begun releasing too (#576).
   * A claim is cheap to send and is what the rank step
   * actually budgets for.
   */
  private answerLeaseRequest(
    accountId: string,
    batchId: string,
    requestId: string,
  ): void {
    const coordinator = this.drives.get(batchId)?.coordinator
    if (!coordinator) return
    // Once the rank timer fires its handle is gone from `pendingYields`, so
    // the answered-id memory is what keeps a round from being answered twice
    // from here on. The claim below goes out in this same tick, so nothing
    // can slip between the two — the guard is what keeps that true if a
    // caller ever gets here after an await.
    if (this.answeredRequests.has(requestId)) return
    this.markRequestAnswered(requestId)
    this.bus.publish({
      type: "lease-claim",
      accountId,
      batchId,
      fromDeviceId: this.requireDeviceId(),
      requestId,
    })
    // The release itself is announced through `onLeaseReleased`.
    coordinator.yieldForPeer(requestId).catch((error) => {
      console.error("[Proxy] Peer lease yield failed:", error)
    })
  }

  /**
   * How long this holder waits before answering `requestId`.
   *
   * A waiter needs exactly ONE slot, but the request names no partition, so
   * every idle holder used to release at once: with `partitionCount = 4` all
   * four dropped their lease, each then paid a cold acquire on its next
   * upload, and whoever lost the re-race got "Uploads are unavailable". The
   * waiter re-broadcasts every round, so it repeated.
   *
   * The request id gives every holder the same permutation of the partitions,
   * and each waits its own rank in it. Exactly one draws rank 0 and answers
   * immediately — so the ordinary one-holder handover is not slowed at all —
   * while the rest stand down as soon as they see its `lease-claim`. Only
   * holders that would presently yield take a rank at all (`canYieldForPeer`),
   * so a holder mid-burst does not sit at the front of the order and decline
   * in silence; the next eligible rank answers a step later, which still beats
   * waiting out a poll interval.
   *
   * `scripts/bus-handover-latency.ts` reimplements this election (these
   * handlers are private) to measure the handover against a real cluster.
   * Change the formula here and change it there, or the script starts
   * measuring a race the product does not have.
   */
  private yieldRankDelayMs(
    coordinator: BatchWriteCoordinator,
    requestId: string,
  ): number {
    const partition = coordinator.currentPartition
    const partitionCount = coordinator.partitionCount
    if (partition === undefined || partitionCount <= 1) return 0
    // The id is hex (schema-enforced), so the seed needs no hash function.
    const seed = Number.parseInt(
      requestId.slice(0, LEASE_REQUEST_ID_LENGTH),
      16,
    )
    // Unreachable behind the schema, and deliberately LAST rather than first
    // if it ever becomes reachable: a seed nobody can agree on must not put
    // every holder at the front of the order — that is the bug, not the guard.
    if (!Number.isFinite(seed)) {
      return (partitionCount - 1) * PEER_YIELD_RANK_STEP_MS
    }
    return ((seed + partition) % partitionCount) * PEER_YIELD_RANK_STEP_MS
  }

  /** Stop answering `requestId` — somebody else claimed it (or we just did).
   *  Remembered as well as cancelled, because the rank timer may already have
   *  fired: it hands off to `answerLeaseRequest`, which re-checks this. */
  private standDownFromRequest(requestId: string | undefined): void {
    if (requestId === undefined) return
    this.markRequestAnswered(requestId)
    const scheduled = this.pendingYields.get(requestId)
    if (scheduled === undefined) return
    clearTimeout(scheduled.timer)
    this.pendingYields.delete(requestId)
  }

  private markRequestAnswered(requestId: string): void {
    this.answeredRequests.add(requestId)
    if (this.answeredRequests.size <= ANSWERED_REQUEST_MEMORY) return
    // Insertion-ordered: the oldest round is the one safest to forget.
    const oldest = this.answeredRequests.values().next().value
    if (oldest !== undefined) this.answeredRequests.delete(oldest)
  }

  /** Drop the scheduled answers for `batchId` — nothing they would release
   *  is ours now. */
  private cancelPendingYields(batchId: string): void {
    for (const [requestId, scheduled] of this.pendingYields) {
      if (scheduled.batchId !== batchId) continue
      clearTimeout(scheduled.timer)
      this.pendingYields.delete(requestId)
    }
  }

  /**
   * Account-bus subscription: utilization deltas from other contexts, and the
   * lease fast path (docs/Account-Bus.md, bus-accelerated leases). The Swarm
   * lock-SOC protocol stays authoritative — these messages only shortcut its
   * timers.
   */
  private setupBusListeners(): void {
    this.bus.onPeerLeft((peerId) => this.presence.forgetPeer(peerId))
    this.bus.subscribe((message, from) => {
      switch (message.type) {
        case "utilization-updated": {
          // Same batch AND same slot lane. The counters are per-partition
          // (`slot = partitionCount + partition + partitionCount·j`), so a
          // delta from a peer holding a DIFFERENT partition of this batch —
          // which is every other device of the account — is not comparable:
          // folding it in would skip this lane past its own unused slots and
          // then publish that as the partition's durable resume counter.
          // An unbound stamper has no lane of its own, so only a legacy
          // single-partition delta can apply. Spelled out rather than leaning
          // on `currentPartition ?? 0` staying unreachable for multi-partition
          // stampers (`unbindPartition` also resets the count to 1) — that
          // coupling lives in another file and is exactly the assumption whose
          // last violation caused the resume-pointer skip described above.
          const stamper = this.drives.get(message.batchId)?.stamper
          if (!stamper) return
          const lane = stamper.currentPartition
          if (lane === undefined) {
            // Unbound: the lane this delta belongs to may well be the one we
            // are about to bind. Dropping it loses it for good — the adopt
            // fast path re-binds from THIS tab's in-memory counters
            // (`buildLeaseLocalCounter`), not from durable state, so a sibling
            // tab's writes would be invisible and we would re-issue slots it
            // already consumed. Hold it until the bind names our lane.
            // A legacy single-partition delta has no lease to wait for and
            // applies immediately.
            if (message.partition === 0 && message.partitionCount === 1) {
              stamper.applyUtilizationUpdate(message.buckets)
            } else {
              this.bufferLaneUpdate(message)
            }
            return
          }
          // Bound: same batch AND same slot lane. The counters are
          // per-partition (`slot = partitionCount + partition + partitionCount·j`),
          // so a delta from a peer holding a DIFFERENT partition of this batch
          // is not comparable: folding it in would skip this lane past its own
          // unused slots and then publish that as the partition's durable
          // resume counter.
          if (
            message.partition === lane &&
            message.partitionCount === stamper.partitionCount
          ) {
            // Apply delta update directly - no IndexedDB read needed
            stamper.applyUtilizationUpdate(message.buckets)
          }
          return
        }
        case "lease-request": {
          // Routed by batch as well as account: a lane is one partition of ONE
          // batch (#589), so a waiter on another batch contends with nothing
          // that drive holds, and yielding it would drop a lease that helps
          // neither of us. Each drive answers for its own (#862).
          const coordinator = this.drives.get(message.batchId)?.coordinator
          if (
            !coordinator ||
            message.accountId !== coordinator.accountId ||
            message.fromDeviceId === this.deviceId
          ) {
            return
          }
          const { requestId } = message
          // Idempotent per request: the same message reaches us over every
          // attached transport, and the waiter re-broadcasts each round.
          if (this.pendingYields.has(requestId)) return
          if (this.answeredRequests.has(requestId)) return
          // Only holders that would actually yield take a rank. Otherwise a
          // holder mid-burst — with a 3 s idle threshold, the common case on
          // an active account — sits at the front of the order and declines in
          // silence, and every later rank falls through behind it.
          if (!coordinator.canYieldForPeer) return
          const timer = setTimeout(
            () => {
              this.pendingYields.delete(requestId)
              this.answerLeaseRequest(
                message.accountId,
                message.batchId,
                requestId,
              )
            },
            this.yieldRankDelayMs(coordinator, requestId),
          )
          this.pendingYields.set(requestId, {
            batchId: message.batchId,
            timer,
          })
          return
        }
        case "lease-claim": {
          const coordinator = this.drives.get(message.batchId)?.coordinator
          if (
            message.fromDeviceId === this.deviceId ||
            message.accountId !== coordinator?.accountId
          ) {
            return
          }
          // A peer earlier in the rank order is answering this request — stand
          // down rather than dropping a second lease for one waiter. No slot is
          // free yet, so nothing wakes a waiting poll here.
          this.standDownFromRequest(message.requestId)
          return
        }
        case "lease-released": {
          const coordinator = this.drives.get(message.batchId)?.coordinator
          if (
            !coordinator ||
            message.fromDeviceId === this.deviceId ||
            message.accountId !== coordinator.accountId
          ) {
            return
          }
          // The claim normally arrives first; this also covers a peer whose
          // claim we missed, and a release that answers no request at all.
          this.standDownFromRequest(message.requestId)
          coordinator.notifySlotMaybeFree()
          return
        }
        case "account-delta": {
          this.applyAccountDelta(message.snapshot)
          return
        }
        case "presence": {
          // A sibling tab of this device shares the id over the local
          // transport; it is not a rival. A beat naming another account did
          // not come from this room's scope (belt and braces, as elsewhere).
          if (
            message.accountId !== this.busBoundAccountId ||
            message.fromDeviceId === this.deviceId
          ) {
            return
          }
          this.presence.observe(message.fromDeviceId, Date.now(), from)
          return
        }
      }
    })
  }

  /**
   * Fold a peer's account snapshot into this session's view and reconcile.
   *
   * This is the only push channel a partitioned iframe has: it cannot see
   * shared storage, so without this a revoke reaches it only when the page
   * closes — and since #547 that session is a full writer holding every stamp's
   * signer key (docs/Account-Bus.md, `account-delta`).
   *
   * Durable truth is unchanged. An unpartitioned session still owns its state
   * through storage; the delta only drives the reconcile, and `clearAuthData`
   * invalidates the stored entry if the outcome is a disconnect.
   */
  private applyAccountDelta(snapshot: AccountStateSnapshot): void {
    // An EXPIRED session consumes deltas too, hence `includeEnded`. Nothing
    // expires a session live: `connectedUntil` is set once, at connect, and a
    // partitioned session's is hydrated from the popup — so a page open past
    // its deadline keeps uploading (`ensureCanUpload` reads the secret, not the
    // clock) while `findConnectionForParent` already reports nothing. Requiring
    // a VALID connection here would make the revoke that should end such a
    // session the one message it cannot hear. Folding into it is safe: the
    // reconcile below re-resolves under the normal rule, sees no valid
    // connection, and disconnects — where an expired session belongs anyway.
    const connection = this.findConnectionForParent({ includeEnded: true })
    // A delta for an account this origin is not connected to says nothing
    // about this session. (The topic is account-derived, so this is a
    // belt-and-braces check rather than the boundary.)
    if (!connection || snapshot.accountId !== connection.account.id.toHex()) {
      return
    }

    // Only a partitioned session folds. The hydrated view IS its state, and it
    // has no other way to learn this. An unpartitioned session's record is
    // shared storage, which this message did not write, so folding into memory
    // would only diverge the two — it reconciles from storage below instead.
    // (A cross-device revoke still reaches an unpartitioned session — the
    // SwarmID tab folds the same delta into shared storage, and the storage
    // event carries it here; #608, docs/Account-Bus.md.)
    const { account } = connection
    if (this.partitionAccount) {
      // The shared fold, not a second set of rules: `foldAccount` merges the
      // collections per `appUrl` / `batchID` on their tombstone clocks AND
      // every scalar on its own per-field clock, exactly as the Swarm read
      // path does. The metadata is not optional here — a moved default stamp
      // arrives as "old one tombstoned, new one added, pointer moved", so
      // folding the collections alone leaves the pointer on the tombstone,
      // `resolveStampForApp` resolves nothing, and the session cannot upload
      // for the page's life with the replacement key already in hand.
      // Local view first, so a tie on a collection entry keeps ours.
      const folded = foldAccount(
        [
          deltaFoldView(accountAsStateSnapshot(account)),
          deltaFoldView(snapshot),
        ],
        mergeDevicesList(account.devices, snapshot.metadata.devices),
      )
      const foldedAccount = foldedToSyncedAccount({
        id: account.id,
        derivationKey: account.derivationKey,
        account: folded,
        // The NEWER of the two inputs, never a fresh `Date.now()` (the
        // default): a fold states what the two sides already say, it does not
        // make a change. `accountAsStateSnapshot` reads this back as the
        // snapshot clock on the next fold, so a fresh one here would let this
        // session outrank a peer's genuine edit purely by having consumed a
        // message.
        lastModified: Math.max(
          account.lastModified ?? account.createdAt,
          snapshot.metadata.lastModified,
        ),
      })
      const connectedApps = restoreLocalSessionFields(
        folded.connectedApps,
        account.connectedApps,
      )
      this.partitionAccount = {
        ...this.partitionAccount,
        ...foldedAccount,
        connectedApps,
        // Narrowed back down after the fold: the publisher is an unpartitioned
        // context and sends the whole collection, so keeping what it sends
        // would undo the narrowed handover (#578) on the first delta. The fold
        // still runs, because the session must hear about ITS stamp — a
        // rotated signer key, a tombstone — and LWW is what tells it.
        //
        // Narrowed by the grant the fold just decided, never the pre-fold
        // one: one delta can carry both a re-granted app (or a moved account
        // default) and the stamp it now names, and filtering by the old grant
        // drops the stamp while keeping the grant — `resolveStampForApp` then
        // resolves nothing, and the session cannot upload, with nothing to
        // correct it until some unrelated change publishes again.
        postageStamps: stampsReachableByApp(
          connectedApps.find((app) => app.appUrl === connection.app.appUrl) ??
            connection.app,
          foldedAccount,
          foldedAccount.postageStamps,
        ),
      }
      // The stored session goes with it, or the next reload undoes this fold
      // (#636 review).
      this.refreshStoredPartitionAccount()
    }

    // On the reconcile queue, not beside it: this runs the same stamper rebind
    // a storage event does, and its rejections need the queue's catch. Only the
    // RECONCILE is serialized — the fold above is synchronous, so a second delta
    // can still land between a queued reconcile's awaits. That converges (the
    // fold is LWW and the reconcile re-reads the view), it is not ordered.
    this.enqueueReconcile("applyAccountDelta", () =>
      this.reevaluateConnection("bus"),
    )
  }

  /**
   * Post an upload's progress to the parent, at most once per
   * {@link PROGRESS_INTERVAL_MS}, and a report held back once the interval is
   * up. Undefined if progress reporting is disabled. The interval is timed on
   * the monotonic clock: a wall-clock step back would otherwise hold every
   * report until the upload ends. `flush` is the last word: it goes out just
   * before the answer or the error, and a chunk still in flight reports
   * nothing after it.
   */
  private createProgressReporter(
    event: MessageEvent,
    requestId: string,
    enableProgress: boolean | undefined,
  ): ProgressReporter | undefined {
    if (!enableProgress) return undefined
    let lastPostedAt: number | undefined
    let heldBack: UploadProgress | undefined
    let trailing: ReturnType<typeof setTimeout> | undefined
    let closed = false
    const post = (progress: UploadProgress) => {
      clearTimeout(trailing)
      trailing = undefined
      lastPostedAt = performance.now()
      heldBack = undefined
      this.postMessage(event, {
        type: "uploadProgress",
        requestId,
        total: progress.total,
        processed: progress.processed,
      })
    }
    return {
      report: (progress) => {
        if (closed) return
        const elapsed =
          lastPostedAt === undefined
            ? Infinity
            : performance.now() - lastPostedAt
        if (elapsed >= PROGRESS_INTERVAL_MS) {
          post(progress)
          return
        }
        heldBack = progress
        // Held back until the interval is up, not until the next chunk: the
        // node may stall right after it.
        trailing ??= setTimeout(() => {
          if (heldBack) post(heldBack)
        }, PROGRESS_INTERVAL_MS - elapsed)
      },
      flush: () => {
        if (heldBack) post(heldBack)
        clearTimeout(trailing)
        closed = true
      },
    }
  }

  /**
   * Announce that proxy is ready to receive messages
   * Broadcasts to parent with wildcard origin since we don't know parent origin yet
   */
  private announceReady(): void {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(
        { type: "proxyInitialized" },
        "*", // Wildcard since we don't know parent origin yet
      )
    }
  }

  /**
   * Get the stored postage batch ID
   */
  getPostageBatchId(): string | undefined {
    return this.drive?.batchId
  }

  /**
   * Get the stored signer key
   */
  getSignerKey(): string | undefined {
    return this.drive?.signerKey
  }

  /**
   * Initialize the Stamper for client-side signing
   * Uses UtilizationAwareStamper to track bucket usage
   */
  private async initializeStamper(
    drive: DriveWritePath,
    stampDepth: number,
    scratch: boolean,
  ): Promise<void> {
    const { signerKey, batchId } = drive
    // `loadAuthData` calls this off the reconcile queue, so a storage event's
    // `refreshStampFromStorage` can clear or rebind the stamp under any await
    // below (#804). Every rebind is a new `DriveWritePath`, a re-resolve of the
    // SAME stamp included — a storage event during the first init finds no
    // fingerprint yet and resolves again — so an init whose drive is no longer
    // the session's has been superseded, and leaves the session to the init
    // that superseded it.
    const superseded = (): boolean => this.drives.get(batchId) !== drive

    // Look up account info for utilization tracking
    const accountInfo = await this.lookupAccountForApp()
    if (superseded()) return
    if (!accountInfo) {
      console.warn("[Proxy] Cannot initialize stamper: account not found")
      return
    }

    // Initialize utilization cache if not already done
    if (!this.utilizationStore) {
      this.utilizationStore = new UtilizationStoreDB()
    }

    // Create utilization-aware stamper with owner and encryption key
    let stamper: UtilizationAwareStamper
    try {
      stamper = await UtilizationAwareStamper.create(
        signerKey,
        new BatchId(batchId),
        stampDepth,
        this.utilizationStore,
        accountInfo.owner,
        accountInfo.encryptionKey,
        undefined,
        { scratch },
      )
    } catch (error) {
      // Nothing to clear: the write path was dropped when the stamp was
      // resolved (`reconcileDrives`), and if this init has been superseded,
      // whatever stamper there is by now belongs to the newer one.
      console.error("[Proxy] Failed to create stamper:", error)
      return
    }
    if (superseded()) return

    // Build the write-path coordinator for this account+batch. It owns the
    // cross-tab write lock, the partition-lease lifecycle, and the stamp flush.
    // Lock-SOC routing on the stamper was auto-bound inside
    // `UtilizationAwareStamper.create`. For multi-device accounts the
    // coordinator eagerly pre-acquires a partition in the background
    // (`startLease`) so the first upload doesn't pay the acquire latency; a
    // concurrent first upload queues on the same write lock and then finds the
    // lease already held. Single-device accounts get a lock-only coordinator.
    // No await from here to `startLease`: the stamper is attached the moment
    // `create` returns, because a utilization delta that arrives while there
    // is no stamper is dropped, so one a peer broadcast after `create` read
    // the stored counters would end up in neither.
    const tuning = readPartitionTuningOverride()
    // The callbacks below outlive this narrowing, and the batch they name has
    // to be the one the coordinator serves, on both counts: its lease cache is
    // keyed on it, so a snapshot filed under a batch we have since moved off
    // hints at a lane nobody holds (#684), and a lease message naming that
    // batch answers nobody (#589). `batchId` is the capture from the top.
    const coordinator = new BatchWriteCoordinator({
      bee: this.nodeBee,
      batchId,
      stamper,
      deviceId: this.requireDeviceId(),
      knownDeviceIds: () =>
        this.knownDeviceIdsForAccount(accountInfo.accountId),
      // Pull the latest device registry before a fresh acquire so a peer that
      // signed in after we created the account is known (else we never read its
      // beacon and dual-acquire). Throttled + best-effort inside.
      refreshKnownDeviceIds: () =>
        this.refreshDeviceRegistryFromSwarm(
          accountInfo.accountId,
          accountInfo.encryptionKey,
        ),
      intentReadTimeoutMs: tuning?.readTimeoutMs,
      intentGuardWindowMs: tuning?.guardWindowMs,
      intentGuardPollMs: tuning?.guardPollMs,
      accountId: accountInfo.accountId,
      backupSigner: new PrivateKey(
        deriveSecretSync(
          uint8ArrayToHex(accountInfo.encryptionKey),
          BACKUP_KEY_LABEL,
        ),
      ),
      swarmEncryptionKey: accountInfo.encryptionKey,
      partitionCount: accountInfo.partitionCount,
      mode: "persistent",
      readLeaseCache: () => this.readLeaseCache(accountInfo.accountId, batchId),
      writeLeaseCache: (snap) =>
        this.writeLeaseCache(accountInfo.accountId, batchId, snap ?? null),
      // Bound to this drive, not read at call time: a coordinator torn down
      // mid-write still runs these, and must not flush, or sign with, the
      // drive the session holds by then (#862).
      flushStamperState: () => this.saveStamperStateIfNeeded(drive),
      getWorkerPool: (count) => drive.getOrCreateWorkerPool(count),
      onLeaseChange: () => this.emitConnectionInfoIfChanged(),
      // Each slot-wait poll round, ask live holders over the account bus to
      // yield their partition (docs/Account-Bus.md, bus-accelerated leases).
      // Fresh id per round: every holder derives the same rank order from it,
      // so exactly one answers (see `yieldRankDelayMs`), and a new round is a
      // new draw — a holder that was busy last time is not permanently first.
      onSlotWait: () =>
        this.bus.publish({
          type: "lease-request",
          accountId: accountInfo.accountId,
          batchId,
          fromDeviceId: this.requireDeviceId(),
          requestId: newLeaseRequestId(),
        }),
      // On first acquiring a partition, announce this device by publishing the
      // account snapshot (which includes ourselves in metadata.devices) to the
      // shared feed. Debounced + deferred so it runs OUTSIDE the acquiring write
      // lock (the publish re-enters the lock via the coordinator).
      //
      // Fold in any delta buffered while we had no lane FIRST, and
      // synchronously: the bind that just happened may have seeded the counters
      // from this tab's own in-memory state (the adopt fast path does), and the
      // publish below reads those counters.
      onLeaseAcquired: () => {
        this.applyPendingLaneUpdate(drive)
        this.schedulePublish("acquired")
      },
      // Every release — idle timer, a peer's request, teardown — wakes the
      // waiters' slot polls; the announcement is not each path's to remember.
      onLeaseReleased: (partition, requestId) => {
        this.bus.publish({
          type: "lease-released",
          accountId: accountInfo.accountId,
          batchId,
          partition,
          fromDeviceId: this.requireDeviceId(),
          requestId,
        })
      },
    })
    drive.attach(
      stamper,
      `${accountInfo.owner.toHex()}-${uint8ArrayToHex(accountInfo.encryptionKey)}`,
      coordinator,
    )
    coordinator.startLease()
  }

  /**
   * This device's identity, captured once. Lazily initialised here as a
   * fallback; the auth entry points set it eagerly. Reused for every lease
   * operation so acquire / refresh / validate never disagree about who we
   * are (disagreement reads as a false "reclaimed by another device").
   */
  /** Drop a pending roster-append retry (#920) and its backoff, so the next
   *  session on this proxy starts over at the base delay. */
  private clearRosterRetry(): void {
    if (this.rosterRetryTimer !== undefined) {
      clearTimeout(this.rosterRetryTimer)
      this.rosterRetryTimer = undefined
    }
    this.rosterRetryAttempt = 0
  }

  private requireDeviceId(): string {
    if (!this.deviceId) this.deviceId = getOrCreateDeviceId()
    return this.deviceId
  }

  private readLeaseCache(
    accountId: string,
    batchId: string,
  ): PartitionLeaseStateSnapshot | undefined {
    try {
      const raw = localStorage.getItem(leaseCacheStorageKey(accountId, batchId))
      return raw ? (JSON.parse(raw) as PartitionLeaseStateSnapshot) : undefined
    } catch {
      return undefined
    }
  }

  private writeLeaseCache(
    accountId: string,
    batchId: string,
    snap: PartitionLeaseStateSnapshot | null,
  ): void {
    const key = leaseCacheStorageKey(accountId, batchId)
    if (snap === null) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, JSON.stringify(snap))
    }
  }

  /**
   * Save stamper bucket state to IndexedDB
   * Utilization-aware stamper persists bucket state automatically
   */
  private async saveStamperState(drive: DriveWritePath): Promise<void> {
    const stamper = drive.stamper
    if (!stamper) {
      return
    }

    try {
      // Capture bucket updates BEFORE flush clears dirtyBuckets — and the lane
      // they belong to in the same breath. Reading the lane after the await
      // instead lets a teardown landing mid-flush (`unbindPartition` resets the
      // partition to undefined and the count to 1) relabel partition-p counters
      // as the legacy `{0, 1}` lane, which every momentarily-unbound same-batch
      // peer then folds — the exact resume-pointer skip the lane guard exists
      // to prevent.
      const buckets = stamper.getBucketUpdatesForBroadcast()
      const partition = stamper.currentPartition ?? 0
      const partitionCount = stamper.partitionCount

      await stamper.flush()

      // Broadcast the utilization update to peers with pre-captured buckets.
      // Local transports only: the counters are per-partition, and every peer
      // a remote transport reaches is a different device holding a different
      // lane, so a remote copy is dropped at the receive guard after paying for
      // encryption and a frame the signaling server's payload cap may refuse
      // outright (one entry per dirty bucket, up to NUM_BUCKETS of them).
      if (buckets.length > 0) {
        this.bus.publish(
          {
            type: "utilization-updated",
            batchId: drive.batchId,
            partition,
            partitionCount,
            buckets,
          },
          { localOnly: true },
        )
      }
    } catch (error) {
      console.error("[Proxy] Failed to save stamper state:", error)
    }
  }

  /**
   * Execute an upload operation against the right target for the current mode.
   * In subsidised mode (no usable user stamp) the gateway handles stamping, so
   * there is no local stamp state to protect and we run unlocked. In user-stamp
   * mode the write goes through the {@link BatchWriteCoordinator}, which takes
   * the cross-tab write lock, ensures a held partition, and flushes stamper
   * state; the proxy owns none of that.
   *
   * `targetOptions.counter`, when given, counts the chunks the write sends
   * (#932): the lease's own lock, intent and state-publish chunks go out
   * through the coordinator, not the target, and are not counted.
   *
   * A write that names its drive (`batchId`) goes to that drive's write path,
   * built on first use, and never falls back to the gateway: the app asked
   * for that drive (#862).
   *
   * `request`, when given, hears `requestQueued` while the write waits for
   * its drive, which another write may hold for as long as a streaming upload
   * runs, or for a partition slot, and `requestStarted` once the wait is over:
   * its caller's timeout counts none of that wait, and all of the rest, setup
   * included. A write that gets its drive at once hears neither.
   */
  private async withModeAwareWriteLock<T>(
    targetOptions:
      | {
          useWorkers?: boolean
          workerCount?: number
          counter?: ChunkCounter
          signal?: AbortSignal
        }
      | undefined,
    uncounted: (target: UploadTarget) => Promise<T>,
    batchId?: string,
    request?: WriteRequest,
  ): Promise<T> {
    // Every chunk the write sends lands on the request's counter and
    // stops with its signal.
    const { counter, signal } = targetOptions ?? {}
    if (signal?.aborted) throw abortedError(signal)
    const operation = (target: UploadTarget) =>
      uncounted({ ...target, counter, signal })
    if (this.writesSubsidised(batchId)) {
      return operation({
        mode: "subsidised",
        gatewayUrl: this.subsidisedGatewayUrl!,
      })
    }
    const queue = this.keepAliveWhileQueued(request)
    try {
      const coordinator = await this.coordinatorFor(batchId)
      return await coordinator.withWrite(operation, {
        ...targetOptions,
        onWait: queue.onWait,
      })
    } finally {
      queue.stop()
    }
  }

  /**
   * The coordinator a user-stamp write goes through: the named drive's, its
   * write path built on first use, or the primary's.
   */
  private async coordinatorFor(
    batchId: string | undefined,
  ): Promise<BatchWriteCoordinator> {
    if (batchId !== undefined) {
      const drive = await this.writePathFor(batchId)
      this.refuseDrive(drive)
      if (!drive.coordinator) {
        throw new SwarmIdError(
          "upload-unavailable",
          "That drive's write path did not build.",
          { reason: "stamper-failed" },
        )
      }
      return drive.coordinator
    }
    const coordinator = this.drive?.coordinator
    if (!coordinator) {
      throw new SwarmIdError(
        "not-authenticated",
        "Stamper not initialized. Please login first.",
      )
    }
    return coordinator
  }

  /**
   * The `onWait` a write's coordinator calls around each of its waits. Once
   * a wait has lasted {@link REQUEST_QUEUED_ANNOUNCE_DELAY_MS} it says
   * `requestQueued`, then on a heartbeat, and `requestStarted` as the wait
   * ends: the client's timeout then resumes where it stopped. A shorter wait
   * says neither, so a lone write costs no messages. `stop` ends it for
   * good, and an `onWait` after it, from a slot-wait the write left behind,
   * is ignored.
   */
  private keepAliveWhileQueued(request: WriteRequest | undefined): {
    onWait: ((waiting: boolean) => void) | undefined
    stop: () => void
  } {
    if (!request) return { onWait: undefined, stop: () => {} }
    const { event, message } = request
    const say = (type: "requestQueued" | "requestStarted") =>
      this.postMessage(event, { type, requestId: message.requestId })
    let stopped = false
    let saidQueued = false
    let announce: ReturnType<typeof setTimeout> | undefined
    let heartbeat: ReturnType<typeof setInterval> | undefined
    const sayQueued = () => {
      saidQueued = true
      say("requestQueued")
    }
    const clearTimers = () => {
      clearTimeout(announce)
      clearInterval(heartbeat)
      announce = undefined
      heartbeat = undefined
    }
    return {
      onWait: (waiting) => {
        if (stopped) return
        if (waiting) {
          announce ??= setTimeout(() => {
            sayQueued()
            heartbeat = setInterval(sayQueued, REQUEST_QUEUED_INTERVAL_MS)
          }, REQUEST_QUEUED_ANNOUNCE_DELAY_MS)
          return
        }
        clearTimers()
        if (saidQueued) say("requestStarted")
        saidQueued = false
      },
      stop: () => {
        stopped = true
        clearTimers()
      },
    }
  }

  /**
   * Whether a write to `batchId` goes to the subsidised gateway, which stamps
   * the chunks itself: a write that names no drive, while the session writes
   * through the gateway (`isSubsidisedModeActive`).
   */
  private writesSubsidised(batchId: string | undefined): boolean {
    return batchId === undefined && this.isSubsidisedModeActive()
  }

  /**
   * Refuse what Bee's chunk stream cannot honour, first thing in an upload
   * handler. A gateway takes no stream, so it is refused only where the write
   * goes to a stamper.
   */
  private refuseStreamConflicts(
    useWebSocket: boolean | undefined,
    options: UploadDataMessage["options"],
  ): void {
    if (useWebSocket && !this.writesSubsidised(options?.batchID)) {
      refuseChunkStreamConflicts(options)
    }
  }

  /**
   * {@link withModeAwareWriteLock} for a write that reports its cost (#932).
   * The counter is made here and returned with the result, so a handler has
   * no counter it could forget to wire and then report as zero. The request
   * is required for the same reason: a write must not outlive its abort, and
   * its caller must hear that it is still queued.
   */
  private withCountedWrite<T>(
    request: WriteRequest & {
      useWorkers?: boolean
      workerCount?: number
    },
    operation: (target: UploadTarget) => Promise<T>,
    batchId?: string,
  ): Promise<{ result: T; stampedChunks: number }> {
    return this.withCountedWriteSessions(
      request,
      (session) => session(operation),
      batchId,
    )
  }

  /**
   * {@link withCountedWrite} for a write that may take its drive's lock more
   * than once: `operation` runs each step in a session of its own, each
   * queued, announced and committed as one write is. One counter, one abort
   * signal for them all, and a session asked for after the abort fails
   * without waiting for the lock.
   */
  private async withCountedWriteSessions<T>(
    request: WriteRequest & {
      useWorkers?: boolean
      workerCount?: number
    },
    operation: (session: WriteSession) => Promise<T>,
    batchId?: string,
  ): Promise<{ result: T; stampedChunks: number }> {
    const { event, message, ...pool } = request
    const counter: ChunkCounter = { chunks: 0 }
    const session: WriteSession = (work) =>
      this.withModeAwareWriteLock(
        { ...pool, counter, signal: message.requestOptions.signal },
        work,
        batchId,
        { event, message },
      )
    const result = await operation(session)
    return { result, stampedChunks: counter.chunks }
  }

  /**
   * Save the drive's stamper state unless its writes go to the gateway: a
   * refused drive with a gateway configured has no local stamp state to
   * persist.
   */
  private async saveStamperStateIfNeeded(drive: DriveWritePath): Promise<void> {
    if (this.subsidisedGatewayUrl && this.refusalOf(drive)) return
    await this.saveStamperState(drive)
  }

  /**
   * Setup message listener for parent and popup messages
   */
  private setupMessageListener(): void {
    window.addEventListener("message", async (event: MessageEvent) => {
      const { type } = event.data

      // Handle parent identification (must come first). Only the embedding
      // parent window may identify itself — any co-embedded iframe can obtain
      // our WindowProxy and race the real parent otherwise (#410).
      if (type === "parentIdentify") {
        if (event.source !== window.parent) {
          console.warn("[Proxy] Rejected parentIdentify from non-parent window")
          return
        }
        const result = ParentIdentifyMessageSchema.safeParse(event.data)
        if (!result.success) {
          console.warn("[Proxy] Invalid parentIdentify message:", result.error)
          return
        }
        try {
          await this.handleParentIdentify(result.data, event)
        } catch (error) {
          // Without this the parent never hears back and its initialize()
          // hangs until the initialization timeout.
          console.error("[Proxy] Initialization failed:", error)
          this.postMessage(event, {
            type: "initError",
            error:
              error instanceof Error ? error.message : "Initialization failed",
          })
        }
        return
      }

      // All other messages require parent to be identified first
      if (!this.parentIdentified) {
        console.warn("[Proxy] Ignoring message - parent not identified yet")
        return
      }

      // Handle same-origin popup messages (storage partitioning postMessage fallback)
      if (
        event.origin === window.location.origin &&
        (type === "setSecret" || type === "grantUpdated")
      ) {
        const popupResult = PopupToIframeMessageSchema.safeParse(event.data)
        if (!popupResult.success) {
          // Say what actually happened. Falling through from here reaches the
          // parent-origin check below, which rejects this message as coming
          // from an "unauthorized origin" — it came from the right one and
          // failed the schema (#587). A refused handover is the ordinary way a version-skewed
          // identity deployment fails, and it must not read as an origin bug.
          console.warn(`[Proxy] Invalid ${type} payload:`, popupResult.error)
          if (type === "setSecret") this.endRefusedConnect()
          return
        }
        await this.handlePopupMessage(popupResult.data, event.source)
        return
      }

      // Validate origin - only accept messages from parent
      if (event.origin !== this.parentOrigin) {
        console.warn(
          "[Proxy] Rejected message from unauthorized origin:",
          event.origin,
        )
        return
      }

      let message: ParentToIframeMessage
      try {
        message = ParentToIframeMessageSchema.parse(event.data)
      } catch (error) {
        console.warn("[Proxy] Invalid parent message:", error)
        return
      }

      if (message.type === "abortRequest") {
        this.inFlightRequests.get(message.requestId)?.abort()
        return
      }
      if (message.type === "uploadSourcePiece") {
        this.receiveUploadPiece(message.requestId, message.index, message.data)
        return
      }
      if (message.type === "downloadStreamPull") {
        this.downloadPulls.get(message.requestId)?.push(undefined)
        return
      }

      const controller = new AbortController()
      this.inFlightRequests.set(message.requestId, controller)
      // Laid onto `requestOptions` here, past the schema, because that is what
      // every handler already hands to Bee and to the upload code.
      const abortable = {
        ...message,
        requestOptions: {
          ...(message as { requestOptions?: RequestOptions }).requestOptions,
          signal: controller.signal,
        },
      } as Abortable<ParentToIframeMessage>

      try {
        await this.handleParentMessage(abortable, event)
      } catch (error) {
        if (!controller.signal.aborted) {
          console.error("[Proxy] Error handling parent message:", error)
        }
        this.sendErrorToParent(event, message.requestId, error, "Unknown error")
      } finally {
        // A pull nobody will read settles at once rather than at its deadline.
        this.uploadSources.get(message.requestId)?.inbox.close()
        this.inFlightRequests.delete(message.requestId)
        this.uploadSources.delete(message.requestId)
        this.downloadPulls.delete(message.requestId)
      }
    })
  }

  /**
   * Handle parent identification
   */
  private async handleParentIdentify(
    message: ParentIdentifyMessage,
    event: MessageEvent,
  ): Promise<void> {
    // Prevent parent from changing after first identification
    if (this.parentIdentified) {
      console.error("[Proxy] Parent already identified! Ignoring duplicate.")
      return
    }

    const parentPopupMode = message.popupMode
    const parentMetadata = message.metadata
    const parentButtonConfig = message.buttonConfig

    // Trust event.origin - this is browser-enforced and cannot be spoofed
    this.parentOrigin = event.origin
    this.parentIdentified = true
    // Store reference to parent window for later postMessage calls
    if (event.source) {
      this.parentWindow = event.source as WindowProxy
    }

    // Use parent's popup mode if provided
    if (parentPopupMode) {
      this.popupMode = parentPopupMode
    }

    // Store metadata from parent
    if (parentMetadata) {
      this.appMetadata = parentMetadata
    }
    this.permissionsRequest = message.permissions

    // Store button config from parent
    if (parentButtonConfig) {
      this.buttonConfig = parentButtonConfig
    }

    // Store subsidised gateway URL from parent
    const parentSubsidisedGatewayUrl = message.subsidisedGatewayUrl
    if (parentSubsidisedGatewayUrl) {
      this.subsidisedGatewayUrl = parentSubsidisedGatewayUrl
    }

    // Override: disable subsidised gateway when using custom Bee API URL
    if (this.beeApiUrl !== DEFAULT_BEE_NODE_URL && this.subsidisedGatewayUrl) {
      this.subsidisedGatewayUrl = undefined
    }

    // Load existing secret if available
    await this.loadAuthData()

    // Acknowledge receipt
    this.postMessage(event, {
      type: "proxyReady",
      authenticated: this.authenticated,
      parentOrigin: this.parentOrigin,
      // Which auth transport can reach this iframe (#613). Read here rather
      // than at construction because the parent is only known now, and the
      // client needs it before its first `connect()` — an await between the
      // user's click and `window.open` is what loses the gesture.
      storageShared: isStorageShared(),
    })

    // Send the initial ConnectionInfo snapshot. The client awaits this before
    // resolving `initialize()`, so `client.connectionInfo` is populated by then.
    this.emitConnectionInfoIfChanged()
  }

  /**
   * Handle messages from parent window
   */
  private async handleParentMessage(
    message: Abortable<ParentToIframeMessage>,
    event: MessageEvent,
  ): Promise<void> {
    switch (message.type) {
      case "parentIdentify":
      case "abortRequest":
      case "uploadSourcePiece":
      case "downloadStreamPull":
        // Already handled above
        break

      case "checkAuth":
        this.handleCheckAuth(message, event)
        break

      case "disconnect":
        this.handleDisconnect(message, event)
        break

      case "uploadData":
        await this.handleUploadData(message, event)
        break

      case "downloadData":
        await this.handleDownloadData(message, event)
        break

      case "downloadDataStream":
        await this.handleDownloadDataStream(message, event)
        break

      case "deriveAppSecret":
        await this.handleDeriveAppSecret(message, event)
        break

      case "uploadFile":
        await this.handleUploadFile(message, event)
        break

      case "downloadFile":
        await this.handleDownloadFile(message, event)
        break

      case "downloadFileStream":
        await this.handleDownloadFileStream(message, event)
        break

      case "uploadFiles":
        await this.handleUploadFiles(message, event)
        break

      case "listFiles":
        await this.handleListFiles(message, event)
        break

      case "uploadChunk":
        await this.handleUploadChunk(message, event)
        break

      case "downloadChunk":
        await this.handleDownloadChunk(message, event)
        break

      case "isConnected":
        await this.handleIsConnected(message, event)
        break

      case "getNodeInfo":
        await this.handleGetNodeInfo(message, event)
        break

      case "gsocMine":
        this.handleGsocMine(message, event)
        break

      case "gsocSend":
        await this.handleGsocSend(message, event)
        break
      case "socUpload":
        await this.handleSocUpload(message, event)
        break
      case "socRawUpload":
        await this.handleSocRawUpload(message, event)
        break
      case "socDownload":
        await this.handleSocDownload(message, event)
        break
      case "socRawDownload":
        await this.handleSocRawDownload(message, event)
        break
      case "socGetOwner":
        await this.handleSocGetOwner(message, event)
        break
      case "epochFeedDownloadReference":
        await this.handleEpochFeedDownloadReference(message, event)
        break
      case "epochFeedUploadReference":
        await this.handleEpochFeedUploadReference(message, event)
        break
      case "feedGetOwner":
        await this.handleFeedGetOwner(message, event)
        break
      case "seqFeedGetOwner":
        await this.handleSequentialFeedGetOwner(message, event)
        break
      case "seqFeedDownloadPayload":
        await this.handleSequentialFeedDownloadPayload(message, event)
        break
      case "seqFeedDownloadRawPayload":
        await this.handleSequentialFeedDownloadRawPayload(message, event)
        break
      case "seqFeedDownloadReference":
        await this.handleSequentialFeedDownloadReference(message, event)
        break
      case "seqFeedUploadPayload":
        await this.handleSequentialFeedUploadPayload(message, event)
        break
      case "seqFeedUploadRawPayload":
        await this.handleSequentialFeedUploadRawPayload(message, event)
        break
      case "seqFeedUploadReference":
        await this.handleSequentialFeedUploadReference(message, event)
        break

      case "actUploadData":
        await this.handleActUploadData(message, event)
        break

      case "actDownloadData":
        await this.handleActDownloadData(message, event)
        break

      case "actDownloadDataStream":
        await this.handleActDownloadDataStream(message, event)
        break

      case "actAddGrantees":
        await this.handleActAddGrantees(message, event)
        break

      case "actRevokeGrantees":
        await this.handleActRevokeGrantees(message, event)
        break

      case "actGetGrantees":
        await this.handleActGetGrantees(message, event)
        break

      case "getPostageBatch":
        await this.handleGetPostageBatch(message, event)
        break

      case "getDrives":
        await this.handleGetDrives(message, event)
        break
      case "getPermissions":
        this.handleGetPermissions(message, event)
        break
      case "fitProbability":
        await this.handleFitProbability(message, event)
        break
      case "getDriveCapacity":
        await this.handleGetDriveCapacity(message, event)
        break

      case "createFeedManifest":
        await this.handleCreateFeedManifest(message, event)
        break

      case "connect":
        this.handleConnect(message, event)
        break

      case "requestPermissions":
        await this.handleRequestPermissions(message, event)
        break

      default:
        // TypeScript should ensure this is never reached
        const exhaustiveCheck: never = message
        console.warn("[Proxy] Unhandled message type:", exhaustiveCheck)
    }
  }

  /**
   * Load authentication data from shared storage (ConnectedApp records).
   */
  private async loadAuthData(): Promise<void> {
    if (!this.parentOrigin) {
      this.authLoading = false
      return
    }

    const sharedData = this.lookupAppSecretFromSharedStorage()

    if (sharedData) {
      this.appSecret = sharedData.secret
      this.authenticated = true
      this.authLoading = false
      this.showAuthButton()
      this.joinAccountBus()

      // Look up postage stamp from shared storage based on connected identity
      await this.rebuildDrives()
      return
    }

    // No shared storage to read: either nobody has connected, or this iframe is
    // partitioned. A session kept from a previous load answers that (#635) —
    // the same 30-day deadline the unpartitioned branch above enforces out of
    // shared storage, enforced here out of this partition's own.
    const session = this.readPartitionSession()
    if (session) {
      await this.restorePartitionSession(session)
      return
    }

    this.authLoading = false
    this.showAuthButton()
  }

  /**
   * Bring a stored session back up, exactly as the popup handover does.
   *
   * Through the same `hydratePartitionAccount`, so there is one function that
   * builds a partitioned session rather than two that drift.
   *
   * The deadline cannot see a revoke made while the tab was closed, so the
   * session comes up at once and
   * is checked against the account's own Swarm state in the background
   * (`verifyRestoredSession`), which is the posture the unpartitioned path
   * already has: trust local storage first, learn of a remote revoke after.
   */
  private async restorePartitionSession(
    session: PartitionSession,
  ): Promise<void> {
    const { data } = session
    this.appSecret = data.secret
    this.authenticated = true
    this.storagePartitioned = true
    this.authLoading = false
    this.deviceId = getOrCreateDeviceId()

    // The handover's own record of when this connection began. A reload is not
    // a connection, so the restored view keeps it rather than stamping a fresh
    // one — see `hydratePartitionAccount`.
    const connectedAt = data.account.connectedApps.find(
      (app) => app.appUrl === this.parentOrigin,
    )?.lastConnectedAt

    await this.hydratePartitionAccount(
      data.account,
      data.secret,
      data.networkSettings,
      // A record with no entry for this origin has no connection to date; the
      // session is nonsense either way, and nothing downstream can be poisoned
      // by a clock invented for an entry that does not exist.
      connectedAt ?? Date.now(),
    )

    this.showAuthButton()
    this.emitConnectionInfoIfChanged()
    // Deliberately the raw value, `undefined` included: a missing instant is
    // not evidence that we connected after a disconnect, and the check reads it
    // as 0 for exactly that reason.
    void this.verifyRestoredSession(connectedAt)
  }

  /**
   * Read the account's PUBLISHED state once, on restore, and end the session if
   * this origin's connection has ended since. A check, not a fold — the view
   * keeps what was handed over, and any other change (a rotated signer key, a
   * moved default stamp) is adopted from the bus at the next live overlap (#635).
   *
   * Ended means what it means everywhere else: a `revokedAt` (Remove) or a
   * `disconnectedAt` (Disconnect) newer than the connection this session came
   * from. Both buttons state the end on the entry — the bus strips
   * `appSecret`/`connectedUntil`, so the entry is the only place it can be
   * said — and testing only the Remove marker let a Disconnect made while the
   * tab was closed come back still connected and still able to upload, for the
   * rest of the session's 30 days (#667). The comparison is `connectedAt`, the
   * same guard `restoreLocalSessionFields` uses live: an end older than our
   * connection was answered by that connection. A missing entry is not an
   * end either: entries are tombstoned, never deleted, so the published state
   * simply never saw this connection — which an expired drive guarantees,
   * since the identity site then cannot publish it (#1148).
   *
   * Background, and deliberately fail-open: a gateway that cannot be reached is
   * not evidence of a revoke, and refusing the session for it would make every
   * offline load a logout. An account that has never published has nothing to
   * read either (`foldAccountFromSwarm` returns undefined), so its closed-tab
   * revoke also waits for a live overlap. Both holes are in
   * `docs/Account-Bus.md`'s Known gaps.
   */
  private async verifyRestoredSession(
    connectedAt: number | undefined,
  ): Promise<void> {
    const account = this.partitionAccount
    if (!account) return
    try {
      const folded = await foldAccountFromSwarm({
        bee: this.bee,
        derivationKey: account.derivationKey,
        accountId: account.id.toHex(),
      })
      if (!folded) return
      const app = folded.account.connectedApps.find(
        (entry) => entry.appUrl === this.parentOrigin,
      )
      // `connectedUntil` is deliberately not read: the published form is
      // `portableConnectedApp`, which strips it along with `appSecret` — the
      // deadline belongs to the context that issued it, and this session's copy
      // is the record's own, already enforced on read.
      //
      // A missing `connectedAt` is not evidence that we connected after the
      // disconnect, so it reads as 0 and the disconnect stands. That is not the
      // offline case the fail-open below protects: the answer arrived.
      //
      // A missing entry says nothing, and a removal is compared on its clock
      // like a disconnect: a reconnect clears the tombstone, so only a
      // published state lagging behind still shows an older one.
      if (app === undefined) return
      const since = connectedAt ?? 0
      const ended =
        (app.revokedAt !== undefined && app.revokedAt > since) ||
        (app.disconnectedAt !== undefined && app.disconnectedAt > since)
      if (!ended) return
      console.info(
        "[Proxy] The restored session was ended while this page was closed",
      )
      this.clearAuthData(false)
      this.emitConnectionInfoIfChanged()
    } catch (error) {
      // Fail open, as above — an unreachable gateway says nothing. The routine
      // inconclusive read logs its message alone: the error object prints its
      // whole stack, which reads as a crash (#911). Anything else is not
      // routine, and keeps the object so the stack says where.
      if (error instanceof RosterScanInconclusiveError) {
        console.warn(
          "[Proxy] Could not verify the restored session, keeping it:",
          error.message,
        )
      } else {
        console.warn("[Proxy] Could not verify the restored session:", error)
      }
    }
  }

  /**
   * The connected app's drives, from shared storage or the partitioned
   * session's account view: its primary (`resolveStampForApp`), and every
   * live drive its grant names — the ones it may write to (#862).
   */
  private lookupDrivesForApp(): {
    primary: PostageStamp | undefined
    granted: PostageStamp[]
    appStorage?: boolean
  } {
    const none = { primary: undefined, granted: [] }
    if (!this.parentOrigin) return none
    try {
      const connection = this.findConnectionForParent()
      if (!connection) return none
      const { account, app } = connection

      // The app's primary drive (#862): the account default for no grant or
      // `"all"`, the first granted regular drive for a list. Never a drive the
      // app was not granted.
      return {
        primary: resolveStampForApp(app, account, account.postageStamps),
        granted: stampsReachableByApp(
          app,
          account,
          account.postageStamps,
        ).filter((stamp) => !stamp.deletedAt),
        appStorage: app.appStorage,
      }
    } catch (error) {
      console.error("[Proxy] Error looking up postage stamps:", error)
      return none
    }
  }

  /**
   * Look up the account for the currently connected app's identity
   * by reading from shared localStorage stores.
   *
   * @returns Account info with owner address and encryption key, or undefined if not found
   */
  private async lookupAccountForApp(): Promise<
    | {
        owner: EthAddress
        encryptionKey: Uint8Array
        accountId: string
        partitionCount: number
      }
    | undefined
  > {
    if (!this.parentOrigin) {
      return undefined
    }

    try {
      const connection = this.findConnectionForParent()
      if (!connection) {
        return undefined
      }
      const { account } = connection

      // Derive swarm encryption key from stored derivation key
      const swarmEncryptionKey = await deriveSwarmEncryptionKey(
        account.derivationKey,
      )

      return {
        owner: account.id,
        encryptionKey: hexToUint8Array(swarmEncryptionKey),
        accountId: account.id.toHex(),
        partitionCount: account.partitionCount ?? 1,
      }
    } catch (error) {
      console.error("[Proxy] Error looking up account:", error)
      return undefined
    }
  }

  /**
   * The partition rival set for `accountId`: every device heard live on the
   * account bus, plus the recently signed-in devices of the stored registry
   * (read fresh, so the intent round reflects a device that announced after
   * the coordinator was built).
   *
   * The bus half is the liveness signal — a peer beating in the room is alive
   * by construction, whether or not its roster append ever landed. The
   * registry half is the bootstrap for contexts with no bus (no signaling
   * server configured) and for a device that just signed in and has not
   * beaten yet; it is bounded to `KNOWN_DEVICE_MAX_AGE_MS` because removed
   * (tombstoned) devices won't write, and long-dead ghosts (the device list is
   * append-only) would each add an absent intent read to every acquire — on a
   * flaky gateway that can push a single acquire past its timeout, so a live
   * device can't claim even a FREE partition. A genuinely-live holder this
   * prune drops is still caught by the deviceId-independent occupancy beacon.
   *
   * On any storage error the bus half alone is returned — the lease then falls
   * back to the guard+TTL acquire path against whoever is live.
   */
  private knownDeviceIdsForAccount(accountId: string): string[] {
    const now = Date.now()
    const live =
      this.busBoundAccountId === accountId
        ? this.presence.liveDeviceIds(now)
        : []
    try {
      const account =
        this.partitionAccount?.id.toHex() === accountId
          ? this.partitionAccount
          : createAccountsStorageManager()
              .load()
              .find((a) => a.id.toHex() === accountId)
      if (!account || isSignedOutAccount(account)) return live
      return [
        ...new Set([
          ...activeDeviceIds(account.devices, now, KNOWN_DEVICE_MAX_AGE_MS),
          ...live,
        ]),
      ]
    } catch {
      return live
    }
  }

  private lastDeviceRegistryRefreshAt = 0

  /**
   * Pull the latest account snapshot from the shared feed and union its
   * `metadata.devices` into the locally-stored account, so `knownDeviceIds`
   * reflects a peer that signed in AFTER this device created the account (else
   * the claimer never reads the peer's beacon and they dual-acquire). Throttled
   * (the slot-wait loop re-acquires) and best-effort — on any failure the
   * current registry is used as-is.
   */
  private async refreshDeviceRegistryFromSwarm(
    accountId: string,
    encryptionKey: Uint8Array,
  ): Promise<void> {
    const nowMs = Date.now()
    if (
      nowMs - this.lastDeviceRegistryRefreshAt <
      DEVICE_REGISTRY_REFRESH_THROTTLE_MS
    ) {
      return
    }
    this.lastDeviceRegistryRefreshAt = nowMs
    try {
      // A partitioned session cannot see shared storage — the hydrated account
      // view is both the source and the destination there. Without this branch
      // the load below returns nothing and the refresh silently no-ops, leaving
      // a Safari writer's rival set frozen at whatever the connect popup handed
      // over: the intent round never sees a peer that signs in later, and the
      // idle-yield (gated on a known rival) never fires. Mirrors the same
      // branch in `knownDeviceIdsForAccount`.
      const partitioned = this.partitionAccount?.id.toHex() === accountId
      const manager = partitioned ? undefined : createAccountsStorageManager()
      const accounts = manager?.load() ?? []
      const account = partitioned
        ? this.partitionAccount
        : accounts.find((a) => a.id.toHex() === accountId)
      if (!account || isSignedOutAccount(account)) return

      // Feed owner = backup signer (derived from the swarm encryption key).
      // Phase 3a: discovery is the append-only device roster, not a shared doc.
      const backupKey = new PrivateKey(
        await deriveSecret(uint8ArrayToHex(encryptionKey), BACKUP_KEY_LABEL),
      )
      const owner = backupKey.publicKey().address()
      const rosterDevices = await readRoster({
        bee: this.nodeBee,
        accountId: account.id.toHex(),
        owner,
      })
      if (rosterDevices.length === 0) return

      const mergedDevices = mergeDevices(
        mergeDevicesList(account.devices, rosterDevices),
        this.requireDeviceId(),
        this.announcedDeviceName(),
      )
      // Persist when anything the rival set reads actually moved — a peer
      // appearing, a refreshed sign-in, a tombstone — including the timestamp-only
      // merges `activeDeviceIds` prunes on (#586). A poll does not stamp our own entry (#652), so
      // a quiet round compares equal and causes no cross-tab storage-event churn.
      if (
        deviceRegistryChanged(
          account.devices,
          mergedDevices,
          this.requireDeviceId(),
        )
      ) {
        if (partitioned) {
          // In-memory only, like the rest of the hydrated view: the stored
          // schema requires a vault. Not worth persisting either — the roster
          // is re-read from Swarm on the next load anyway.
          this.partitionAccount = { ...account, devices: mergedDevices }
        } else {
          manager!.save(
            accounts.map((a) =>
              a.id.toHex() === accountId ? { ...a, devices: mergedDevices } : a,
            ),
          )
        }
      }
    } catch (error) {
      console.warn(
        "[Proxy] Device-registry refresh failed (using current registry):",
        error,
      )
    }
  }

  /**
   * Assemble the current account-state snapshot for the connected app's
   * account. Needs no feed signing key, so it stays separate from
   * `buildAccountStateSnapshotForPublish` below — reusing that one would cost
   * two key derivations to send a bus message.
   *
   * `requireDefaultStamp` is the FEED path's precondition, not the snapshot's:
   * that write is paid for by the default stamp, while a bus message costs
   * nothing to send and `metadata.defaultPostageStampBatchID` is optional on
   * the wire. An account with no drives is a supported connected state, and
   * gating the delta on a stamp is how such an account's revokes never reach
   * its partitioned sessions at all.
   */
  private buildAccountStateSnapshot(options: {
    requireDefaultStamp: boolean
    includeEndedConnection: boolean
  }): AccountStateSnapshot | undefined {
    if (!this.parentOrigin) return undefined
    const connection = this.findConnectionForParent({
      includeEnded: options.includeEndedConnection,
    })
    if (!connection) return undefined
    const { account } = connection

    if (options.requireDefaultStamp && !account.defaultPostageStampBatchID) {
      return undefined
    }

    return accountToStateSnapshot(account, account.id.toHex(), Date.now())
  }

  /**
   * Announce this session's account state to the account's other live contexts
   * (docs/Account-Bus.md, `account-delta`). Unlike the feed write below it
   * needs no partition and no lock — it is a message, not a write — so a
   * read-only session still relays what it can see to peers that cannot.
   *
   * `ofEndedConnection` reports a session that has just ENDED (the revoke a
   * storage event revealed), where the entry the snapshot is resolved from is
   * by definition no longer a valid connection.
   */
  private publishAccountDelta(options?: { ofEndedConnection: boolean }): void {
    const snapshot = this.buildAccountStateSnapshot({
      requireDefaultStamp: false,
      includeEndedConnection: options?.ofEndedConnection === true,
    })
    if (!snapshot) return
    // Same guard the feed write below carries, for the same reason and one
    // channel earlier: a debounced publish can fire mid account switch, after
    // the new account resolved but before `ensureAccountBusTransports` has
    // detached the old room — and these transports encrypt with the key they
    // were built with. Publishing then hands account B's snapshot, stamp signer
    // keys included, to account A's peers.
    if (
      this.busBoundAccountId !== undefined &&
      snapshot.accountId !== this.busBoundAccountId
    ) {
      console.warn(
        `[Proxy] Account changed since the bus room was joined (snapshot ${snapshot.accountId} vs bus room ${this.busBoundAccountId}); skipping delta.`,
      )
      return
    }
    this.bus.publish({
      type: "account-delta",
      snapshot: accountDeltaFromSnapshot(snapshot),
    })
  }

  /**
   * Assemble the current account-state snapshot for the connected app's account
   * from shared localStorage (the same shape `sync-account` builds from its DI
   * stores). Returns the snapshot plus the feed signing key + owner. Undefined
   * when storage is partitioned or the account/stamp can't be resolved.
   */
  private async buildAccountStateSnapshotForPublish(): Promise<
    | {
        snapshot: AccountStateSnapshot
        encryptionKey: string
        accountKey: PrivateKey
        owner: EthAddress
      }
    | undefined
  > {
    if (!this.parentOrigin) {
      return undefined
    }
    try {
      const connection = this.findConnectionForParent()
      if (!connection) return undefined
      const snapshot = this.buildAccountStateSnapshot({
        requireDefaultStamp: true,
        includeEndedConnection: false,
      })
      if (!snapshot) return undefined

      const encryptionKey = await deriveSwarmEncryptionKey(
        connection.account.derivationKey,
      )
      const accountKey = new PrivateKey(
        await deriveSecret(encryptionKey, BACKUP_KEY_LABEL),
      )
      const owner = accountKey.publicKey().address()

      return { snapshot, encryptionKey, accountKey, owner }
    } catch (error) {
      console.error("[Proxy] Failed to assemble account-state snapshot:", error)
      return undefined
    }
  }

  /**
   * Schedule a debounced account-state publish. Safe to call from inside the
   * coordinator's lease callbacks: it only arms a timer, so the actual publish
   * runs later, outside any held write lock.
   *
   * A coordinator is NOT a precondition — only the feed half of the publish
   * needs one, and `runAccountStatePublish` checks for it there, after the bus
   * delta has gone out.
   */
  private schedulePublish(reason: "acquired" | "change"): void {
    // "change" dominates: if a real delta is pending in this debounce window,
    // don't let a coalesced "acquired" downgrade it to the announce-gated path.
    if (this.publishReason !== "change") this.publishReason = reason
    // Not `cancelScheduledPublish`: a reschedule keeps the pending reason.
    if (this.publishTimer !== undefined) clearTimeout(this.publishTimer)
    this.publishTimer = setTimeout(() => {
      this.publishTimer = undefined
      const effectiveReason = this.publishReason ?? "acquired"
      this.publishReason = undefined
      void this.runAccountStatePublish(effectiveReason)
    }, PUBLISH_DEBOUNCE_MS)
  }

  /**
   * Drop a scheduled publish, its reason with it, or the next session's first
   * announce would run as this session's change.
   */
  private cancelScheduledPublish(): void {
    if (this.publishTimer !== undefined) {
      clearTimeout(this.publishTimer)
      this.publishTimer = undefined
    }
    this.publishReason = undefined
  }

  /**
   * Publish the account snapshot: to the account's live peers over the bus,
   * and to the shared feed via the coordinator (same write lock + held
   * partition). The feed write needs a partition; the bus message does not, so
   * it goes out first and a read-only session still relays to peers that
   * cannot see storage at all. Single-device accounts' feeds are published by
   * the SwarmID UI. Re-arms if a publish is already in flight so the latest
   * state still lands.
   */
  private async runAccountStatePublish(
    reason: "acquired" | "change",
  ): Promise<void> {
    // The in-flight guard runs before the delta publish below: a message needs
    // no lease, but a re-entrant call while a publish is in flight re-arms the
    // timer instead of sending the delta a second time for one change.
    if (this.publishInFlight) {
      this.schedulePublish(reason)
      return
    }
    if (reason === "change") this.publishAccountDelta()
    const coordinator = this.drive?.coordinator
    if (!coordinator || coordinator.currentPartition === undefined) return
    this.publishInFlight = true
    try {
      const assembled = await this.buildAccountStateSnapshotForPublish()
      if (!assembled) return
      // Snapshot assembly awaits (crypto + storage reads); a disconnect /
      // sign-out / re-auth may have torn down or replaced the coordinator in
      // the meantime. Bail rather than write through a stale instance. (The
      // coordinator also self-guards against re-acquire when disposed; this
      // just avoids the needless lock round-trip.)
      if (this.drive?.coordinator !== coordinator) return
      const { snapshot, encryptionKey, accountKey, owner } = assembled

      // The snapshot is assembled from the most recent connection for this
      // origin; if the connected account changed since the coordinator was
      // built, publishing would pair account B's feed (key derived from the
      // snapshot) with account A's batch and partition lease. Skip — the
      // re-initialised coordinator for the new account publishes its own state.
      if (snapshot.accountId !== coordinator.accountId) {
        console.warn(
          `[Proxy] Account changed during publish scheduling (snapshot ${snapshot.accountId} vs coordinator ${coordinator.accountId}); skipping publish.`,
        )
        return
      }

      // Announce-once: a publish triggered purely by acquiring the lease (e.g.
      // every page reload) has nothing new once this device is already in the
      // roster. Skip it. A "change" publish carries a real delta and always
      // re-writes this device's own state feed (no shared contention).
      const deviceId = this.requireDeviceId()
      if (reason === "acquired") {
        const rosterDevices = await readRoster({
          bee: this.nodeBee,
          accountId: snapshot.accountId,
          owner,
        }).catch(() => [])
        const rosterEntry = rosterDevices.find((d) => d.deviceId === deviceId)
        if (rosterEntry?.removedAt) {
          // A tombstoned self is NOT "not yet announced". Reading it that way would
          // republish us without the tombstone and resurrect the device on every peer (#611).
          // A removal or an expiry is news to obey, not a gap to
          // fill: stand down, and let a genuine sign-in put us back
          // (`reactivateThisDevice`).
          //
          // Unless that sign-in has already happened, in which case this is the
          // publish that carries it: the roster is the only way a reactivation
          // reaches peers, so skipping here — on either guard — would silence
          // the very seam this defers to and the removal would never lift
          // anywhere. Our own view says which case it is, on the same clock
          // `mergeDevicesList` ranks by: a handover clears `removedAt` AND
          // stamps a `lastSignedInAt` that outranks the removal. A poll or a
          // reload does neither.
          const localSelf = snapshot.metadata.devices.find(
            (d) => d.deviceId === deviceId,
          )
          const signedInSinceRemoval =
            !!localSelf &&
            !localSelf.removedAt &&
            (localSelf.lastSignedInAt ?? 0) > rosterEntry.removedAt
          if (!signedInSinceRemoval) {
            console.info(
              `[Proxy] This device is tombstoned in the roster for ${snapshot.accountId}; not re-announcing.`,
            )
            return
          }
          console.info(
            `[Proxy] This device signed in since its removal from ${snapshot.accountId}; announcing the reactivation.`,
          )
        } else if (rosterEntry) {
          // Announce-once proper: the roster already says what we would say.
          console.info(
            `[Proxy] Device already in roster for ${snapshot.accountId}; skipping announce publish.`,
          )
          return
        }
      }

      const thisDevice = snapshot.metadata.devices.find(
        (d) => d.deviceId === deviceId,
      ) ?? {
        deviceId,
        name: this.announcedDeviceName(),
        createdAt: Date.now(),
        lastSignedInAt: Date.now(),
      }
      // Per-field scalar clocks (incl. the stable-`createdAt` fallback for a
      // never-edited field) are derived by `accountStateToDeviceView`.
      const view = accountStateToDeviceView(snapshot)

      const published = await coordinator.withWrite((target) =>
        publishDeviceState({
          bee: this.nodeBee,
          accountId: snapshot.accountId,
          device: thisDevice,
          accountKey,
          owner,
          encryptionKey,
          view,
          target,
        }),
      )
      if (published.status === "partial") {
        // The roster append was skipped (#920). Re-run the announce path with
        // backoff: it re-reads the roster and appends once the scan is clean.
        //
        // Only while this session still holds a partition: the guard at the
        // top of this method drops a retry that fires after the lease idled
        // out (the first retry lands at `IDLE_YIELD_MS`), and the retry does
        // not acquire one just to announce. The next acquire's own
        // `onLeaseAcquired` announce re-reads the roster and appends then —
        // the gap is this device's roster entry, not the account, which the
        // identity UI's `syncAccount` retry keeps reachable.
        const delay = rosterRetryDelayMs(this.rosterRetryAttempt++)
        console.warn(`[Proxy] ${published.warning}; retrying in ${delay}ms`)
        if (this.rosterRetryTimer !== undefined)
          clearTimeout(this.rosterRetryTimer)
        this.rosterRetryTimer = setTimeout(() => {
          this.rosterRetryTimer = undefined
          this.schedulePublish("acquired")
        }, delay)
        return
      }
      this.rosterRetryAttempt = 0
      // `ui/tests/three-devices.test.ts` counts this line to tell a busy
      // holder from an idle one (#707); reword it there too.
      console.info(
        `[Proxy] Published device state for ${snapshot.accountId} (partition ${coordinator.currentPartition})`,
      )
    } catch (error) {
      console.warn("[Proxy] Account-state publish failed:", error)
    } finally {
      this.publishInFlight = false
    }
  }

  /**
   * Lift this device's own `removedAt` on a genuine sign-in — #337's rule, at
   * the one seam that can tell a user unlocking their account from a timer.
   *
   * `mergeDevices` used to do this on every refresh, which meant no removal and
   * no expiry ever stuck (#611). Here it happens once, on a fresh `setSecret`
   * handover, and the next publish re-announces us with the tombstone gone —
   * `ensureInRoster` appends when the removed-state differs, so the roster
   * carries the reactivation to peers without any extra write of our own.
   *
   * Clearing `removedAt` is only half of it: `mergeDevicesList` ranks devices
   * on `max(removedAt, lastSignedInAt)`, so a lift that left the old sign-in
   * stamp in place would lose to the very tombstone it is undoing and the next
   * fold would put it straight back. A handover IS a sign-in — the user
   * clicked connect and unlocked in the popup — so it stamps one.
   *
   * Partitioned only: an unpartitioned proxy has no business editing the
   * shared account document behind the identity UI's back. The identity UI has
   * no reactivation seam of its own, and needs none — nothing writes a device
   * tombstone today, and a device that stops beating on the bus is ignored at
   * read rather than tombstoned (#655). If manual removal is ever built, its
   * seam has to do what this one does, both halves included.
   */
  private reactivateThisDevice(): void {
    const account = this.partitionAccount
    const deviceId = this.deviceId
    if (!account || !deviceId) return
    if (!account.devices.some((d) => d.deviceId === deviceId && d.removedAt)) {
      return
    }
    const now = Date.now()
    this.partitionAccount = {
      ...account,
      devices: account.devices.map((d) =>
        d.deviceId === deviceId
          ? { ...d, removedAt: undefined, lastSignedInAt: now }
          : d,
      ),
    }
  }

  /**
   * The name this context announces itself under in the device registry.
   *
   * A PARTITIONED proxy keeps its own `swarm-id-device-id` in the partition, so
   * it is a per-dApp device and says which dApp (#570). An UNPARTITIONED one
   * reads the trusted domain's first-party store and therefore shares the
   * device id with the identity UI — it is the same device, and naming it after
   * whichever dApp happened to embed it would be wrong.
   */
  private announcedDeviceName(): string {
    return this.storagePartitioned && this.parentOrigin
      ? partitionDeviceName(this.parentOrigin)
      : detectDeviceName()
  }

  /**
   * Check if a connection is still valid based on connectedUntil timestamp
   */
  private isConnectionValid(connectedApp: ConnectedApp): boolean {
    if (!connectedApp.connectedUntil) return false
    return connectedApp.connectedUntil > Date.now()
  }

  /**
   * Find the account + connected-app pair for the current parent origin, reading
   * the nested account documents. Resolves ambiguity (the same app connected
   * under multiple accounts) by sorting valid entries by `lastConnectedAt`
   * descending and returning the most recent.
   */
  private findConnectionForParent(options?: {
    /**
     * Accept an entry whose session has ENDED — a lapsed `connectedUntil`, a
     * revoke tombstone, a hand disconnect. For CONSUMING authoritative news
     * about a session (`applyAccountDelta`) or REPORTING its end (the final
     * `account-delta`), never for serving work with it: such an entry must
     * still fail the reconcile that follows, or the session would never end.
     */
    includeEnded: boolean
  }): { account: SignedInAccount; app: ConnectedApp } | undefined {
    if (!this.parentOrigin) {
      return undefined
    }
    const usable = (app: ConnectedApp): boolean =>
      this.isConnectionValid(app) || options?.includeEnded === true
    // Partitioned session: shared storage is invisible; the popup-handed
    // account view is the (only) source.
    if (this.partitionAccount) {
      const app = this.partitionAccount.connectedApps.find(
        (candidate) =>
          candidate.appUrl === this.parentOrigin && usable(candidate),
      )
      return app ? { account: this.partitionAccount, app } : undefined
    }
    const accounts = createAccountsStorageManager().load()
    const matches: { account: SignedInAccount; app: ConnectedApp }[] = []
    for (const account of accounts) {
      // A signed-out account keeps no connected apps (and no derivationKey to
      // serve them with) — its record is just the vault remnant.
      if (isSignedOutAccount(account)) continue
      for (const app of account.connectedApps) {
        if (app.appUrl === this.parentOrigin && usable(app)) {
          matches.push({ account, app })
        }
      }
    }
    // Valid first, THEN most-recent: with `includeEnded` every historical entry
    // for this origin is eligible, across every account, and `lastConnectedAt`
    // alone would let a long-dead session outrank a live one from another
    // account purely by having connected later.
    return matches.sort(
      (a, b) =>
        Number(this.isConnectionValid(b.app)) -
          Number(this.isConnectionValid(a.app)) ||
        b.app.lastConnectedAt - a.app.lastConnectedAt,
    )[0]
  }

  /**
   * Look up the app secret from shared storage for the current parent origin.
   * Returns the secret if a valid connection is found.
   */
  private lookupAppSecretFromSharedStorage(): { secret: string } | undefined {
    if (!this.parentOrigin) {
      return undefined
    }

    try {
      const connection = this.findConnectionForParent()
      if (!connection?.app.appSecret) {
        return undefined
      }

      return { secret: connection.app.appSecret }
    } catch (error) {
      console.error(
        "[Proxy] Error looking up app secret from shared storage:",
        error,
      )
      return undefined
    }
  }

  /**
   * End this context's session and clear what it kept.
   *
   * @param disconnectedHere - the user disconnected through this proxy, so
   *   the end is dated now. An end adopted from elsewhere already carries its
   *   own date, and a lapsed deadline is this context's alone: re-dating
   *   either would outrank every sign-in the account's other devices made
   *   since, and end their sessions too (#1149).
   */
  private clearAuthData(disconnectedHere: boolean): void {
    if (!this.parentOrigin) {
      return
    }

    // The session ends here whichever way it ended — disconnect, revoke, or an
    // expiry the reconcile noticed — so the stored copy goes with it, or the
    // next load would bring it back (#635).
    this.clearPartitionSession()

    // Clear stamper state from localStorage
    const stamperKey = `swarm-stamper-${this.parentOrigin}-${this.drive?.batchId}`
    localStorage.removeItem(stamperKey)

    // Invalidate matching connected-app entries in the nested account documents
    // so a refresh does not reconnect: `connectedUntil: undefined` is what
    // `isConnectionValid` gates on, and `disconnectedAt` is how the end travels
    // — the marker membership merges on (#681). A `lastConnectedAt: 0` sentinel would
    // lose every merge, and the Disconnect would never reach a peer.
    try {
      const manager = createAccountsStorageManager()
      const accounts = manager.load()
      let changed = false
      const updated = accounts.map((account) => {
        if (isSignedOutAccount(account)) return account
        const connectedApps = account.connectedApps.map((app) => {
          if (app.appUrl === this.parentOrigin) {
            changed = true
            return {
              ...app,
              connectedUntil: undefined,
              appSecret: undefined,
              disconnectedAt: disconnectedHere
                ? Date.now()
                : app.disconnectedAt,
            }
          }
          return app
        })
        return { ...account, connectedApps }
      })
      if (changed) manager.save(updated)
    } catch (error) {
      console.error(
        "[Proxy] Error invalidating connected app in shared storage:",
        error,
      )
    }

    // Reset auth state
    this.authenticated = false
    this.authLoading = false
    this.appSecret = undefined
    // Before dropping `deviceId` — the release announcement is sent as us.
    this.teardownDrives()
    this.deviceId = undefined
    this.cancelScheduledPublish()
    this.clearRosterRetry()
    this.pendingLaneUpdates.clear()
    this.storagePartitioned = false
    this.partitionAccount = undefined
    this.detachBusTransports()
    // Retire any join still deriving its key, or it would re-attach behind us.
    this.busJoinGeneration += 1
    this.pendingChallenge = undefined

    this.emitConnectionInfoIfChanged()

    // Show login button
    this.showAuthButton()
  }

  /**
   * Send error message to parent
   */
  /**
   * Answer a request with what went wrong, as a dApp can branch on it (#761):
   * the caught value is classified by `toWireError`; `fallback` is the
   * message for a throw that was not an `Error`.
   */
  private sendErrorToParent(
    event: MessageEvent,
    requestId: string | undefined,
    error: unknown,
    fallback: string,
  ): void {
    // The client dropped an aborted request and listens for no answer to it.
    if (requestId && !this.inFlightRequests.get(requestId)?.signal.aborted) {
      this.postMessage(event, {
        type: "error",
        requestId,
        ...toWireError(error, fallback),
      })
    }
  }

  /**
   * A write naming a drive (`batchId`) is refused on that drive alone, in
   * `withModeAwareWriteLock` once its write path is built; only an unnamed
   * write answers for the primary here.
   */
  private ensureCanUpload(batchId?: string): void {
    if (!this.authenticated || !this.appSecret) {
      throw new SwarmIdError(
        "not-authenticated",
        "Not authenticated. Please login first.",
      )
    }
    // Allow uploads if subsidised mode is active (gateway handles stamping)
    if (this.isSubsidisedModeActive()) {
      return
    }
    if (batchId === undefined && this.drive) this.refuseDrive(this.drive)
    // NB: the multi-device "all partitions held" case is NOT checked here.
    // It's deferred to the coordinator's `withWrite`, which runs a fresh
    // acquisition attempt (with slot-wait) under the write lock and then throws
    // if no partition is held — so a read-only upload waits for a slot to free
    // (turn-taking) instead of failing instantly.
  }

  /**
   * Refuse a drive here, before its write coordinator: its first stamped
   * write is the lease claim, and a refused claim reads as partition
   * contention (#745).
   */
  private refuseDrive(drive: DriveWritePath): void {
    const refusal = this.refusalOf(drive)
    if (refusal === "stamp-expired") {
      throw new SwarmIdError(
        "upload-unavailable",
        "The account's drive has expired. Renew it or add another in Swarm ID before uploading.",
        { reason: "stamp-expired" },
      )
    }
    if (refusal === "stamp-not-usable") {
      throw new SwarmIdError(
        "upload-unavailable",
        "The account's drive is not usable: its record says the node does not have the batch, or cannot use it. Open the drive in Swarm ID to refresh it, or add another, before uploading.",
        { reason: "stamp-not-usable" },
      )
    }
    if (refusal === "stamp-warming-up") {
      const seconds = this.blocksUntilUsable(drive.lifetime) * GNOSIS_BLOCK_TIME
      throw new SwarmIdError(
        "upload-unavailable",
        `The account's drive is new and the network has not seen its batch yet. Uploads work in about ${seconds} seconds; onConnectionChange fires when they do.`,
        { reason: "stamp-warming-up" },
      )
    }
  }

  /**
   * Whether uploads can be stamped with the account's own postage batch. Both
   * what the dApp is told (`buildConnectionInfo`'s `uploadMode`) and where the
   * bytes go (`isSubsidisedModeActive`) are decided by this one rule.
   */
  private hasUsableUserStamp(): boolean {
    // No stamp resolved. Partitioning is not a cause: the connect popup hands
    // the stamps over, so a partitioned session resolves its own like any other.
    if (!this.drive) return false
    // The drive has expired, or its record says the node cannot use it.
    if (this.refusalOf(this.drive)) return false
    // The stamp resolved but no stamper was built from it, a state the proxy
    // really reaches: `initializeStamper` logs and returns rather than
    // throwing, and the stamp is set before an init's first await. The
    // stamper and its coordinator are assigned together, so no stamper also
    // means no coordinator, and a user-stamp write would throw "Stamper not
    // initialized".
    if (!this.drive.stamper) return false
    return true
  }

  /**
   * Whether uploads go to the subsidised gateway: one is configured, and the
   * user chose it for this app or, having not chosen, has no usable stamp to
   * write with instead (#999).
   */
  private isSubsidisedModeActive(): boolean {
    if (!this.subsidisedGatewayUrl) return false
    return this.appStorage ?? !this.hasUsableUserStamp()
  }

  /**
   * Send message to parent
   */
  private sendToParent(message: IframeToParentMessage): void {
    if (!this.parentOrigin || !this.parentWindow) {
      console.warn(
        "[Proxy] Cannot send message to parent - no parent window reference",
      )
      return
    }

    this.parentWindow.postMessage(message, this.parentOrigin)
  }

  /**
   * Send message to the event source (parent window that sent the request)
   */
  private postMessage(
    event: MessageEvent,
    message: IframeToParentMessage,
    transfer?: Transferable[],
  ): void {
    if (!event.source) {
      console.warn("[Proxy] Cannot send message - no event source")
      return
    }
    ;(event.source as WindowProxy).postMessage(message, {
      targetOrigin: event.origin,
      ...(transfer && { transfer }),
    })
  }

  // ============================================================================
  // Message Handlers
  // ============================================================================

  private handleCheckAuth(
    message: { type: "checkAuth"; requestId: string },
    event: MessageEvent,
  ): void {
    this.postMessage(event, {
      type: "authStatusResponse",
      requestId: message.requestId,
      authenticated: this.authenticated,
      origin: this.authenticated ? this.parentOrigin : undefined,
    })
  }

  /**
   * The two public keys the identity carries, memoised on the derivation key
   * they come from: `buildConnectionInfo` runs from eight sites, and the key
   * changes only when the account does. Public halves only, never a secret.
   */
  private identityKeys?: {
    derivationKey: string
    sharingPublicKey: string
    postageSignerAddress: string
  }

  private identityKeysFor(derivationKey: string) {
    if (this.identityKeys?.derivationKey !== derivationKey) {
      this.identityKeys = {
        derivationKey,
        sharingPublicKey: deriveSharingKey(derivationKey).publicKey,
        // The address an app buys a batch for (#815): the signer's, and the
        // signer is one derivation away.
        postageSignerAddress: new PrivateKey(
          derivePostageSignerKeySync(derivationKey),
        )
          .publicKey()
          .address()
          .toHex(),
      }
    }
    return this.identityKeys
  }

  /**
   * Build the current ConnectionInfo snapshot from in-memory auth state and
   * shared localStorage. Pure — does not send anything.
   */
  private buildConnectionInfo(): ConnectionInfo {
    let identity: ConnectionInfo["identity"] = undefined
    let permissions: ConnectionInfo["permissions"] = undefined

    if (this.authenticated && this.parentOrigin) {
      try {
        // One lookup for both modes: a partitioned session resolves this out
        // of the handed-over account view, an unpartitioned one out of shared
        // storage, and `findConnectionForParent` already knows the difference.
        const connection = this.findConnectionForParent()
        if (connection) {
          // The account IS the app-facing identity (single-level model).
          const { account } = connection
          const { sharingPublicKey, postageSignerAddress } =
            this.identityKeysFor(account.derivationKey)
          permissions = effectivePermissions(connection.app)
          identity = {
            id: account.id.toHex(),
            name: account.name,
            address: account.id.toHex(),
            publicKey: account.publicKey,
            // Not advertised while the app may not read with it (#885).
            ...(permissions.dataSharing && { sharingPublicKey }),
            postageSignerAddress,
            avatar: generatedAvatar(account.id.toHex()),
          }
        }
      } catch (error) {
        console.error("[Proxy] Error looking up identity:", error)
      }
    }

    let appKey: ConnectionInfo["appKey"] = undefined
    if (this.authenticated && this.appSecret) {
      const privKeyBytes = hexToUint8Array(this.appSecret)
      const { x, y } = publicKeyFromPrivate(privKeyBytes)
      const compressed = compressPublicKey(x, y)
      appKey = {
        address: new PrivateKey(this.appSecret).publicKey().address().toHex(),
        publicKey: uint8ArrayToHex(compressed),
      }
    }

    // Upload mode is only meaningful when authenticated — `ensureCanUpload`
    // throws on missing auth, so reporting `canUpload=true` here without an
    // app secret would mislead the dApp into attempting uploads that always
    // fail. Subsidised mode is the fallback when no user stamp is usable.
    let uploadMode: "user-stamp" | "subsidised" | "unavailable" = "unavailable"
    if (this.authenticated && this.appSecret) {
      if (this.isSubsidisedModeActive()) {
        uploadMode = "subsidised"
      } else if (this.hasUsableUserStamp()) {
        uploadMode = "user-stamp"
      }
    }

    return {
      canUpload: uploadMode !== "unavailable",
      storagePartitioned: this.storagePartitioned || undefined,
      uploadMode,
      uploadUnavailableReason:
        uploadMode === "unavailable"
          ? this.uploadUnavailableReason()
          : undefined,
      // Read, not created: reporting it must not be what mints one, or the
      // "did this survive the reload" comparison would always say yes.
      deviceId: this.deviceId,
      identity,
      appKey,
      partition: this.drive?.coordinator?.currentPartition,
      permissions,
      ownBeeNode:
        (identity !== undefined && this.beeApiUrl !== DEFAULT_BEE_NODE_URL) ||
        undefined,
    }
  }

  /**
   * Which of the two ways to be upload-less this session hit. Ordered by how
   * early the path gives up, so the answer names the first thing that stopped
   * it rather than the last symptom.
   *
   * Only meaningful once authenticated — an unconnected session has no reason
   * to report beyond not being connected.
   */
  private uploadUnavailableReason(): UploadUnavailableReason | undefined {
    if (!this.authenticated || !this.appSecret) return undefined
    if (!this.drive) return "no-stamp"
    const refusal = this.refusalOf(this.drive)
    if (refusal) return refusal
    // The stamp resolved and the write path still did not build:
    // `initializeStamper` logs and returns rather than throwing, so this is the
    // only place that difference survives to the dApp.
    if (!this.drive.stamper) return "stamper-failed"
    return undefined
  }

  /**
   * The app's drives as one comparable string (#933): the primary, each
   * granted drive with its refusal, and each built write path's lane. A
   * change here re-sends `connectionInfoChanged` even when the info itself is
   * the same, so the dApp re-reads `client.drive.list()` rather than learning of a
   * drive gone from the grant, moved (#882) or run out (#793) from a failing
   * write. The refusal is read off every granted drive, not only the built
   * ones: a drive the app never wrote to expires all the same.
   */
  private driveState(): string {
    const { primary, granted } = this.lookupDrivesForApp()
    const drives = granted
      .map(
        (stamp) =>
          `${stamp.batchID.toHex()}:${this.refusalOfStamp(stamp.batchID.toHex(), stamp)}`,
      )
      .sort()
    const lanes = [...this.drives.values()]
      .map((drive) => `${drive.batchId}@${drive.coordinator?.currentPartition}`)
      .sort()
    return [primary?.batchID.toHex(), ...drives, ...lanes].join(",")
  }

  /**
   * Recompute ConnectionInfo and send `connectionInfoChanged` to the parent
   * if it actually differs from the last value we sent, or its drives changed.
   * Used both on auth transitions and on storage events that affect derived
   * fields.
   */
  private emitConnectionInfoIfChanged(): void {
    if (!this.parentOrigin) {
      return
    }
    const info = this.buildConnectionInfo()
    const drives = this.driveState()
    // A change to the drives alone, a lease moving on a non-primary drive or
    // a drive leaving the grant, changes nothing in the info itself; it is
    // still sent, so the dApp re-reads `client.drive.list()` (#882, #933).
    if (
      connectionInfoEqual(this.lastConnectionInfo, info) &&
      drives === this.lastDriveState
    ) {
      return
    }
    this.lastConnectionInfo = info
    const drivesChanged = drives !== this.lastDriveState
    this.lastDriveState = drives
    this.sendToParent({
      type: "connectionInfoChanged",
      // On the info rather than as a message of its own, so a client older
      // than the flag drops the key instead of logging an unknown message.
      drivesChanged: drivesChanged || undefined,
      canUpload: info.canUpload,
      storagePartitioned: info.storagePartitioned,
      uploadMode: info.uploadMode,
      uploadUnavailableReason: info.uploadUnavailableReason,
      deviceId: info.deviceId,
      identity: info.identity,
      appKey: info.appKey,
      partition: info.partition,
      permissions: info.permissions,
      ownBeeNode: info.ownBeeNode,
    })
  }

  private async handleIsConnected(
    message: IsConnectedMessage,
    event: MessageEvent,
  ): Promise<void> {
    const connected = await this.bee.connectivity.isConnected()

    this.postMessage(event, {
      type: "isConnectedResponse",
      requestId: message.requestId,
      connected,
    })
  }

  private async handleGetNodeInfo(
    message: GetNodeInfoMessage,
    event: MessageEvent,
  ): Promise<void> {
    try {
      const nodeInfo = await this.bee.status.getNodeInfo()

      this.postMessage(event, {
        type: "getNodeInfoResponse",
        requestId: message.requestId,
        beeMode: nodeInfo.beeMode,
        chequebookEnabled: nodeInfo.chequebookEnabled,
        swapEnabled: nodeInfo.swapEnabled,
      })
    } catch (error) {
      this.sendErrorToParent(
        event,
        message.requestId,
        error,
        "Failed to get node info",
      )
    }
  }

  private handleDisconnect(
    message: { type: "disconnect"; requestId: string },
    event: MessageEvent,
  ): void {
    this.clearAuthData(true)

    // Send response
    this.postMessage(event, {
      type: "disconnectResponse",
      requestId: message.requestId,
      success: true,
    })
  }

  /**
   * Show authentication button in the UI
   */
  private showAuthButton(): void {
    if (!this.authButtonContainer || this.isConnecting) {
      return
    }

    // Clear existing content
    this.authButtonContainer.innerHTML = ""

    // Create button based on authentication status
    const button = document.createElement("button")
    const isAuthenticated = this.authenticated
    const isLoading = this.authLoading

    // Get text from buttonConfig or use defaults
    const config = this.buttonConfig || {}
    const loadingText = config.loadingText || "⏳ Loading..."
    const disconnectText =
      config.disconnectText || "🔓 Disconnect from Swarm ID"
    const connectText = config.connectText || "🔐 Login with Swarm ID"

    if (isLoading) {
      button.textContent = loadingText
      button.disabled = true
    } else if (isAuthenticated) {
      button.textContent = disconnectText
    } else {
      button.textContent = connectText
    }

    // Make button fill container
    button.style.width = "100%"
    button.style.height = "100%"
    button.style.display = "flex"
    button.style.alignItems = "center"
    button.style.justifyContent = "center"

    if (isLoading) {
      button.style.backgroundColor = "#999"
      button.style.cursor = "default"
    } else if (isAuthenticated) {
      // Different color for disconnect button
      button.style.backgroundColor = "#666"
      button.style.cursor = "pointer"
    } else {
      button.style.backgroundColor = config.backgroundColor || "#dd7200"
      button.style.cursor = "pointer"
    }
    button.style.color = config.color || "white"
    button.style.border = "none"
    button.style.borderRadius = config.borderRadius || "0"
    button.style.padding = "0"
    button.style.fontSize = config.fontSize || "14px"
    button.style.fontWeight = config.fontWeight?.toString() ?? "600"
    // No default: left unset the button keeps the font the iframe gives it.
    // Forcing `inherit` here would inherit the IFRAME's font, not the parent
    // page's, so it would change the look without getting any closer to the
    // embedding page. A stack the dApp does pass falls back as usual.
    if (config.fontFamily) {
      button.style.fontFamily = config.fontFamily
    }

    // Click handler
    button.addEventListener("click", () => {
      if (isAuthenticated) {
        // Handle disconnect
        this.handleDisconnectClick()
      } else {
        // Handle login
        this.handleLoginClick(button)
      }
    })

    this.authButtonContainer.appendChild(button)
  }

  /**
   * Open the permissions popup for this session's account (#711) and answer
   * once it is closed. The popup writes the grant to shared storage, which
   * reaches an unpartitioned session as a storage event; a partitioned one
   * is handed it as `grantUpdated`, which is why the iframe opens it.
   */
  private async handleRequestPermissions(
    message: RequestPermissionsMessage,
    event: MessageEvent,
  ): Promise<void> {
    const connection = this.findConnectionForParent()
    if (!this.authenticated || !connection || !this.parentOrigin) {
      this.sendErrorToParent(
        event,
        message.requestId,
        new SwarmIdError(
          "not-authenticated",
          "Connect to Swarm ID before asking for more permissions.",
        ),
        "Not authenticated",
      )
      return
    }
    const challenge = crypto.randomUUID()
    const basePath = window.location.pathname.replace(/\/proxy$/, "")
    const url = buildAuthUrl(
      window.location.origin + basePath,
      this.parentOrigin,
      this.appMetadata,
      {
        challenge,
        permissions: message.permissions,
        permissionsFor: connection.account.id.toHex(),
      },
    )
    const mode = message.popupMode ?? this.popupMode
    const popup =
      mode === "popup"
        ? window.open(url, "_blank", "width=500,height=600")
        : window.open(url, "_blank")
    if (popup) {
      this.pendingGrants.set(challenge, popup)
      await untilPopupClosed(popup, PERMISSIONS_POPUP_MAX_MS)
      this.pendingGrants.delete(challenge)
    }
    this.postMessage(event, {
      type: "requestPermissionsResponse",
      requestId: message.requestId,
      opened: popup !== null,
    })
  }

  private handleConnect(
    message: {
      type: "connect"
      requestId: string
      popupMode?: "popup" | "window"
    },
    event: MessageEvent,
  ): void {
    const success = this.openAuthPopup({
      popupMode: message.popupMode,
    })
    this.postMessage(event, {
      type: "connectResponse",
      requestId: message.requestId,
      success,
    })
  }

  /**
   * Open the authentication popup window.
   * Returns true if popup was opened, false if parent origin is not set or
   * the popup was blocked.
   */
  private openAuthPopup(options?: { popupMode?: "popup" | "window" }): boolean {
    if (!this.parentOrigin) {
      console.error("[Proxy] Cannot open auth window - parent origin not set")
      return false
    }

    // Build authentication URL using shared utility
    // challenge: used for storage partitioning detection — popup checks if it can read this from localStorage
    const challenge = crypto.randomUUID()
    this.pendingChallenge = challenge
    localStorage.setItem(STORAGE_CHALLENGE_KEY, challenge)

    // Get base path from current location (e.g., /id/pr-140/proxy -> /id/pr-140)
    const basePath = window.location.pathname.replace(/\/proxy$/, "")
    const authUrl = buildAuthUrl(
      window.location.origin + basePath,
      this.parentOrigin,
      this.appMetadata,
      {
        challenge,
        permissions: this.permissionsRequest,
        appStorage: this.subsidisedGatewayUrl !== undefined,
      },
    )

    // Open as popup or full window based on popupMode (per-call override takes precedence)
    const effectivePopupMode = options?.popupMode ?? this.popupMode
    let popup: Window | null = null
    if (effectivePopupMode === "popup") {
      popup = window.open(authUrl, "_blank", "width=500,height=600")
    } else {
      popup = window.open(authUrl, "_blank")
    }

    // Check if popup was blocked (common on mobile Safari)
    if (!popup) {
      console.warn("[Proxy] Popup was blocked or failed to open")
      return false
    }

    // Monitor popup closure to handle user closing without completing auth
    // Note: We delay the start of monitoring because on Safari, popup.closed can
    // return true immediately for new tabs before they're fully initialized
    const POPUP_MONITOR_START_DELAY_MS = 2000
    const POPUP_CLOSE_CHECK_INTERVAL_MS = 500
    const POPUP_MONITOR_TIMEOUT_MS = 300000 // 5 minutes

    setTimeout(() => {
      const checkPopupClosed = setInterval(() => {
        if (popup?.closed) {
          clearInterval(checkPopupClosed)
          // Only process if we're still in connecting state (auth didn't complete via storage event)
          if (this.isConnecting && !this.authenticated) {
            this.isConnecting = false
            this.showAuthButton()
          }
        }
      }, POPUP_CLOSE_CHECK_INTERVAL_MS)

      // Clear interval to prevent memory leak
      setTimeout(() => {
        clearInterval(checkPopupClosed)
      }, POPUP_MONITOR_TIMEOUT_MS)
    }, POPUP_MONITOR_START_DELAY_MS)

    return true
  }

  /**
   * Handle login button click
   */
  private handleLoginClick(button: HTMLButtonElement): void {
    this.isConnecting = true
    // Disable button and show spinner
    button.disabled = true
    button.innerHTML =
      '<span style="display: inline-block; width: 16px; height: 16px; border: 2px solid rgba(255,255,255,.3); border-radius: 50%; border-top-color: white; animation: spin 1s linear infinite;"></span>'

    // Add spinner animation
    if (!document.getElementById("swarm-id-spinner-style")) {
      const style = document.createElement("style")
      style.id = "swarm-id-spinner-style"
      style.textContent =
        "@keyframes spin { to { transform: rotate(360deg); } }"
      document.head.appendChild(style)
    }

    if (!this.openAuthPopup()) {
      this.isConnecting = false
      this.showAuthButton()
    }
  }

  /**
   * Handle disconnect button click
   */
  private handleDisconnectClick(): void {
    this.clearAuthData(true)

    // Notify parent about auth status change
    this.sendToParent({
      type: "authStatusResponse",
      requestId: "disconnect",
      authenticated: false,
      origin: undefined,
    })
  }

  /**
   * Set container element for auth button
   */
  setAuthButtonContainer(container: HTMLElement): void {
    this.authButtonContainer = container
    // Show button now that container is available
    // (loadAuthData may have already run and set authenticated status)
    this.showAuthButton()
  }

  private async handleUploadData(
    message: Abortable<UploadDataMessage>,
    event: MessageEvent,
  ): Promise<void> {
    const {
      requestId,
      data,
      options,
      requestOptions,
      enableProgress,
      useWebSocket,
      useWorkers,
      workerCount,
      concurrency,
    } = message

    const progress = this.createProgressReporter(
      event,
      requestId,
      enableProgress,
    )
    try {
      this.refuseStreamConflicts(useWebSocket, options)
      const batchID = options?.batchID
      this.ensureCanUpload(batchID)

      // Execute upload with mode-aware locking
      const { result: uploadResult, stampedChunks } =
        await this.withCountedWrite(
          { event, message, useWorkers, workerCount },
          async (target) => {
            const result = await this.uploadWireData(
              event,
              message,
              target,
              data,
              {
                encryptionKey: options?.encrypt ? true : undefined,
                redundancyLevel: options?.redundancyLevel,
                pin: options?.pin,
                deferred: options?.deferred,
                tag: options?.tag,
                webSocket: useWebSocket ? { concurrency } : undefined,
                httpConcurrency: concurrency,
                onProgress: progress?.report,
                requestOptions,
              },
            )
            return result
          },
          batchID,
        )

      progress?.flush()
      this.postMessage(event, {
        type: "uploadDataResponse",
        requestId,
        stampedChunks,
        reference: uploadResult.reference,
        tagUid: uploadResult.tagUid,
      })
    } catch (error) {
      progress?.flush()
      this.sendErrorToParent(event, requestId, error, "Upload failed")
    }
  }

  private async handleDownloadData(
    message: DownloadDataMessage,
    event: MessageEvent,
  ): Promise<void> {
    const { requestId, reference, options, requestOptions } = message

    try {
      // Download data using chunk API only (supports both regular and encrypted references)
      const data = await downloadDataWithChunkAPI(
        this.bee,
        reference,
        options,
        undefined,
        requestOptions,
      )

      this.postMessage(event, {
        type: "downloadDataResponse",
        requestId,
        data: webBytes(data),
      })
    } catch (error) {
      this.sendErrorToParent(event, requestId, error, "Download failed")
    }
  }

  /**
   * Answer a streaming download: its size now, then one piece per pull. A pull
   * is what lets the next piece be read, so a reader that stops stops the
   * fetching too, and one silent past the idle deadline ends the download.
   * `resolve` finds the content and what the answer says beside its size.
   */
  private async streamDownload(
    event: MessageEvent,
    message: Abortable<{ requestId: string }>,
    failure: string,
    resolve: () => Promise<{
      answer:
        | { type: "downloadDataStreamResponse" }
        | { type: "actDownloadDataStreamResponse" }
        | { type: "downloadFileStreamResponse"; name: string }
      reference: string
    }>,
  ): Promise<void> {
    const { requestId, requestOptions } = message
    try {
      const { answer, reference } = await resolve()
      const download = await openDataStream(this.bee, reference, requestOptions)
      const pulls = new Inbox<undefined>(requestOptions.signal)
      this.downloadPulls.set(requestId, pulls)
      const deadline = downloadReaderIdleTimeout(requestOptions.timeout)
      const pieces = rechunk(download.leaves, STREAM_PIECE_SIZE)
      try {
        this.postMessage(event, { ...answer, requestId, size: download.size })
        while (true) {
          await nextWithin(
            pulls,
            deadline,
            `The download was not read for ${deadline}ms`,
          )
          const { done, value } = await pieces.next()
          if (done) {
            this.postMessage(event, { type: "downloadStreamPiece", requestId })
            return
          }
          this.postMessage(
            event,
            { type: "downloadStreamPiece", requestId, data: value },
            [value.buffer],
          )
        }
      } finally {
        await pieces.return(undefined)
      }
    } catch (error) {
      this.sendErrorToParent(event, requestId, error, failure)
    }
  }

  private handleDownloadDataStream(
    message: Abortable<DownloadDataStreamMessage>,
    event: MessageEvent,
  ): Promise<void> {
    return this.streamDownload(event, message, "Download failed", async () => ({
      answer: { type: "downloadDataStreamResponse" },
      reference: message.reference,
    }))
  }

  /** Upload what the parent sent: bytes, or a source to pull them from. */
  private uploadWireData(
    event: MessageEvent,
    message: Abortable<{ requestId: string }>,
    target: UploadTarget,
    data: Uint8Array | PulledSource,
    options: UploadDataStreamOptions,
  ): Promise<UploadDataResult> {
    if (data instanceof Uint8Array) return uploadData(target, data, options)
    return uploadDataStream(
      target,
      this.pullPieces(event, message.requestId, message.requestOptions),
      { ...options, size: data.size },
    )
  }

  /**
   * Hand a piece to the upload that pulled it. The proxy waits right after
   * posting each pull, so one that finds nobody waiting, or names a file
   * other than the one being pulled, was not asked for, and holding it would
   * let the parent fill the iframe's memory.
   */
  private receiveUploadPiece(
    requestId: string,
    index: number | undefined,
    data: Uint8Array | undefined,
  ): void {
    const source = this.uploadSources.get(requestId)
    if (!source) return
    if (!source.inbox.waiting || source.index !== index) {
      console.warn("[Proxy] Dropped an upload piece not asked for:", requestId)
      return
    }
    source.inbox.push(data)
  }

  /**
   * The parent's pieces, one per pull, of its only source or of the folder's
   * file at `index`. Nothing is pulled before the first `next()`, so a
   * folder's files are pulled as the upload gets to them. The drive's write
   * lock is held for every other writer on the device meanwhile, so a source
   * silent past its deadline ends the upload rather than holding it
   * indefinitely.
   */
  private async *pullPieces(
    event: MessageEvent,
    requestId: string,
    requestOptions: Abortable<object>["requestOptions"],
    index?: number,
  ): AsyncGenerator<Uint8Array> {
    const inbox = new Inbox<Uint8Array | undefined>(requestOptions.signal)
    this.uploadSources.set(requestId, { index, inbox })
    const deadline = uploadSourceIdleTimeout(requestOptions.timeout)
    try {
      while (true) {
        this.postMessage(event, { type: "uploadSourcePull", requestId, index })
        const piece = await nextWithin(
          inbox,
          deadline,
          `The upload source sent nothing for ${deadline}ms`,
        )
        if (!piece) return
        if (piece.length > STREAM_PIECE_SIZE) {
          throw new SwarmIdError(
            "invalid-request",
            `An upload piece of ${piece.length} bytes is over the ${STREAM_PIECE_SIZE}-byte limit`,
          )
        }
        yield piece
      }
    } finally {
      // A folder opens one per file: each stops listening to the request's
      // signal once its file is done, not when the whole folder is.
      inbox.close()
    }
  }

  private async handleUploadFile(
    message: Abortable<UploadFileMessage>,
    event: MessageEvent,
  ): Promise<void> {
    const {
      requestId,
      data,
      name,
      options,
      requestOptions,
      enableProgress,
      useWebSocket,
      useWorkers,
      workerCount,
      concurrency,
    } = message
    const fileName = name || "index.bin"

    const progress = this.createProgressReporter(
      event,
      requestId,
      enableProgress,
    )
    try {
      this.refuseStreamConflicts(useWebSocket, options)
      const batchID = options?.batchID
      this.ensureCanUpload(batchID)

      // One tag for the content and the manifest, by the content's rule: none
      // over a direct stream, which would otherwise track the manifest alone.
      // The stream's refusals come with it, before the write lock is taken.
      const uploadTag = await stamperUploadTag(this.bee, {
        ...options,
        webSocket:
          useWebSocket && !this.writesSubsidised(batchID)
            ? { concurrency }
            : undefined,
      })

      // Execute upload with mode-aware locking
      const { result: manifestResult, stampedChunks } =
        await this.withCountedWrite(
          { event, message, useWorkers, workerCount },
          async (target) => {
            // Step 1: Upload file content — encrypted by default, like the
            // manifest below (the rule is `manifestEncryption`)
            const encryption = manifestEncryption(options)

            const contentUpload = await this.uploadWireData(
              event,
              message,
              target,
              data,
              {
                encryptionKey: encryption.content ? true : undefined,
                redundancyLevel: options?.redundancyLevel,
                pin: options?.pin,
                deferred: options?.deferred,
                tag: uploadTag,
                webSocket: useWebSocket ? { concurrency } : undefined,
                httpConcurrency: concurrency,
                onProgress: progress?.report,
                requestOptions,
              },
            )

            // Step 2: Build manifest
            const manifest = new MantarayNode()
            const contentReferenceBytes = hexToUint8Array(
              contentUpload.reference,
            )

            manifest.addFork(fileName, contentReferenceBytes, {
              "Content-Type": "application/octet-stream",
              Filename: fileName,
            })
            manifest.addFork("/", NULL_ADDRESS, {
              "website-index-document": fileName,
            })

            // Step 3: Upload manifest tree
            const result = await saveMantarayTree(
              manifest,
              async (chunkData, isRoot) => {
                const nodeOptions = {
                  pin: options?.pin,
                  deferred: options?.deferred,
                  tag: uploadTag,
                  requestOptions,
                }
                await uploadChunk(target, chunkData, nodeOptions)
                // Every manifest node gets the level's replicas
                await uploadReplicas(
                  target,
                  chunkData,
                  options?.redundancyLevel ?? 0,
                  { ...nodeOptions, tag: uploadTag ?? 0 },
                )
                return { tagUid: isRoot ? uploadTag : undefined }
              },
              { encrypt: encryption.manifest },
            )

            return result
          },
          batchID,
        )

      progress?.flush()
      this.postMessage(event, {
        type: "uploadFileResponse",
        requestId,
        stampedChunks,
        reference: manifestResult.rootReference,
        tagUid: manifestResult.tagUid,
      })
    } catch (error) {
      progress?.flush()
      this.sendErrorToParent(event, requestId, error, "Upload failed")
    }
  }

  /**
   * The file a manifest holds at `path`, or at its index document: its name
   * and the reference of its content.
   */
  private async resolveManifestFile(
    reference: string,
    path: string | undefined,
    requestOptions: RequestOptions,
  ): Promise<{ name: string; reference: string }> {
    // Always load the manifest first - file uploads create manifests
    const manifest = await loadMantarayTreeWithChunkAPI(
      this.bee,
      reference,
      requestOptions,
    )

    let targetPath: string
    if (path) {
      // Use provided path
      targetPath = path
    } else {
      // No path: get index document from manifest metadata
      const { indexDocument } = new BeeMantarayNode(manifest).getDocsMetadata()
      if (!indexDocument) {
        throw new Error("Manifest does not contain an index document reference")
      }
      targetPath = indexDocument
    }

    // Find the content node at the target path
    const contentNode = manifest.find(targetPath)
    if (!contentNode) {
      throw new Error(`Path not found in manifest: ${targetPath}`)
    }
    if (!contentNode.targetAddress) {
      throw new Error(`Path "${targetPath}" does not have a target address`)
    }

    // Get filename from metadata or use the path
    const name =
      contentNode.metadata?.["Filename"] ||
      targetPath.split("/").pop() ||
      "file"

    return { name, reference: uint8ArrayToHex(contentNode.targetAddress) }
  }

  private async handleDownloadFile(
    message: DownloadFileMessage,
    event: MessageEvent,
  ): Promise<void> {
    const { requestId, reference, path, options, requestOptions } = message

    try {
      const file = await this.resolveManifestFile(
        reference,
        path,
        requestOptions,
      )
      const data = await downloadDataWithChunkAPI(
        this.bee,
        file.reference,
        options,
        undefined,
        requestOptions,
      )

      this.postMessage(event, {
        type: "downloadFileResponse",
        requestId,
        name: file.name,
        data: webBytes(data),
      })
    } catch (error) {
      this.sendErrorToParent(event, requestId, error, "Download failed")
    }
  }

  private handleDownloadFileStream(
    message: Abortable<DownloadFileStreamMessage>,
    event: MessageEvent,
  ): Promise<void> {
    const { reference, path, requestOptions } = message
    return this.streamDownload(event, message, "Download failed", async () => {
      const file = await this.resolveManifestFile(
        reference,
        path,
        requestOptions,
      )
      return {
        answer: { type: "downloadFileStreamResponse", name: file.name },
        reference: file.reference,
      }
    })
  }

  /** A folder as one manifest (#750); the Swarm-specific part is `uploadCollection`. */
  private async handleUploadFiles(
    message: Abortable<UploadFilesMessage>,
    event: MessageEvent,
  ): Promise<void> {
    const {
      requestId,
      files,
      options,
      requestOptions,
      enableProgress,
      useWorkers,
      workerCount,
    } = message

    const progress = this.createProgressReporter(
      event,
      requestId,
      enableProgress,
    )
    try {
      const batchID = options?.batchID
      this.ensureCanUpload(batchID)
      const tag = options?.tag ?? (await tryCreateTag(this.bee))

      // A pulled file's generator pulls nothing until the upload reaches it.
      const entries = files.map(({ path, data, contentType }, index) => ({
        path,
        contentType,
        data:
          data instanceof Uint8Array
            ? data
            : this.pullPieces(event, requestId, requestOptions, index),
      }))
      // A long folder gives its drive up between files (`uploadCollection`).
      const { result, stampedChunks } = await this.withCountedWriteSessions(
        { event, message, useWorkers, workerCount },
        (session) =>
          uploadCollection(session, entries, {
            ...options,
            tag,
            onProgress: progress?.report,
            requestOptions,
          }),
        batchID,
      )

      progress?.flush()
      this.postMessage(event, {
        type: "uploadFilesResponse",
        requestId,
        stampedChunks,
        reference: result.reference,
        tagUid: result.tagUid,
      })
    } catch (error) {
      progress?.flush()
      this.sendErrorToParent(event, requestId, error, "Upload failed")
    }
  }

  private async handleListFiles(
    message: ListFilesMessage,
    event: MessageEvent,
  ): Promise<void> {
    const { requestId, reference, requestOptions } = message

    try {
      const entries = await listCollection(this.bee, reference, requestOptions)
      this.postMessage(event, { type: "listFilesResponse", requestId, entries })
    } catch (error) {
      this.sendErrorToParent(event, requestId, error, "Listing failed")
    }
  }

  private async handleUploadChunk(
    message: Abortable<UploadChunkMessage>,
    event: MessageEvent,
  ): Promise<void> {
    const { requestId, data, options, requestOptions } = message

    try {
      const batchID = options?.batchID
      this.ensureCanUpload(batchID)

      // Validate chunk size (must be between 1 and 4096 bytes)
      if (data.length < 1 || data.length > 4096) {
        throw new Error(
          `Invalid chunk size: ${data.length} bytes. Chunks must be between 1 and 4096 bytes.`,
        )
      }

      // Create content-addressed chunk from raw payload
      const chunk = makeContentAddressedChunk(data)

      // Execute upload with mode-aware locking
      const { stampedChunks } = await this.withCountedWrite(
        { event, message },
        async (target) => {
          await uploadChunk(target, chunk.data, {
            pin: options?.pin,
            deferred: options?.deferred ?? false,
            tag: options?.tag,
            requestOptions,
          })
        },
        batchID,
      )

      this.postMessage(event, {
        type: "uploadChunkResponse",
        requestId,
        stampedChunks,
        reference: chunk.address.toHex(),
      })
    } catch (error) {
      this.sendErrorToParent(event, requestId, error, "Upload failed")
    }
  }

  private async handleDownloadChunk(
    message: DownloadChunkMessage,
    event: MessageEvent,
  ): Promise<void> {
    const { requestId, reference, options, requestOptions } = message

    try {
      // Download chunk using bee-js (returns Uint8Array directly)
      const data = await this.bee.chunk.download(
        reference,
        options,
        requestOptions,
      )

      this.postMessage(event, {
        type: "downloadChunkResponse",
        requestId,
        data: webBytes(data),
      })
    } catch (error) {
      this.sendErrorToParent(event, requestId, error, "Download failed")
    }
  }

  private handleGsocMine(message: GsocMineMessage, event: MessageEvent): void {
    const { requestId, targetOverlay, identifier, proximity } = message

    try {
      const signer = this.bee.messaging.gsocMine(
        targetOverlay,
        identifier,
        proximity,
      )

      this.postMessage(event, {
        type: "gsocMineResponse",
        requestId,
        signer: signer.toHex(),
      })
    } catch (error) {
      this.sendErrorToParent(event, requestId, error, "GSOC mine failed")
    }
  }

  private async handleGsocSend(
    message: Abortable<GsocSendMessage>,
    event: MessageEvent,
  ): Promise<void> {
    const { requestId, signer, identifier, data, options } = message

    try {
      const batchID = options?.batchID
      this.ensureCanUpload(batchID)

      const signerKey = new PrivateKey(signer)
      const id = new Identifier(identifier)

      const { result, stampedChunks } = await this.withCountedWrite(
        { event, message },
        async (target) => {
          return await uploadSOC(target, signerKey, id, data, {
            pin: options?.pin,
            deferred: options?.deferred,
            tag: options?.tag,
          })
        },
        batchID,
      )

      this.postMessage(event, {
        type: "gsocSendResponse",
        requestId,
        stampedChunks,
        reference: uint8ArrayToHex(result.socAddress),
        tagUid: result.tagUid,
      })
    } catch (error) {
      this.sendErrorToParent(event, requestId, error, "GSOC send failed")
    }
  }

  // ============================================================================
  // SOC (Single Owner Chunk) Handlers
  // ============================================================================

  private async handleSocUpload(
    message: Abortable<SocUploadMessage>,
    event: MessageEvent,
  ): Promise<void> {
    const { requestId, identifier, data, signer, options } = message

    try {
      const batchID = options?.batchID
      this.ensureCanUpload(batchID)

      const signerKey = signer ?? this.appSecret!
      const signerKeyObj = new PrivateKey(signerKey)
      const id = new Identifier(identifier)

      const { result, stampedChunks } = await this.withCountedWrite(
        { event, message },
        async (target) => {
          return await uploadSOC(target, signerKeyObj, id, data, {
            encryptionKey: options?.encrypt !== false ? true : undefined,
            pin: options?.pin,
            deferred: options?.deferred,
            tag: options?.tag,
          })
        },
        batchID,
      )

      this.postMessage(event, {
        type: "socUploadResponse",
        requestId,
        stampedChunks,
        reference: uint8ArrayToHex(result.socAddress),
        tagUid: result.tagUid,
        encryptionKey: result.encryptionKey
          ? uint8ArrayToHex(result.encryptionKey)
          : undefined,
        owner: signerKeyObj.publicKey().address().toHex(),
      })
    } catch (error) {
      this.sendErrorToParent(event, requestId, error, "SOC upload failed")
    }
  }

  private async handleSocRawUpload(
    message: Abortable<SocRawUploadMessage>,
    event: MessageEvent,
  ): Promise<void> {
    const { requestId, identifier, data, signer, options } = message

    try {
      const batchID = options?.batchID
      this.ensureCanUpload(batchID)

      const signerKey = signer ?? this.appSecret!
      const signerKeyObj = new PrivateKey(signerKey)
      const id = new Identifier(identifier)

      const { result, stampedChunks } = await this.withCountedWrite(
        { event, message },
        async (target) => {
          return await uploadSOC(target, signerKeyObj, id, data, {
            pin: options?.pin,
            deferred: options?.deferred,
            tag: options?.tag,
          })
        },
        batchID,
      )

      this.postMessage(event, {
        type: "socRawUploadResponse",
        requestId,
        stampedChunks,
        reference: uint8ArrayToHex(result.socAddress),
        tagUid: result.tagUid,
        encryptionKey: undefined,
        owner: signerKeyObj.publicKey().address().toHex(),
      })
    } catch (error) {
      this.sendErrorToParent(event, requestId, error, "SOC raw upload failed")
    }
  }

  private async handleSocDownload(
    message: SocDownloadMessage,
    event: MessageEvent,
  ): Promise<void> {
    const { requestId, owner, identifier, encryptionKey, requestOptions } =
      message

    try {
      let resolvedOwner = owner
      if (!resolvedOwner) {
        if (!this.appSecret) {
          throw new SwarmIdError(
            "not-authenticated",
            "Not authenticated. Please login first.",
          )
        }
        resolvedOwner = new PrivateKey(this.appSecret)
          .publicKey()
          .address()
          .toHex()
      }

      const soc = await downloadEncryptedSOC(
        this.bee,
        resolvedOwner,
        identifier,
        encryptionKey,
        requestOptions,
      )

      this.postMessage(event, {
        type: "socDownloadResponse",
        requestId,
        data: webBytes(soc.data),
        identifier: soc.identifier,
        signature: soc.signature,
        span: soc.span,
        payload: webBytes(soc.payload),
        address: soc.address,
        owner: soc.owner,
      })
    } catch (error) {
      this.sendErrorToParent(event, requestId, error, "SOC download failed")
    }
  }

  private async handleSocRawDownload(
    message: SocRawDownloadMessage,
    event: MessageEvent,
  ): Promise<void> {
    const { requestId, owner, identifier, encryptionKey, requestOptions } =
      message

    try {
      let resolvedOwner = owner
      if (!resolvedOwner) {
        if (!this.appSecret) {
          throw new SwarmIdError(
            "not-authenticated",
            "Not authenticated. Please login first.",
          )
        }
        resolvedOwner = new PrivateKey(this.appSecret)
          .publicKey()
          .address()
          .toHex()
      }

      const soc = encryptionKey
        ? await downloadEncryptedSOC(
            this.bee,
            resolvedOwner,
            identifier,
            encryptionKey,
            requestOptions,
          )
        : await downloadSOC(this.bee, resolvedOwner, identifier, requestOptions)

      this.postMessage(event, {
        type: "socRawDownloadResponse",
        requestId,
        data: webBytes(soc.data),
        identifier: soc.identifier,
        signature: soc.signature,
        span: soc.span,
        payload: webBytes(soc.payload),
        address: soc.address,
        owner: soc.owner,
      })
    } catch (error) {
      this.sendErrorToParent(event, requestId, error, "SOC raw download failed")
    }
  }

  private async handleSocGetOwner(
    message: SocGetOwnerMessage,
    event: MessageEvent,
  ): Promise<void> {
    const { requestId } = message

    try {
      if (!this.appSecret) {
        throw new SwarmIdError(
          "not-authenticated",
          "Not authenticated. Please login first.",
        )
      }

      const owner = new PrivateKey(this.appSecret).publicKey().address().toHex()

      this.postMessage(event, {
        type: "socGetOwnerResponse",
        requestId,
        owner,
      })
    } catch (error) {
      this.sendErrorToParent(event, requestId, error, "SOC get owner failed")
    }
  }

  /**
   * Derive a stable, app-scoped secret HMAC(appSecret, label) for the connected
   * app. `appSecret` is genuinely secret (unlike the recoverable appKey public
   * key) and never leaves the iframe — only the derived bytes are returned, so
   * the app can seed an unguessable feed topic without exposing metadata (#520).
   */
  private async handleDeriveAppSecret(
    message: DeriveAppSecretMessage,
    event: MessageEvent,
  ): Promise<void> {
    const { requestId, label } = message

    try {
      if (!this.authenticated || !this.appSecret) {
        throw new SwarmIdError(
          "not-authenticated",
          "Not authenticated. Please login first.",
        )
      }

      const secretHex = await deriveSecret(this.appSecret, label)

      this.postMessage(event, {
        type: "deriveAppSecretResponse",
        requestId,
        secret: hexToUint8Array(secretHex),
      })
    } catch (error) {
      this.sendErrorToParent(event, requestId, error, "deriveAppSecret failed")
    }
  }

  private parseFeedTimestamp(value: string | number): bigint {
    if (typeof value === "number") {
      return BigInt(Math.floor(value))
    }
    // Validate string is a valid integer representation
    if (!/^-?\d+$/.test(value)) {
      throw new Error(
        `Invalid timestamp format: "${value}" (expected decimal integer)`,
      )
    }
    return BigInt(value)
  }

  private parseFeedIndex(value: string | number): bigint {
    if (typeof value === "number") {
      return BigInt(Math.floor(value))
    }
    // Validate string is a valid integer representation
    if (!/^-?\d+$/.test(value)) {
      throw new Error(
        `Invalid index format: "${value}" (expected decimal integer)`,
      )
    }
    return BigInt(value)
  }

  private async findLatestSequentialIndex(
    topic: Uint8Array,
    owner: EthAddress,
    requestOptions?: BeeRequestOptions,
    lookupTimeoutMs?: number,
  ): Promise<bigint | undefined> {
    const lookupOptions: BeeRequestOptions = {
      ...requestOptions,
      timeout: lookupTimeoutMs ?? SEQUENTIAL_INDEX_LOOKUP_TIMEOUT_MS,
    }
    const finder = createAsyncSequentialFinder({
      bee: this.bee,
      topic: new Topic(topic),
      owner,
    })
    const result = await finder.findAt(0n, 0n, lookupOptions)
    return result.current
  }

  private sequentialNextIndex(index: bigint): bigint {
    const max = (1n << 64n) - 1n
    return index === max ? 0n : index + 1n
  }

  private async handleFeedGetOwner(
    message: FeedGetOwnerMessage,
    event: MessageEvent,
  ): Promise<void> {
    const { requestId } = message

    try {
      if (!this.appSecret) {
        throw new SwarmIdError(
          "not-authenticated",
          "Not authenticated. Please login first.",
        )
      }

      const owner = new PrivateKey(this.appSecret).publicKey().address().toHex()

      this.postMessage(event, {
        type: "feedGetOwnerResponse",
        requestId,
        owner,
      })
    } catch (error) {
      this.sendErrorToParent(event, requestId, error, "Feed get owner failed")
    }
  }

  private async handleEpochFeedDownloadReference(
    message: EpochFeedDownloadReferenceMessage,
    event: MessageEvent,
  ): Promise<void> {
    const { requestId, topic, owner, at, after, encryptionKey } = message

    try {
      let resolvedOwner = owner
      if (!resolvedOwner) {
        if (!this.appSecret) {
          throw new SwarmIdError(
            "not-authenticated",
            "Not authenticated. Please login first.",
          )
        }
        resolvedOwner = new PrivateKey(this.appSecret)
          .publicKey()
          .address()
          .toHex()
      }

      const topicObj = new Topic(hexToUint8Array(topic))
      const ownerObj = new EthAddress(resolvedOwner)
      const atValue = this.parseFeedTimestamp(at)
      const afterValue =
        after !== undefined ? this.parseFeedTimestamp(after) : 0n
      const epochKeyBytes = encryptionKey
        ? hexToUint8Array(encryptionKey)
        : undefined

      let reference: Uint8Array | undefined
      if (epochKeyBytes) {
        const encryptedFinder = createAsyncEpochFinder({
          bee: this.bee,
          topic: topicObj,
          owner: ownerObj,
          encryptionKey: epochKeyBytes,
        })
        reference = await encryptedFinder.findAt(atValue, afterValue)
      } else {
        const plainFinder = createAsyncEpochFinder({
          bee: this.bee,
          topic: topicObj,
          owner: ownerObj,
        })
        reference = await plainFinder.findAt(atValue, afterValue)
      }

      this.postMessage(event, {
        type: "epochFeedDownloadReferenceResponse",
        requestId,
        reference: reference ? uint8ArrayToHex(reference) : undefined,
      })
    } catch (error) {
      this.sendErrorToParent(
        event,
        requestId,
        error,
        "Epoch feed download reference failed",
      )
    }
  }

  private async handleEpochFeedUploadReference(
    message: Abortable<EpochFeedUploadReferenceMessage>,
    event: MessageEvent,
  ): Promise<void> {
    const {
      requestId,
      topic,
      signer,
      at,
      reference,
      encryptionKey,
      hints,
      batchID,
    } = message

    try {
      this.ensureCanUpload(batchID)

      const signerKey = signer ?? this.appSecret!
      const signerKeyObj = new PrivateKey(signerKey)
      const topicObj = new Topic(hexToUint8Array(topic))
      const ownerAddress = signerKeyObj.publicKey().address()
      const atValue = this.parseFeedTimestamp(at)
      const epochEncryptionKey = encryptionKey
        ? hexToUint8Array(encryptionKey)
        : undefined

      // Convert hints from message format to updater format
      const epochHints = hints?.lastEpoch
        ? {
            lastEpoch: {
              start: BigInt(hints.lastEpoch.start),
              level: hints.lastEpoch.level,
            },
            lastTimestamp: hints.lastTimestamp
              ? BigInt(hints.lastTimestamp)
              : undefined,
          }
        : undefined

      // Validate reference length
      const referenceBytes = hexToUint8Array(reference)
      if (referenceBytes.length !== 32 && referenceBytes.length !== 64) {
        throw new Error(
          `Reference must be 32 or 64 bytes, got ${referenceBytes.length}`,
        )
      }

      // Create updater - works with both stamper and subsidised modes
      const updater = createEpochUpdater({
        bee: this.bee,
        topic: topicObj,
        owner: ownerAddress,
        signer: signerKeyObj,
      })

      // Use mode-aware write lock for the upload operation
      const { result: updateResult, stampedChunks } =
        await this.withCountedWrite(
          { event, message },
          async (target) => {
            const result = await updater.update(
              atValue,
              referenceBytes,
              target,
              epochEncryptionKey,
              epochHints,
            )

            return result
          },
          batchID,
        )

      // Verify upload with read-back
      const readBackFinder = createAsyncEpochFinder({
        bee: this.bee,
        topic: topicObj,
        owner: ownerAddress,
        encryptionKey: epochEncryptionKey,
      })

      // Upload read-back should verify the exact timestamp write and avoid
      // broad fallback scans over historical leaves on poisoned networks.
      await readBackFinder.findAt(atValue, atValue)

      this.postMessage(event, {
        type: "epochFeedUploadReferenceResponse",
        requestId,
        stampedChunks,
        socAddress: uint8ArrayToHex(updateResult.socAddress),
        encryptionKey: encryptionKey ? encryptionKey : undefined,
        epoch: {
          start: updateResult.epoch.start.toString(),
          level: updateResult.epoch.level,
        },
        timestamp: updateResult.timestamp.toString(),
      })
    } catch (error) {
      this.sendErrorToParent(
        event,
        requestId,
        error,
        "Epoch feed upload reference failed",
      )
    }
  }

  private async handleSequentialFeedGetOwner(
    message: SequentialFeedGetOwnerMessage,
    event: MessageEvent,
  ): Promise<void> {
    const { requestId } = message

    try {
      if (!this.appSecret) {
        throw new SwarmIdError(
          "not-authenticated",
          "Not authenticated. Please login first.",
        )
      }

      const owner = new PrivateKey(this.appSecret).publicKey().address().toHex()

      this.postMessage(event, {
        type: "seqFeedGetOwnerResponse",
        requestId,
        owner,
      })
    } catch (error) {
      this.sendErrorToParent(
        event,
        requestId,
        error,
        "Sequential feed get owner failed",
      )
    }
  }

  private async resolveSequentialOwner(owner?: string): Promise<string> {
    if (owner) {
      return owner
    }
    if (!this.appSecret) {
      throw new SwarmIdError(
        "not-authenticated",
        "Not authenticated. Please login first.",
      )
    }
    return new PrivateKey(this.appSecret).publicKey().address().toHex()
  }

  private parseSequentialPayload(
    payload: Uint8Array,
    hasTimestamp: boolean,
  ): { payload: Uint8Array; timestamp?: number } {
    if (!hasTimestamp) {
      return { payload }
    }

    if (payload.length < 8) {
      return { payload, timestamp: undefined }
    }

    const view = new DataView(
      payload.buffer,
      payload.byteOffset,
      payload.byteLength,
    )
    const timestamp = Number(view.getBigUint64(0, false))
    return { payload: payload.slice(8), timestamp }
  }

  private async resolveSequentialIndex(
    topicBytes: Uint8Array,
    ownerAddress: EthAddress,
    index?: string | number,
    at?: string | number,
    hasTimestamp: boolean = true,
    requestOptions?: BeeRequestOptions,
    encryptionKey?: string,
    raw: boolean = false,
    lookupTimeoutMs?: number,
  ): Promise<bigint> {
    if (!raw && !encryptionKey) {
      throw new SwarmIdError(
        "invalid-request",
        "Encryption key is required for encrypted feed lookup",
      )
    }
    if (index !== undefined) {
      return this.parseFeedIndex(index)
    }

    const latest = await this.findLatestSequentialIndex(
      topicBytes,
      ownerAddress,
      requestOptions,
      lookupTimeoutMs,
    )
    if (latest === undefined) {
      throw new Error("Sequential feed has no updates")
    }

    if (at === undefined) {
      return latest
    }

    if (!hasTimestamp) {
      throw new Error("Cannot use 'at' without timestamps")
    }

    const atValue = this.parseFeedTimestamp(at)
    for (let current = latest; current >= 0n; current--) {
      const identifier = sequentialFeedIdentifier(topicBytes, current)
      const soc = raw
        ? encryptionKey
          ? await downloadEncryptedSOC(
              this.bee,
              ownerAddress,
              identifier,
              encryptionKey,
              requestOptions,
            )
          : await downloadSOC(
              this.bee,
              ownerAddress,
              identifier,
              requestOptions,
            )
        : await downloadEncryptedSOC(
            this.bee,
            ownerAddress,
            identifier,
            encryptionKey ?? "",
            requestOptions,
          )

      const parsed = this.parseSequentialPayload(soc.payload, true)
      if (
        parsed.timestamp !== undefined &&
        BigInt(parsed.timestamp) <= atValue
      ) {
        return current
      }
      if (current === 0n) {
        break
      }
    }

    // If no update matches the timestamp, fall back to latest for sequential feeds.
    return latest
  }

  private async handleSequentialFeedDownloadPayload(
    message: SequentialFeedDownloadPayloadMessage,
    event: MessageEvent,
  ): Promise<void> {
    const {
      requestId,
      topic,
      owner,
      index,
      at,
      hasTimestamp,
      encryptionKey,
      lookupTimeoutMs,
      requestOptions,
    } = message

    try {
      if (!encryptionKey) {
        throw new SwarmIdError(
          "invalid-request",
          "Encryption key is required for downloadPayload",
        )
      }

      const resolvedOwner = await this.resolveSequentialOwner(owner)
      const ownerAddress = new EthAddress(resolvedOwner)
      const topicBytes = hexToUint8Array(topic)
      const useTimestamp = hasTimestamp !== false
      const resolvedIndex = await this.resolveSequentialIndex(
        topicBytes,
        ownerAddress,
        index,
        at,
        useTimestamp,
        requestOptions,
        encryptionKey,
        false,
        lookupTimeoutMs,
      )

      const identifier = sequentialFeedIdentifier(topicBytes, resolvedIndex)
      const soc = await downloadEncryptedSOC(
        this.bee,
        ownerAddress,
        identifier,
        encryptionKey,
        requestOptions,
      )

      const parsed = this.parseSequentialPayload(soc.payload, useTimestamp)
      const nextIndex = this.sequentialNextIndex(resolvedIndex)

      this.postMessage(event, {
        type: "seqFeedDownloadPayloadResponse",
        requestId,
        payload: webBytes(parsed.payload),
        timestamp: parsed.timestamp,
        feedIndex: resolvedIndex.toString(),
        feedIndexNext: nextIndex.toString(),
      })
    } catch (error) {
      this.sendErrorToParent(
        event,
        requestId,
        error,
        "Sequential feed download payload failed",
      )
    }
  }

  private async handleSequentialFeedDownloadRawPayload(
    message: SequentialFeedDownloadRawPayloadMessage,
    event: MessageEvent,
  ): Promise<void> {
    const {
      requestId,
      topic,
      owner,
      index,
      at,
      hasTimestamp,
      encryptionKey,
      lookupTimeoutMs,
      requestOptions,
    } = message

    try {
      const resolvedOwner = await this.resolveSequentialOwner(owner)
      const ownerAddress = new EthAddress(resolvedOwner)
      const topicBytes = hexToUint8Array(topic)
      const useTimestamp = hasTimestamp !== false
      const resolvedIndex = await this.resolveSequentialIndex(
        topicBytes,
        ownerAddress,
        index,
        at,
        useTimestamp,
        requestOptions,
        encryptionKey,
        true,
        lookupTimeoutMs,
      )

      const identifier = sequentialFeedIdentifier(topicBytes, resolvedIndex)
      const soc = encryptionKey
        ? await downloadEncryptedSOC(
            this.bee,
            ownerAddress,
            identifier,
            encryptionKey,
            requestOptions,
          )
        : await downloadSOC(this.bee, ownerAddress, identifier, requestOptions)

      const parsed = this.parseSequentialPayload(soc.payload, useTimestamp)
      const nextIndex = this.sequentialNextIndex(resolvedIndex)

      this.postMessage(event, {
        type: "seqFeedDownloadRawPayloadResponse",
        requestId,
        payload: webBytes(parsed.payload),
        timestamp: parsed.timestamp,
        feedIndex: resolvedIndex.toString(),
        feedIndexNext: nextIndex.toString(),
      })
    } catch (error) {
      this.sendErrorToParent(
        event,
        requestId,
        error,
        "Sequential feed download raw payload failed",
      )
    }
  }

  private async handleSequentialFeedDownloadReference(
    message: SequentialFeedDownloadReferenceMessage,
    event: MessageEvent,
  ): Promise<void> {
    const {
      requestId,
      topic,
      owner,
      index,
      at,
      hasTimestamp,
      encryptionKey,
      lookupTimeoutMs,
      requestOptions,
    } = message

    try {
      if (!encryptionKey) {
        throw new SwarmIdError(
          "invalid-request",
          "Encryption key is required for downloadReference",
        )
      }

      const resolvedOwner = await this.resolveSequentialOwner(owner)
      const ownerAddress = new EthAddress(resolvedOwner)
      const topicBytes = hexToUint8Array(topic)
      const useTimestamp = hasTimestamp !== false
      const resolvedIndex = await this.resolveSequentialIndex(
        topicBytes,
        ownerAddress,
        index,
        at,
        useTimestamp,
        requestOptions,
        encryptionKey,
        false,
        lookupTimeoutMs,
      )

      const identifier = sequentialFeedIdentifier(topicBytes, resolvedIndex)
      const soc = await downloadEncryptedSOC(
        this.bee,
        ownerAddress,
        identifier,
        encryptionKey,
        requestOptions,
      )

      const parsed = this.parseSequentialPayload(soc.payload, useTimestamp)
      if (parsed.payload.length !== 32 && parsed.payload.length !== 64) {
        throw new Error(
          "Sequential feed update does not contain a reference; use downloadPayload",
        )
      }
      const referenceHex = uint8ArrayToHex(parsed.payload)
      const nextIndex = this.sequentialNextIndex(resolvedIndex)

      this.postMessage(event, {
        type: "seqFeedDownloadReferenceResponse",
        requestId,
        reference: referenceHex,
        feedIndex: resolvedIndex.toString(),
        feedIndexNext: nextIndex.toString(),
      })
    } catch (error) {
      this.sendErrorToParent(
        event,
        requestId,
        error,
        "Sequential feed download reference failed",
      )
    }
  }

  private buildSequentialPayload(
    data: Uint8Array,
    hasTimestamp: boolean,
    at: bigint,
  ): Uint8Array {
    if (!hasTimestamp) {
      return data
    }
    const timestamp = new Uint8Array(8)
    const view = new DataView(timestamp.buffer)
    view.setBigUint64(0, at, false)
    return Bytes.concat(timestamp, data)
  }

  private async handleSequentialFeedUploadPayload(
    message: Abortable<SequentialFeedUploadPayloadMessage>,
    event: MessageEvent,
  ): Promise<void> {
    const {
      requestId,
      topic,
      signer,
      data,
      index,
      at,
      hasTimestamp,
      lookupTimeoutMs,
      options,
      requestOptions,
    } = message

    try {
      const batchID = options?.batchID
      this.ensureCanUpload(batchID)

      const signerKey = signer ?? this.appSecret!
      const signerKeyObj = new PrivateKey(signerKey)
      const ownerAddress = signerKeyObj.publicKey().address()
      const topicBytes = hexToUint8Array(topic)

      const useTimestamp = hasTimestamp !== false
      const atValue =
        at !== undefined
          ? this.parseFeedTimestamp(at)
          : BigInt(Math.floor(Date.now() / 1000))
      let resolvedIndex: bigint
      if (index !== undefined) {
        resolvedIndex = this.parseFeedIndex(index)
      } else {
        const latest = await this.findLatestSequentialIndex(
          topicBytes,
          ownerAddress,
          requestOptions,
          lookupTimeoutMs,
        )
        resolvedIndex =
          latest === undefined ? 0n : this.sequentialNextIndex(latest)
      }

      const payload = this.buildSequentialPayload(data, useTimestamp, atValue)
      if (payload.length < 1 || payload.length > 4096) {
        throw new Error(
          `Invalid payload length: ${payload.length} (expected 1-4096)`,
        )
      }

      const identifier = sequentialFeedIdentifier(topicBytes, resolvedIndex)

      // Upload SOC with optional encryption (enabled by default)
      const { result, stampedChunks } = await this.withCountedWrite(
        { event, message },
        async (target) => {
          return await uploadSOC(target, signerKeyObj, identifier, payload, {
            encryptionKey: options?.encrypt !== false ? true : undefined,
            pin: options?.pin,
            deferred: options?.deferred,
            tag: options?.tag,
          })
        },
        batchID,
      )

      this.postMessage(event, {
        type: "seqFeedUploadPayloadResponse",
        requestId,
        stampedChunks,
        reference: uint8ArrayToHex(result.socAddress),
        feedIndex: resolvedIndex.toString(),
        owner: ownerAddress.toHex(),
        encryptionKey: result.encryptionKey
          ? uint8ArrayToHex(result.encryptionKey)
          : undefined,
        tagUid: result.tagUid,
      })
    } catch (error) {
      this.sendErrorToParent(
        event,
        requestId,
        error,
        "Sequential feed upload payload failed",
      )
    }
  }

  private async handleSequentialFeedUploadRawPayload(
    message: Abortable<SequentialFeedUploadRawPayloadMessage>,
    event: MessageEvent,
  ): Promise<void> {
    const {
      requestId,
      topic,
      signer,
      data,
      index,
      at,
      hasTimestamp,
      encryptionKey,
      lookupTimeoutMs,
      options,
      requestOptions,
    } = message

    try {
      const batchID = options?.batchID
      this.ensureCanUpload(batchID)

      const signerKey = signer ?? this.appSecret!
      const signerKeyObj = new PrivateKey(signerKey)
      const ownerAddress = signerKeyObj.publicKey().address()
      const topicBytes = hexToUint8Array(topic)

      const useTimestamp = hasTimestamp !== false
      const atValue =
        at !== undefined
          ? this.parseFeedTimestamp(at)
          : BigInt(Math.floor(Date.now() / 1000))
      let resolvedIndex: bigint
      if (index !== undefined) {
        resolvedIndex = this.parseFeedIndex(index)
      } else {
        const latest = await this.findLatestSequentialIndex(
          topicBytes,
          ownerAddress,
          requestOptions,
          lookupTimeoutMs,
        )
        resolvedIndex =
          latest === undefined ? 0n : this.sequentialNextIndex(latest)
      }

      const payload = this.buildSequentialPayload(data, useTimestamp, atValue)
      if (payload.length < 1 || payload.length > 4096) {
        throw new Error(
          `Invalid payload length: ${payload.length} (expected 1-4096)`,
        )
      }

      const identifier = sequentialFeedIdentifier(topicBytes, resolvedIndex)

      // Upload SOC - use encryption if key provided, otherwise plain SOC
      const { result, stampedChunks } = await this.withCountedWrite(
        { event, message },
        async (target) => {
          return await uploadSOC(target, signerKeyObj, identifier, payload, {
            encryptionKey: encryptionKey
              ? hexToUint8Array(encryptionKey)
              : undefined,
            pin: options?.pin,
            deferred: options?.deferred,
            tag: options?.tag,
          })
        },
        batchID,
      )

      this.postMessage(event, {
        type: "seqFeedUploadRawPayloadResponse",
        requestId,
        stampedChunks,
        reference: uint8ArrayToHex(result.socAddress),
        feedIndex: resolvedIndex.toString(),
        owner: ownerAddress.toHex(),
        encryptionKey: encryptionKey ? encryptionKey : undefined,
        tagUid: result.tagUid,
      })
    } catch (error) {
      this.sendErrorToParent(
        event,
        requestId,
        error,
        "Sequential feed upload raw payload failed",
      )
    }
  }

  private async handleSequentialFeedUploadReference(
    message: Abortable<SequentialFeedUploadReferenceMessage>,
    event: MessageEvent,
  ): Promise<void> {
    const {
      requestId,
      topic,
      signer,
      reference,
      index,
      at,
      hasTimestamp,
      lookupTimeoutMs,
      options,
      requestOptions,
    } = message

    try {
      const batchID = options?.batchID
      this.ensureCanUpload(batchID)

      const signerKey = signer ?? this.appSecret!
      const signerKeyObj = new PrivateKey(signerKey)
      const ownerAddress = signerKeyObj.publicKey().address()
      const topicBytes = hexToUint8Array(topic)

      const useTimestamp = hasTimestamp !== false
      const atValue =
        at !== undefined
          ? this.parseFeedTimestamp(at)
          : BigInt(Math.floor(Date.now() / 1000))
      let resolvedIndex: bigint
      if (index !== undefined) {
        resolvedIndex = this.parseFeedIndex(index)
      } else {
        const latest = await this.findLatestSequentialIndex(
          topicBytes,
          ownerAddress,
          requestOptions,
          lookupTimeoutMs,
        )
        resolvedIndex =
          latest === undefined ? 0n : this.sequentialNextIndex(latest)
      }

      const referenceBytes = hexToUint8Array(reference)
      const payload = this.buildSequentialPayload(
        referenceBytes,
        useTimestamp,
        atValue,
      )
      if (payload.length < 1 || payload.length > 4096) {
        throw new Error(
          `Invalid payload length: ${payload.length} (expected 1-4096)`,
        )
      }

      const identifier = sequentialFeedIdentifier(topicBytes, resolvedIndex)

      // uploadReference always uses encryption with auto-generated key
      const { result, stampedChunks } = await this.withCountedWrite(
        { event, message },
        async (target) => {
          return await uploadSOC(target, signerKeyObj, identifier, payload, {
            encryptionKey: true,
            pin: options?.pin,
            deferred: options?.deferred,
            tag: options?.tag,
          })
        },
        batchID,
      )

      this.postMessage(event, {
        type: "seqFeedUploadReferenceResponse",
        requestId,
        stampedChunks,
        reference: uint8ArrayToHex(result.socAddress),
        feedIndex: resolvedIndex.toString(),
        owner: ownerAddress.toHex(),
        encryptionKey: result.encryptionKey
          ? uint8ArrayToHex(result.encryptionKey)
          : undefined,
        tagUid: result.tagUid,
      })
    } catch (error) {
      this.sendErrorToParent(
        event,
        requestId,
        error,
        "Sequential feed upload reference failed",
      )
    }
  }

  // ============================================================================
  // ACT (Access Control Tries) Handlers
  // ============================================================================

  /**
   * The account-wide ACT key (#519), or undefined when the session carries no
   * account to derive it from.
   */
  private sharingSecret(): Uint8Array | undefined {
    const derivationKey = this.findConnectionForParent()?.account.derivationKey
    return derivationKey ? deriveSharingKey(derivationKey).secret : undefined
  }

  /** What this session may do with the sharing key right now (#885). */
  private sessionPermissions() {
    const connection = this.findConnectionForParent()
    return effectivePermissions(connection?.app)
  }

  /** The rejection for a sharing-key use the user has not allowed (#885). */
  private permissionDenied(permission: PermissionName): SwarmIdError {
    return new SwarmIdError(
      "permission-denied",
      permission === "dataSharing"
        ? "This app is not allowed to access data shared by other apps. Ask with requestPermissions({ dataSharing: true })."
        : "This app is not allowed to share data with other apps. Ask with requestPermissions({ writeAccess: true }).",
      { permission },
    )
  }

  /**
   * The keys this session may read or manage ACT data with: the origin-bound
   * app key, then the account-wide sharing key. The ACT module picks the one
   * a share names. The sharing key is always offered, denied when the switch
   * `permission` is off (#885): the ACT module then fails the call with
   * `permission-denied` exactly when that key is the one the share names,
   * which neither key alone could tell.
   */
  private actKeys(permission: PermissionName): ActKeyCandidate[] {
    const appKey = hexToUint8Array(this.appSecret!)
    const sharing = this.sharingSecret()
    if (!sharing) return [appKey]
    return this.sessionPermissions()[permission]
      ? [appKey, sharing]
      : [
          appKey,
          { privateKey: sharing, denied: this.permissionDenied(permission) },
        ]
  }

  private async handleActUploadData(
    message: Abortable<ActUploadDataMessage>,
    event: MessageEvent,
  ): Promise<void> {
    const {
      requestId,
      data,
      grantees,
      options,
      requestOptions,
      enableProgress,
      useWebSocket,
      useWorkers,
      workerCount,
      concurrency,
    } = message

    const progress = this.createProgressReporter(
      event,
      requestId,
      enableProgress,
    )
    try {
      this.refuseStreamConflicts(useWebSocket, options)
      const batchID = options?.batchID
      this.ensureCanUpload(batchID)

      // Parse grantee public keys from compressed hex
      const granteePublicKeys = grantees.map((hex) =>
        parseCompressedPublicKey(hex),
      )

      // The app key publishes unless the dApp asked for the identity-level
      // key, which the user may have switched off for this app (#885)
      if (
        options?.publisher === "identity" &&
        !this.sessionPermissions().writeAccess
      ) {
        throw this.permissionDenied("writeAccess")
      }
      const publisherPrivateKey =
        options?.publisher === "identity"
          ? this.sharingSecret()
          : hexToUint8Array(this.appSecret!)
      if (!publisherPrivateKey) {
        throw new Error("No sharing key: this session carries no account")
      }
      const beeCompatible = options?.beeCompatible === true

      const {
        result: { actResult, contentUpload },
        stampedChunks,
      } = await this.withCountedWrite(
        { event, message, useWorkers: useWorkers ?? true, workerCount },
        async (target) => {
          // Step 1: Upload raw content data (encrypted by default for 64-byte
          // reference). Only the content takes the stream: the manifest and
          // the ACT's own chunks go over HTTP.
          const contentUploadResult = await this.uploadWireData(
            event,
            message,
            target,
            data,
            {
              encryptionKey: options?.encrypt !== false ? true : undefined,
              redundancyLevel: options?.redundancyLevel,
              pin: options?.pin,
              deferred: options?.deferred,
              tag: options?.tag,
              webSocket: useWebSocket ? { concurrency } : undefined,
              httpConcurrency: concurrency,
              onProgress: progress?.report,
              requestOptions,
            },
          )

          // Step 2: Create Mantaray manifest wrapping the content
          // Content reference is 64 bytes (encrypted reference: address + encryption key)
          const manifest = new MantarayNode()
          const contentReferenceBytes = hexToUint8Array(
            contentUploadResult.reference,
          )
          manifest.addFork(DEFAULT_ACT_FILENAME, contentReferenceBytes, {
            "Content-Type": DEFAULT_ACT_CONTENT_TYPE,
            Filename: DEFAULT_ACT_FILENAME,
          })
          manifest.addFork("/", NULL_ADDRESS, {
            "website-index-document": DEFAULT_ACT_FILENAME,
          })

          // Step 3: Upload the Mantaray manifest
          const manifestResult = await saveMantarayTree(
            manifest,
            async (chunkData) => {
              await uploadChunk(target, chunkData, {
                pin: options?.pin,
                deferred: options?.deferred,
                tag: options?.tag,
              })
              return {}
            },
            { encrypt: !beeCompatible },
          )

          // Step 4: Use manifest reference for ACT encryption
          const manifestReferenceBytes = hexToUint8Array(
            manifestResult.rootReference,
          )

          // Create ACT for the manifest (which points to the content)
          const actResultValue = await createActForContent(
            target,
            manifestReferenceBytes,
            publisherPrivateKey,
            granteePublicKeys,
            options,
            requestOptions,
          )

          return {
            actResult: actResultValue,
            contentUpload: contentUploadResult,
          }
        },
        batchID,
      )

      progress?.flush()
      this.postMessage(event, {
        type: "actUploadDataResponse",
        requestId,
        stampedChunks,
        encryptedReference: actResult.encryptedReference,
        historyReference: actResult.historyReference,
        granteeListReference: actResult.granteeListReference,
        publisherPubKey: actResult.publisherPubKey,
        actReference: actResult.actReference,
        tagUid: contentUpload.tagUid,
      })
    } catch (error) {
      progress?.flush()
      this.sendErrorToParent(event, requestId, error, "ACT upload failed")
    }
  }

  /**
   * Steps 1 to 3 of reading ACT content: decrypt the reference, load the
   * manifest, and find the reference of the content inside it.
   */
  private async resolveActContent(
    message: ActDownloadDataMessage | ActDownloadDataStreamMessage,
  ): Promise<string> {
    const {
      encryptedReference,
      historyReference,
      publisherPubKey,
      timestamp,
      requestOptions,
    } = message

    if (!this.authenticated || !this.appSecret) {
      throw new SwarmIdError(
        "not-authenticated",
        "Not authenticated. Please login first.",
      )
    }

    // Decrypt the ACT reference to get the content reference
    const contentReference = await decryptActReference(
      this.bee,
      encryptedReference,
      historyReference,
      publisherPubKey,
      this.actKeys("dataSharing"),
      timestamp,
      requestOptions,
    )

    // Step 1: Download and unmarshal the Mantaray manifest (chunk API only)
    const manifest = await loadMantarayTreeWithChunkAPI(
      this.bee,
      contentReference,
      requestOptions,
    )

    // Step 2: Get the index document path from manifest metadata
    const { indexDocument } = new BeeMantarayNode(manifest).getDocsMetadata()
    if (!indexDocument) {
      throw new Error("Manifest does not contain an index document reference")
    }

    // Step 3: Find the node at the index document path
    const contentNode = manifest.find(indexDocument)
    if (!contentNode) {
      throw new Error(`Content node "${indexDocument}" not found in manifest`)
    }

    if (!contentNode.targetAddress) {
      throw new Error(
        `Content node "${indexDocument}" does not have a target address`,
      )
    }

    return uint8ArrayToHex(contentNode.targetAddress)
  }

  private handleActDownloadDataStream(
    message: Abortable<ActDownloadDataStreamMessage>,
    event: MessageEvent,
  ): Promise<void> {
    return this.streamDownload(
      event,
      message,
      "ACT download failed",
      async () => ({
        answer: { type: "actDownloadDataStreamResponse" },
        reference: await this.resolveActContent(message),
      }),
    )
  }

  private async handleActDownloadData(
    message: ActDownloadDataMessage,
    event: MessageEvent,
  ): Promise<void> {
    const { requestId, requestOptions } = message

    try {
      const actualContentRef = await this.resolveActContent(message)

      // Step 4: Download the actual content
      const data = await downloadDataWithChunkAPI(
        this.bee,
        actualContentRef,
        undefined,
        undefined,
        requestOptions,
      )

      this.postMessage(event, {
        type: "actDownloadDataResponse",
        requestId,
        data: webBytes(data),
      })
    } catch (error) {
      this.sendErrorToParent(event, requestId, error, "ACT download failed")
    }
  }

  private async handleActAddGrantees(
    message: Abortable<ActAddGranteesMessage>,
    event: MessageEvent,
  ): Promise<void> {
    const { requestId, historyReference, grantees, batchID, requestOptions } =
      message

    try {
      this.ensureCanUpload(batchID)

      const publisherPrivateKey = this.actKeys("writeAccess")

      // Parse grantee public keys from compressed hex
      const newGranteePublicKeys = grantees.map((hex) =>
        parseCompressedPublicKey(hex),
      )

      // Add grantees to ACT
      const { result, stampedChunks } = await this.withCountedWrite(
        { event, message, useWorkers: true },
        async (target) => {
          return await addGranteesToAct(
            target,
            this.bee,
            historyReference,
            publisherPrivateKey,
            newGranteePublicKeys,
            undefined,
            requestOptions,
          )
        },
        batchID,
      )

      this.postMessage(event, {
        type: "actAddGranteesResponse",
        requestId,
        stampedChunks,
        historyReference: result.historyReference,
        granteeListReference: result.granteeListReference,
        actReference: result.actReference,
      })
    } catch (error) {
      this.sendErrorToParent(event, requestId, error, "ACT add grantees failed")
    }
  }

  private async handleActRevokeGrantees(
    message: Abortable<ActRevokeGranteesMessage>,
    event: MessageEvent,
  ): Promise<void> {
    const {
      requestId,
      historyReference,
      encryptedReference,
      revokeGrantees,
      batchID,
      requestOptions,
    } = message

    try {
      this.ensureCanUpload(batchID)

      const publisherPrivateKey = this.actKeys("writeAccess")

      // Parse grantee public keys from compressed hex
      const revokePublicKeys = revokeGrantees.map((hex) =>
        parseCompressedPublicKey(hex),
      )

      // Revoke grantees from ACT (drops their entries; reference unchanged, #496)
      const { result, stampedChunks } = await this.withCountedWrite(
        { event, message, useWorkers: true },
        async (target) => {
          return await revokeGranteesFromAct(
            target,
            this.bee,
            historyReference,
            encryptedReference,
            publisherPrivateKey,
            revokePublicKeys,
            undefined,
            requestOptions,
          )
        },
        batchID,
      )

      this.postMessage(event, {
        type: "actRevokeGranteesResponse",
        requestId,
        stampedChunks,
        encryptedReference: result.encryptedReference,
        historyReference: result.historyReference,
        granteeListReference: result.granteeListReference,
        actReference: result.actReference,
      })
    } catch (error) {
      this.sendErrorToParent(
        event,
        requestId,
        error,
        "ACT revoke grantees failed",
      )
    }
  }

  private async handleActGetGrantees(
    message: ActGetGranteesMessage,
    event: MessageEvent,
  ): Promise<void> {
    const { requestId, historyReference, requestOptions } = message

    try {
      if (!this.authenticated || !this.appSecret) {
        throw new SwarmIdError(
          "not-authenticated",
          "Not authenticated. Please login first.",
        )
      }

      const publisherPrivateKey = this.actKeys("dataSharing")

      // Get grantees from ACT
      const grantees = await getGranteesFromAct(
        this.bee,
        historyReference,
        publisherPrivateKey,
        requestOptions,
      )

      this.postMessage(event, {
        type: "actGetGranteesResponse",
        requestId,
        grantees,
      })
    } catch (error) {
      this.sendErrorToParent(event, requestId, error, "ACT get grantees failed")
    }
  }

  private async handleGetPostageBatch(
    message: GetPostageBatchMessage,
    event: MessageEvent,
  ): Promise<void> {
    const stamp = this.lookupDrivesForApp().primary
    this.postMessage(event, {
      type: "getPostageBatchResponse",
      requestId: message.requestId,
      postageBatch: stamp
        ? await this.describeStamp(stamp, message.requestOptions)
        : undefined,
    })
    this.adoptLifetimeReadings()
  }

  /** Every drive the app was granted, the primary marked (#862). */
  private async handleGetDrives(
    message: GetDrivesMessage,
    event: MessageEvent,
  ): Promise<void> {
    const { primary, granted } = this.lookupDrivesForApp()
    const drives = await Promise.all(
      granted.map(
        async (stamp): Promise<Drive> => ({
          ...(await this.describeStamp(stamp, message.requestOptions)),
          kind: stamp.kind ?? "regular",
          primary: stamp.batchID.toHex() === primary?.batchID.toHex(),
          partition: this.drives.get(stamp.batchID.toHex())?.coordinator
            ?.currentPartition,
        }),
      ),
    )
    this.postMessage(event, {
      type: "getDrivesResponse",
      requestId: message.requestId,
      drives,
    })
    // After the answer, so a change this read turned up follows the drives
    // the dApp was just given rather than interleaving with them.
    this.adoptLifetimeReadings()
  }

  private async handleGetDriveCapacity(
    message: GetDriveCapacityMessage,
    event: MessageEvent,
  ): Promise<void> {
    try {
      const stamp = this.grantedStampFor(message.batchID)
      let capacity: DriveCapacity | undefined
      // A scratch drive's partitions wrap instead of filling
      if (!isScratchDrive(stamp)) {
        const read = await this.partitionCounters(stamp, "all")
        capacity = estimateDriveCapacity(
          read.partitions,
          stamp.depth,
          read.writePartition,
          {
            partitionCount: read.partitionCount,
            redundancyLevel: message.redundancyLevel,
          },
        )
      }
      this.postMessage(event, {
        type: "getDriveCapacityResponse",
        requestId: message.requestId,
        capacity,
      })
    } catch (error) {
      this.sendErrorToParent(
        event,
        message.requestId,
        error,
        "Drive capacity failed",
      )
    }
  }

  private async handleFitProbability(
    message: FitProbabilityMessage,
    event: MessageEvent,
  ): Promise<void> {
    try {
      const stamp = this.grantedStampFor(message.batchID)
      let probability = 1
      // A scratch drive's partitions wrap instead of filling: everything fits
      if (!isScratchDrive(stamp)) {
        const read = await this.partitionCounters(stamp, "write")
        const [{ dataCounters }] = read.partitions
        probability = fitProbability(
          headroomHistogram(dataCounters, stamp.depth, read.partitionCount),
          chunksForBytes(
            message.bytes,
            message.encrypt ?? true,
            message.redundancyLevel,
          ),
        )
      }
      this.postMessage(event, {
        type: "fitProbabilityResponse",
        requestId: message.requestId,
        probability,
      })
    } catch (error) {
      this.sendErrorToParent(
        event,
        message.requestId,
        error,
        "Fit probability failed",
      )
    }
  }

  /** The drive a capacity call names, or the primary; refuses one not granted */
  private grantedStampFor(batchId: string | undefined): PostageStamp {
    if (!this.authenticated || !this.appSecret) {
      throw new SwarmIdError(
        "not-authenticated",
        "Not authenticated. Please login first.",
      )
    }
    const { primary, granted } = this.lookupDrivesForApp()
    if (batchId === undefined) {
      if (primary) return primary
      throw new SwarmIdError(
        "upload-unavailable",
        "The account has no drive for this app.",
        { reason: "no-stamp" },
      )
    }
    const stamp = granted.find(
      (candidate) => candidate.batchID.toHex() === batchId,
    )
    if (stamp) return stamp
    throw new SwarmIdError(
      "drive-not-granted",
      "This app has not been granted that drive in Swarm ID.",
    )
  }

  /**
   * Per-bucket counters of a drive's partitions, and which one this device
   * writes to: the one it holds, or else its home partition, the one the lease
   * claims first. The held partition is read live, the others as last
   * published. `"write"` reads only the write partition; `"all"` adds every
   * other partition whose counter could be read. Throws when the write
   * partition's cannot be.
   */
  private async partitionCounters(
    stamp: PostageStamp,
    which: "all" | "write",
  ): Promise<{
    partitionCount: number
    writePartition: number
    partitions: { partition: number; dataCounters: Uint32Array }[]
  }> {
    const account = await this.lookupAccountForApp()
    if (!account) {
      throw new SwarmIdError(
        "not-authenticated",
        "Not authenticated. Please login first.",
      )
    }
    const { partitionCount, encryptionKey, accountId } = account
    const batchId = stamp.batchID.toHex()
    const drive = this.drives.get(batchId)
    // A stamper still being built would otherwise read as none
    await drive?.ready
    const stamper = this.drives.get(batchId)?.stamper

    // A single-partition account publishes no partition state: its counter
    // is the stamper's, or the one this context last stored, so a context
    // that never wrote to the drive reads it as empty
    if (partitionCount === 1) {
      if (!this.utilizationStore) {
        this.utilizationStore = new UtilizationStoreDB()
      }
      const dataCounters =
        stamper?.getUtilizationState().dataCounters ??
        (
          await loadUtilizationState(stamp.batchID, stamp.depth, {
            cache: this.utilizationStore,
          })
        ).dataCounters
      return {
        partitionCount,
        writePartition: 0,
        partitions: [{ partition: 0, dataCounters }],
      }
    }

    const held = stamper?.currentPartition
    const writePartition =
      held ?? deviceHomePartition(this.requireDeviceId(), partitionCount)
    const backupSigner = new PrivateKey(
      deriveSecretSync(uint8ArrayToHex(encryptionKey), BACKUP_KEY_LABEL),
    )
    const known = this.publishedCounters.get(batchId) ?? new Map()
    this.publishedCounters.set(batchId, known)
    const read = async (
      partition: number,
    ): Promise<Uint32Array | undefined> => {
      if (stamper && partition === held) {
        return stamper.getUtilizationState().dataCounters
      }
      const key = `${accountId}:${partition}`
      const published = await withTimeout(
        readPublishedCounter(
          {
            bee: this.nodeBee,
            backupSigner,
            swarmEncryptionKey: encryptionKey,
            batchId: stamp.batchID,
            batchDepth: stamp.depth,
            partition,
          },
          known.get(key),
        ),
        PUBLISHED_COUNTER_READ_TIMEOUT_MS,
        "Reading how full the drive is timed out.",
      )
      if (published) known.set(key, published)
      return published?.dataCounters
    }

    const partitions = await Promise.all(
      Array.from({ length: partitionCount }, async (_unused, partition) => {
        if (partition === writePartition) {
          const dataCounters = await read(partition)
          if (!dataCounters) {
            throw new SwarmIdError(
              "network",
              "Could not read how full the drive is.",
            )
          }
          return { partition, dataCounters }
        }
        if (which === "write") return undefined
        // The other partitions only fill in the breakdown
        const dataCounters = await read(partition).catch(() => undefined)
        return dataCounters ? { partition, dataCounters } : undefined
      }),
    )
    return {
      partitionCount,
      writePartition,
      partitions: partitions.filter((entry) => entry !== undefined),
    }
  }

  private handleGetPermissions(
    message: GetPermissionsMessage,
    event: MessageEvent,
  ): void {
    // Without a session the fold would answer on/on, for a key the app does
    // not hold; `connectionInfo.permissions` is absent then, and so is this.
    if (!this.authenticated || !this.appSecret) {
      this.sendErrorToParent(
        event,
        message.requestId,
        new SwarmIdError(
          "not-authenticated",
          "Not authenticated. Please login first.",
        ),
        "Get permissions failed",
      )
      return
    }
    this.postMessage(event, {
      type: "getPermissionsResponse",
      requestId: message.requestId,
      permissions: this.sessionPermissions(),
    })
  }

  /** A stored stamp as the dApp sees it: live `usable`/`exists` and TTL, no signer key. */
  private async describeStamp(
    stamp: PostageStamp,
    requestOptions?: RequestOptions,
  ): Promise<PostageBatch> {
    // The stored stamp's `usable`/`exists` are a snapshot from assignment time
    // and can be stale (e.g. a batch assigned during its ~30s warm-up stays
    // `usable: false` in storage forever), so read live batch details from the
    // Bee node for those fields.
    const signal = requestOptions?.signal
    const details = await fetchBatchDetails(
      this.beeApiUrl,
      stamp.batchID.toHex(),
      { headers: requestOptions?.headers, signal },
    )
    if (signal?.aborted) throw abortedError(signal)

    // Resolve TTL from live chain state: the PostageStamp contract first
    // (ground truth for any batch, even one this Bee node has never seen), then
    // the Bee node's batchTTL. When neither answers (RPC unreachable and a
    // public gateway that does not track the batch), the record's own
    // lifetime as of when it was recorded, and the Swarmscan-price
    // approximation only for a
    // record that was never measured: it is the lifetime of a batch bought
    // now with the recorded deposit (#1151).
    // The reading is kept, so the refusal and the expiry timer follow what the
    // dApp is told (#927); the caller adopts it once the answer is out. The
    // dApp is also told where the figure came from and when, so it can show
    // an estimate as one and age the rest.
    let lifetime:
      | { batchTTL: number; source: BatchTTLSource; measuredAt: number }
      | undefined = await this.measureLifetime(stamp)
    if (lifetime === undefined && !signal?.aborted) {
      const measuredAt = Date.now()
      // As of when it was recorded, so the dApp sees how old it is.
      const stored = this.lifetimeOf(stamp.batchID.toHex(), stamp)
      if (stored.batchTTL !== undefined) {
        lifetime = {
          batchTTL: stored.batchTTL,
          source: "stored",
          measuredAt: stored.updatedAt ?? stored.createdAt,
        }
      } else {
        try {
          const pricePerGBPerMonth = await fetchSwarmPrice()
          lifetime = {
            batchTTL: calculateTTLSeconds(stamp.amount, pricePerGBPerMonth),
            source: "estimate",
            measuredAt,
          }
        } catch (error) {
          console.warn("[Proxy] Failed to calculate TTL:", error)
        }
      }
    }
    // The contract holds no such batch: gone, whatever the node or the record
    // says, and still gone when a later read fails.
    const gone = this.liveReading(stamp.batchID.toHex(), stamp)?.gone === true

    return {
      batchID: stamp.batchID.toHex(),
      utilization: stamp.utilization,
      // Bee's own answer when it serves `/stamps`; otherwise the stored
      // verdict, held back while the batch is warming up (#924).
      usable:
        !gone &&
        (details?.usable ??
          (stamp.usable && this.blocksUntilUsable(stamp) === 0)),
      label: "", // PostageStamp doesn't store label
      depth: stamp.depth,
      amount: stamp.amount.toString(),
      bucketDepth: stamp.bucketDepth,
      blockNumber: stamp.blockNumber,
      immutableFlag: stamp.immutableFlag,
      exists: !gone && (details?.exists ?? stamp.exists),
      batchTTL: lifetime?.batchTTL,
      batchTTLSource: lifetime?.source,
      batchTTLMeasuredAt: lifetime?.measuredAt,
    }
  }

  /**
   * Handle createFeedManifest request
   * Creates a feed manifest for accessing feed content via URL
   */
  private async handleCreateFeedManifest(
    message: Abortable<CreateFeedManifestMessage>,
    event: MessageEvent,
  ): Promise<void> {
    const { topic, owner, feedType, uploadOptions } = message

    // Resolve owner - use provided or fall back to app signer
    let resolvedOwner = owner
    if (!resolvedOwner && this.appSecret) {
      const signerKeyObj = new PrivateKey(this.appSecret)
      resolvedOwner = signerKeyObj.publicKey().address().toHex()
    }

    if (!resolvedOwner) {
      this.sendErrorToParent(
        event,
        message.requestId,
        new SwarmIdError(
          "invalid-request",
          "No owner provided and no app signer available",
        ),
        "No owner provided and no app signer available",
      )
      return
    }

    try {
      const batchID = uploadOptions?.batchID
      this.ensureCanUpload(batchID)

      const { result, stampedChunks } = await this.withCountedWrite(
        { event, message },
        async (target) => {
          return await createFeedManifestDirect(
            target,
            topic,
            resolvedOwner,
            {
              encrypt: uploadOptions?.encrypt !== false,
              feedType,
            },
            uploadOptions,
          )
        },
        batchID,
      )

      this.postMessage(event, {
        type: "createFeedManifestResponse",
        requestId: message.requestId,
        stampedChunks,
        reference: result.reference,
      })
    } catch (error) {
      this.sendErrorToParent(
        event,
        message.requestId,
        error,
        "Create feed manifest failed",
      )
    }
  }
}

/**
 * Optional configuration for the proxy, supplied by the host trusted-domain app.
 */
export interface ProxyConfig {
  /**
   * PostageStamp contract address for on-chain stamp-TTL reads. Defaults to the
   * Gnosis mainnet deployment; set this (from a build-time env) to the local
   * bee-compose anvil address when developing against a local chain.
   */
  postageStampContractAddress?: string
  /**
   * Account-bus signaling server URL (e.g. `wss://swarm-id.snaha.net/bus`,
   * `ws://localhost:5520` in dev). Unset disables the cross-partition/
   * cross-device bus transport (docs/Account-Bus.md).
   */
  signalingUrl?: string
}

/**
 * Initialize the proxy (called from HTML page)
 */
export function initProxy(config?: ProxyConfig): SwarmIdProxy {
  return new SwarmIdProxy(config)
}
