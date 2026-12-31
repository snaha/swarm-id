// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod"
import { AccountDeltaMessageSchema } from "./bus/messages"
import type {
  PrivateKey as BeePrivateKey,
  Topic as BeeTopic,
} from "@ethersphere/bee-js"
import {
  NetworkSettingsSchemaV1,
  SyncedAccountSchemaV1,
  ReferenceSchema,
  BatchIdSchema,
  AddressSchema,
  PrivateKeySchema,
  CompressedPublicKeySchema,
  EncryptionKeySchema,
  IdentifierSchema,
  SignatureSchema,
  TimestampSchema,
  FeedIndexSchema,
} from "./schemas"
import type {
  Reference,
  Address,
  Identifier,
  Signature,
  Timestamp,
  FeedIndex,
} from "./schemas"
export type {
  Reference,
  BatchId,
  Address,
  PrivateKey,
  Identifier,
  Signature,
  Timestamp,
  FeedIndex,
} from "./schemas"

// ============================================================================
// Constants
// ============================================================================

// Storage keys for versioned storage managers. The account is the single nested
// document of record: it owns its connected apps and postage stamps inline.
export const STORAGE_KEY_ACCOUNTS = "swarm-id-accounts"
export const STORAGE_KEY_NETWORK_SETTINGS = "swarm-id-network-settings"
export const STORAGE_CHALLENGE_KEY = "swarm-storage-challenge"

/**
 * Key PREFIX for the handed-over session a PARTITIONED proxy keeps, so a reload
 * does not log the user out of the dApp (#635). The key itself is per dApp
 * origin — see {@link partitionSessionStorageKey}, which is what every reader
 * and writer calls.
 *
 * Its own key rather than the accounts document, and not by preference:
 * `LocalAccountSchemaV1` quarantines vault-less records, and the hydrated
 * partition account carries inert vault placeholders by design — it would fail
 * to parse on load. This is a session, and takes a session's shape.
 *
 * Written only from a partitioned context, where the store is already scoped to
 * (this origin, the embedding page's origin) by the browser. `parentOrigin` is
 * recorded anyway so a record can be refused rather than trusted on the strength
 * of where it was found.
 *
 * `-v2`: a session handed over before the key rotation of GHSA-6fh9-7572-rmf9
 * carries the exposed app secret and signer keys, and is not read.
 */
export const STORAGE_KEY_PARTITION_SESSION = "swarm-id-partition-session-v2"

/**
 * Where a partitioned session is stored, per dApp origin.
 *
 * A browser that keys the partition by the embedding SITE (Chromium) ignores
 * subdomains and ports — so `app1.foo.com` and `app2.foo.com`, or two localhost
 * ports, share the store this lands in. Safari keys it by origin. Under one fixed name the
 * second dApp to connect overwrote the first one's session, and the first came
 * back to a record belonging to somebody else, read it as "no session", and
 * needed the popup again — both of them, on every reload (#671). The origin
 * belongs in the key, as it already does in the stamper's.
 */
export function partitionSessionStorageKey(parentOrigin: string): string {
  return `${STORAGE_KEY_PARTITION_SESSION}:${parentOrigin}`
}

// ============================================================================
// Upload/Download Options
// ============================================================================

/**
 * The drive a write names, as a dApp may spell it: `0x`-prefixed or uppercase
 * hex is taken, and the proxy sees bare lowercase — how `client.drive.list()` reports
 * it and how the grant is keyed (#862).
 */
export const DriveTargetSchema = z
  .preprocess(
    (value) =>
      typeof value === "string"
        ? value.replace(/^0x/i, "").toLowerCase()
        : value,
    BatchIdSchema,
  )
  .optional()

export const RedundancyLevelSchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
])

/**
 * Erasure-coding level of an upload, Bee's `swarm-redundancy-level` (#307):
 * 0 none, 1 medium, 2 strong, 3 insane, 4 paranoid.
 */
export type RedundancyLevel = z.infer<typeof RedundancyLevelSchema>

const UploadOptionsObjectSchema = z.object({
  batchID: DriveTargetSchema,
  pin: z.boolean().optional(),
  redundancyLevel: RedundancyLevelSchema.optional(),
  encrypt: z.boolean().optional(),
  encryptManifest: z.boolean().optional(),
  tag: z.number().optional(),
  deferred: z.boolean().optional(),
})

export const UploadOptionsSchema = UploadOptionsObjectSchema.optional()

export const ActPublisherSchema = z.enum(["app", "identity"])

/** The key an ACT is published with: the app's own, or the account-wide sharing key */
export type ActPublisher = z.infer<typeof ActPublisherSchema>

export const ActUploadOptionsSchema = UploadOptionsObjectSchema.extend({
  beeCompatible: z.boolean().optional(),
  publisher: ActPublisherSchema.optional(),
}).optional()

export const RequestOptionsSchema = z
  .object({
    timeout: z.number().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    endlesslyRetry: z.boolean().optional(),
  })
  .optional()

export const DownloadOptionsSchema = z
  .object({
    redundancyStrategy: z
      .union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)])
      .optional(),
    fallback: z.boolean().optional(),
    timeoutMs: z.number().optional(),
    actPublisher: z.union([z.instanceof(Uint8Array), z.string()]).optional(),
    actHistoryAddress: z
      .union([z.instanceof(Uint8Array), z.string()])
      .optional(),
    actTimestamp: z.union([z.number(), z.string()]).optional(),
  })
  .optional()

/** How far an upload has come, in chunks */
export interface UploadProgress {
  /** Chunks to send. An estimate, which can grow while the upload runs */
  total: number
  /** Chunks sent so far */
  processed: number
}

/** How an upload is written. Every field is optional */
export interface UploadOptions {
  /**
   * The drive to write to, by batch id, from `client.drive.list()`. Without it the
   * write goes to the app's primary drive. A drive the app was not granted
   * rejects with `drive-not-granted` (#862).
   */
  batchID?: string
  /** Pin on the user's own node. Ignored on a subsidised gateway (#752). */
  pin?: boolean
  /**
   * Encrypt the content. The reference is then 128 hex characters and carries the
   * key, so whoever has it can read. Defaults to `false` for `client.data.upload`,
   * to `true` for files, folders and `client.grantee.upload`.
   */
  encrypt?: boolean
  /**
   * Encrypt the manifest of a file or folder too, so that its reference carries
   * the key. With `encrypt: false` it is not encrypted either.
   * @defaultValue `true`
   */
  encryptManifest?: boolean
  /**
   * Erasure coding (#307), Bee's `swarm-redundancy-level`: 0 none,
   * 1 medium, 2 strong, 3 insane, 4 paranoid. Each level adds Reed-Solomon
   * parity chunks to every batch of the content's chunks and replicas of its
   * root, so the content can be read with some chunks gone. The parity takes
   * drive space: pass the same level to `client.drive.getCapacity`/`client.drive.fitProbability`.
   * A file or folder upload replicates each manifest node too.
   * An ACT upload erasure-codes its content only. SOC and feed writes,
   * `client.chunk.upload`, `client.messaging.gsocSend` and `client.feed.createManifest` take no level: they
   * accept the option and ignore it.
   * @defaultValue `0`
   */
  redundancyLevel?: RedundancyLevel
  /** The Bee tag that counts this upload. Ignored on a subsidised gateway */
  tag?: number
  /**
   * Let the node answer once it has the chunks, and send them to the network
   * afterwards. Without it the upload waits for the network.
   * @defaultValue `false`
   */
  deferred?: boolean
  /** Called as chunks are sent */
  onProgress?: (progress: UploadProgress) => void
  /**
   * Use WebSocket for chunk upload instead of HTTP. Per-chunk stamping is used.
   * Needs Bee 2.8.4 or newer, reached directly: through a gateway the upload
   * fails. Ignored in subsidised mode, where the gateway does the stamping
   * and nothing below is refused.
   *
   * An upload over the stream is always direct and reports no tag, so
   * `deferred: true`, `tag` and `pin` are refused with it. Tag 0 is no tag, as
   * Bee reads it.
   */
  useWebSocket?: boolean
  /** Use Web Workers for parallel stamp signing. Speeds up upload on multi-core CPUs. */
  useWorkers?: boolean
  /** Number of Web Workers to use for parallel stamp signing. Defaults to navigator.hardwareConcurrency. */
  workerCount?: number
  /** Upload concurrency (parallel in-flight chunks). HTTP default: 8, WebSocket default: 32. */
  concurrency?: number
}

/** What a single-chunk write takes: one chunk needs no stream, workers or concurrency. */
export type ChunkUploadOptions = Pick<
  UploadOptions,
  "batchID" | "pin" | "tag" | "deferred"
>

/**
 * `signal` stops the call and rejects it with `aborted`. It cannot
 * cross the bridge, so the wire schema has no such field: the client sends
 * `abortRequest` in its place.
 */
export type RequestOptions =
  | (NonNullable<z.infer<typeof RequestOptionsSchema>> & {
      signal?: AbortSignal
    })
  | undefined
/** How a download is read: Bee's redundancy and ACT options */
export type DownloadOptions = z.infer<typeof DownloadOptionsSchema>

/**
 * What `client.data.upload`, `client.grantee.upload` and `client.file.upload` take. A `Blob` or
 * `ReadableStream` is read piece by piece as the upload goes, so it is never
 * held whole; plain bytes are copied across the iframe at once.
 */
export type UploadInput = Uint8Array | Blob | ReadableStream<Uint8Array>

/** What `client.status.getNodeInfo` reports about the Bee node */
export interface NodeInfo {
  /** The operating mode: "dev", "light", "full" or "ultra-light" */
  beeMode: string
  /** Whether the node has a chequebook */
  chequebookEnabled: boolean
  /** Whether the node settles with its peers over SWAP */
  swapEnabled: boolean
}

/**
 * A download read as it arrives. Read `stream` to the end or cancel it: until
 * then the proxy keeps the request open, and ends it with `timeout` once the
 * stream has gone unread for the idle deadline.
 */
export interface DataDownload {
  /** The bytes, in order */
  stream: ReadableStream<Uint8Array>
  /** The content's length in bytes */
  size: number
}

/** A file read as it arrives: a {@link DataDownload} with the file's name */
export interface FileDownload extends DataDownload {
  /** The file's name, from the manifest */
  name: string
}

/**
 * Options for `client.collection.upload` (#750). Content is encrypted unless `encrypt` is
 * `false`; the manifest — and so the root reference — is encrypted unless
 * `encrypt` or `encryptManifest` is `false`. `onProgress` counts files.
 */
export interface UploadFilesOptions extends Pick<
  UploadOptions,
  | "batchID"
  | "pin"
  | "encrypt"
  | "encryptManifest"
  | "redundancyLevel"
  | "tag"
  | "deferred"
  | "onProgress"
  | "useWorkers"
  | "workerCount"
> {
  /** Served for the bare `/bzz/<reference>/` (`website-index-document`) */
  indexDocument?: string
  /** Served for a path that is not in the folder (`website-error-document`) */
  errorDocument?: string
}

/** One file to upload with `client.collection.upload`, when not handing over `File`s */
export interface CollectionFileInput {
  /** Path inside the folder, `/`-separated, no leading slash */
  path: string
  /** The file's content */
  file: Blob
}

const UploadFilesOptionsSchema = UploadOptionsObjectSchema.extend({
  indexDocument: z.string().optional(),
  errorDocument: z.string().optional(),
}).optional()

/**
 * In place of an upload's bytes: the proxy pulls them with `uploadSourcePull`,
 * and each answer is an `uploadSourcePiece`. Pulled rather than transferred as
 * a stream, which Safari cannot do.
 */
export const PulledSourceSchema = z.object({
  pulled: z.literal(true),
  size: z.number().int().nonnegative().optional(),
})

/**
 * One file of a folder, as it crosses the bridge: its bytes, or a source the
 * proxy pulls them from when it gets to the file
 */
export const CollectionFileSchema = z.object({
  path: z.string().min(1),
  data: z.union([z.instanceof(Uint8Array), PulledSourceSchema]),
  contentType: z.string().optional(),
})
export type CollectionFile = z.infer<typeof CollectionFileSchema>

export const CollectionEntrySchema = z.object({
  path: z.string(),
  reference: ReferenceSchema,
  contentType: z.string().optional(),
})
/** One file of a listed folder. `reference` is readable with `client.data.download` */
export type CollectionEntry = z.infer<typeof CollectionEntrySchema>
/** How `client.grantee.upload` writes */
export interface ActUploadOptions extends UploadOptions {
  /**
   * Store the ACT and its history unencrypted, so that a Bee node can read them.
   * Their references are then 64 hex characters.
   * @defaultValue `false`
   */
  beeCompatible?: boolean
  /**
   * Which of the user's keys publishes the ACT: `"app"` is the
   * origin-bound app key. `"identity"` publishes with the account-wide
   * sharing key, so any of the user's apps can manage the grantees later.
   * @defaultValue `"app"`
   */
  publisher?: ActPublisher
}

/** What `client.feed.createManifest` takes besides the topic. */
export interface FeedManifestOptions {
  /** The feed's owner. Defaults to the app's own key */
  owner?: string
  /** How the manifest is written. It is encrypted unless `encrypt` is `false` */
  uploadOptions?: ChunkUploadOptions & Pick<UploadOptions, "encrypt">
}

/** What `client.grantee.upload` resolves to. */
export interface ActUploadResult {
  /** The encrypted content, to pass to `client.grantee.download` */
  encryptedReference: string
  /** The history of the ACT, to pass to `download`, `add` and `revoke` */
  historyReference: string
  /** The encrypted list of grantees */
  granteeListReference: string
  /** The publisher's compressed public key, to pass to `client.grantee.download` */
  publisherPubKey: string
  /** The newest ACT in the history */
  actReference: string
  /** The tag of the upload, when it has one */
  tagUid?: number
  /** Chunks this write sent (#932), those of the ACT included */
  stampedChunks?: number
}

/** What `client.grantee.add` resolves to. */
export interface ActAddGranteesResult {
  /** The history reference, to pass to the next `add` or `revoke` */
  historyReference: string
  /** The encrypted list of grantees */
  granteeListReference: string
  /** The newest ACT in the history */
  actReference: string
  /** Chunks this write sent (#932) */
  stampedChunks?: number
}

/** What `client.grantee.revoke` resolves to. */
export interface ActRevokeGranteesResult extends ActAddGranteesResult {
  /**
   * The same reference that was passed in. A former grantee can still read what
   * was published before (#496)
   */
  encryptedReference: string
}

// ============================================================================
// Upload/Download Results
// ============================================================================

/**
 * How many chunks a write sent (#932): one per stamp the proxy signed in
 * stamper mode, one per chunk the gateway accepted in subsidised mode, so a
 * dApp can show what a save cost against what it estimated. The chunks of
 * the partition state published after each write are not counted: they
 * re-use reserved slots and spend no capacity.
 * Optional on the wire: an identity site older than the field sends none.
 */
const StampedChunksSchema = z.number().int().min(0).optional()

export const UploadResultSchema = z.object({
  reference: ReferenceSchema,
  tagUid: z.number().optional(),
  /** Chunks this write sent, see `StampedChunksSchema` (#932) */
  stampedChunks: StampedChunksSchema,
})

export const SocUploadResultSchema = UploadResultSchema.extend({
  encryptionKey: z.string().optional(),
  owner: AddressSchema,
})

export const SocRawUploadResultSchema = UploadResultSchema.extend({
  encryptionKey: z.string().optional(),
  owner: AddressSchema,
})

export const FileDataSchema = z.object({
  name: z.string(),
  data: z.instanceof(Uint8Array),
})

export const BatchTTLSourceSchema = z.enum([
  "chain",
  "bee",
  "stored",
  "estimate",
])
/** Where a `batchTTL` came from: exact from the chain or Bee, a guess otherwise */
export type BatchTTLSource = z.infer<typeof BatchTTLSourceSchema>

export const PostageBatchSchema = z.object({
  batchID: BatchIdSchema,
  /**
   * How full the fullest bucket is, as a fraction from 0 to 1 of what one
   * partition may write into a bucket — NOT Bee's fill count. It is of the
   * fullest partition that this browser wrote or the account knows of, so it
   * counts this app's own uploads at once and can trail another device's. A
   * batch stops accepting uploads when one bucket fills, before the nominal
   * `2^depth * 4096` bytes.
   */
  utilization: z.number(),
  usable: z.boolean(),
  label: z.string(),
  depth: z.number(),
  amount: z.string(),
  bucketDepth: z.number(),
  blockNumber: z.number(),
  immutableFlag: z.boolean(),
  exists: z.boolean(),
  /**
   * Remaining lifetime in seconds, as of `batchTTLMeasuredAt`: read from the
   * PostageStamp contract (`chain`) or the Bee node (`bee`) on every call.
   * Failing both, the account's last record of it (`stored`), as of when it
   * was recorded; or for a drive never measured, an estimate from the batch's
   * purchase amount and the current price (`estimate`), which knows nothing
   * of top-ups, dilutes or price moves since. `batchTTLSource` says which
   * (#927, #1151).
   */
  batchTTL: z.number().optional(),
  batchTTLSource: BatchTTLSourceSchema.optional(),
  /** When `batchTTL` was measured, ms since the epoch; present with it */
  batchTTLMeasuredAt: z.number().optional(),
})

/** What an upload resolves to */
export type UploadResult = z.infer<typeof UploadResultSchema>
/** What `upload` of a `SOCWriter` resolves to */
export type SocUploadResult = z.infer<typeof SocUploadResultSchema>
/** What `rawUpload` of a `SOCWriter` resolves to */
export type SocRawUploadResult = z.infer<typeof SocRawUploadResultSchema>
/** A downloaded file: its name and its bytes */
export type FileData = z.infer<typeof FileDataSchema>
/** A postage batch, the prepaid storage behind a drive */
export type PostageBatch = z.infer<typeof PostageBatchSchema>

export const DriveKindSchema = z.enum(["regular", "scratch"])
/**
 * `regular` keeps what is written and refuses more once full. `scratch` overwrites
 * its oldest data instead.
 */
export type DriveKind = z.infer<typeof DriveKindSchema>

export const PartitionCapacitySchema = z.object({
  partition: z.number().int().min(0),
  /** What the partition holds when empty */
  sizeBytes: z.number(),
  /**
   * Slots already written, in the same bytes as `sizeBytes`: each counted at
   * what a save at the asked level puts in a slot, parity and tree included
   */
  usedBytes: z.number(),
  /**
   * The largest save that still fits, at `DEFAULT_FIT_CONFIDENCE`, and never
   * more than `sizeBytes - usedBytes`: 0 once used passes size, while a small
   * save may still fit
   */
  leftBytes: z.number(),
})
/**
 * One partition's share of a drive (#772, #334). Every figure is in payload
 * bytes of encrypted saves at the asked erasure-coding level
 */
export type PartitionCapacity = z.infer<typeof PartitionCapacitySchema>

export const DriveCapacitySchema = PartitionCapacitySchema.extend({
  partitions: z.array(PartitionCapacitySchema),
})
/**
 * How much a drive holds and has left for this device (#772, #334): the
 * figures of the partition it writes to, the one it holds or else the one it
 * would claim first. One save goes into one partition, so another's room is
 * not this device's. `partitions` lists every partition whose counter could
 * be read, this one included.
 */
export type DriveCapacity = z.infer<typeof DriveCapacitySchema>

export const DriveSchema = PostageBatchSchema.extend({
  // An identity site newer than this client may report a kind it does not
  // know. Read it as scratch, the kind that promises nothing, rather than
  // failing the whole response and every drive in it (as #811 did for codes).
  kind: DriveKindSchema.catch("scratch"),
  /**
   * The drive an untargeted write goes to: the account default for an
   * `"all"` grant, otherwise the first granted regular drive
   */
  primary: z.boolean(),
  /**
   * The write partition this session holds on the drive (#882): the lane its
   * uploads land on, or `undefined` while it holds none: until the drive's
   * write path is built (at connect for the primary, on the first write that
   * names it for any other), and after an idle release or a disconnect. Each
   * drive's lease is its own, so this moves per drive. Every lease change
   * emits `connectionInfoChanged`, whether or not the primary's `partition`
   * moved with it, so `onConnectionChange` is where to re-read the drives.
   */
  partition: z.number().int().min(0).optional(),
})
/** One drive the app was granted (#862), as `client.drive.list()` reports it */
export type Drive = z.infer<typeof DriveSchema>

/** Which drive a call that takes no upload options writes to */
export type DriveTargetOptions = Pick<UploadOptions, "batchID">

/** Which drive `client.drive.fitProbability()` asks about, and whether the save is encrypted (the default) */
export type FitOptions = Pick<
  UploadOptions,
  "batchID" | "encrypt" | "redundancyLevel"
>

/** Which drive `client.drive.getCapacity()` reads, and how saves are made */
export type CapacityReadOptions = Pick<
  UploadOptions,
  "batchID" | "redundancyLevel"
>

const DESCRIPTION_MAX_LENGTH = 120
const DRIVE_REQUEST_MAX_ROWS = 8

export const DriveRequirementSchema = z.object({
  kind: DriveKindSchema,
  /** Helper text under the row, e.g. "Used to store your messages" */
  description: z.string().trim().max(DESCRIPTION_MAX_LENGTH).optional(),
})
/**
 * One drive an app suggests at connect (#862, #1009), shown as a row of the
 * picker. The user may leave any row empty, or change the drive later: the
 * app finds out from `client.drive.list()` and asks again with `requestPermissions()`.
 */
export type DriveRequirement = z.infer<typeof DriveRequirementSchema>

export const DriveRequestSchema = z.union([
  z.literal("all"),
  z.array(DriveRequirementSchema).max(DRIVE_REQUEST_MAX_ROWS),
])
/**
 * What an app asks for at connect: `"all"` for every drive the account has
 * and will add, or the drives it needs, one row each — regular ones first,
 * then scratch. The user may leave any row empty. An empty list opts out of
 * drives. Absent, the app gets the account default.
 */
export type DriveRequest = z.infer<typeof DriveRequestSchema>

const SwitchRequestSchema = z.union([
  z.literal(true),
  z.object({
    description: z.string().trim().max(DESCRIPTION_MAX_LENGTH).optional(),
  }),
])
/**
 * A sharing switch an app asks for: `true`, or with the text shown under the
 * switch, saying what the app does with it (#1031), e.g. "To show contacts
 * saved by other apps."
 */
export type SwitchRequest = z.infer<typeof SwitchRequestSchema>

/**
 * What an app asks the user for: at connect (`ClientOptions.permissions`)
 * and, later, from a live session (#711). Drives are the first permission;
 * others join as fields here, so one message and one screen carry them all.
 */
export const PermissionsSchema = z.object({
  drives: DriveRequestSchema.optional(),
  /** Ask to read what was shared with the account-wide sharing key (#885) */
  dataSharing: SwitchRequestSchema.optional(),
  /** Ask to publish and manage ACTs with that key; implies `dataSharing` */
  writeAccess: SwitchRequestSchema.optional(),
})
export type Permissions = z.infer<typeof PermissionsSchema>

/** The two sharing switches, as the account and its apps store them (#885) */
export const PermissionNameSchema = z.enum(["dataSharing", "writeAccess"])
export type PermissionName = z.infer<typeof PermissionNameSchema>

export const AppPermissionsSchema = z.object({
  dataSharing: z.boolean(),
  writeAccess: z.boolean(),
})
/**
 * What the app holds of the account-wide sharing key right now (#885): each
 * switch is off until turned on for the app (#998). `writeAccess` is never on
 * without `dataSharing`.
 */
export type AppPermissions = z.infer<typeof AppPermissionsSchema>

// ============================================================================
// SOC Types
// ============================================================================

/** A single-owner chunk, checked against its owner and address */
export interface SingleOwnerChunk {
  /** The whole chunk: identifier, signature, span and payload */
  data: Uint8Array
  /** What names the chunk among its owner's */
  identifier: Identifier
  /** The owner's signature */
  signature: Signature
  /** The length of the payload in bytes */
  span: number
  /** The content */
  payload: Uint8Array
  /** Where the chunk is stored, from its owner and identifier */
  address: Reference
  /** The address that signed it */
  owner: Address
}

/**
 * Interface for downloading single owner chunks (SOC).
 *
 * `download` expects an encryption key and returns decrypted content.
 * `rawDownload` returns unencrypted SOC data.
 */
export interface SOCReader {
  /**
   * Resolve SOC owner address. For SOCWriter without signer, this may be
   * resolved via the proxy.
   */
  getOwner: () => Promise<Address>
  /**
   * Download an unencrypted SOC by identifier.
   *
   * @param identifier - SOC identifier (32-byte value)
   */
  rawDownload: (
    identifier: Identifier | Uint8Array | string,
    encryptionKey?: Uint8Array | string,
  ) => Promise<SingleOwnerChunk>
  /**
   * Download and decrypt an encrypted SOC by identifier.
   *
   * @param identifier - SOC identifier (32-byte value)
   * @param encryptionKey - 32-byte encryption key returned by upload
   */
  download: (
    identifier: Identifier | Uint8Array | string,
    encryptionKey: Uint8Array | string,
  ) => Promise<SingleOwnerChunk>
}

/**
 * Interface for downloading and uploading single owner chunks (SOC).
 *
 * `upload` creates an encrypted SOC by default.
 * `rawUpload` creates an unencrypted SOC.
 */
export interface SOCWriter extends SOCReader {
  /**
   * Upload an encrypted SOC.
   *
   * @param identifier - SOC identifier (32-byte value)
   * @param data - SOC payload data (1-4096 bytes)
   * @param options - Optional upload configuration; `encrypt: false` uploads it unencrypted
   */
  upload: (
    identifier: Identifier | Uint8Array | string,
    data: Uint8Array,
    options?: ChunkUploadOptions & Pick<UploadOptions, "encrypt">,
  ) => Promise<SocUploadResult>
  /**
   * Upload an unencrypted SOC.
   *
   * @param identifier - SOC identifier (32-byte value)
   * @param data - SOC payload data (1-4096 bytes)
   * @param options - Optional upload configuration
   */
  rawUpload: (
    identifier: Identifier | Uint8Array | string,
    data: Uint8Array,
    options?: ChunkUploadOptions,
  ) => Promise<SocRawUploadResult>
}

// ============================================================================
// Feed Types
// ============================================================================

/**
 * Options for epoch feed reader creation.
 */
export interface FeedReaderOptions {
  /** Feed topic (32 bytes). */
  topic: Identifier | Uint8Array | string | BeeTopic
  /** Optional feed owner address (20 bytes). */
  owner?: Address | Uint8Array | string
}

/**
 * Options for epoch feed writer creation.
 */
export interface FeedWriterOptions {
  /** Feed topic (32 bytes). */
  topic: Identifier | Uint8Array | string | BeeTopic
  /** Optional signer private key (32 bytes). */
  signer?: BeePrivateKey | Uint8Array | string
}

/**
 * Epoch feed reader interface.
 */
export interface EpochFeedDownloadOptions {
  /** Unix timestamp (seconds). */
  at?: bigint | number | string
  /** Hint of latest known update timestamp. */
  after?: bigint | number | string
  /** Optional encryption key for encrypted feed updates. */
  encryptionKey?: Uint8Array | string
}

/** How a `FeedWriter` writes an update */
export interface EpochFeedUploadOptions {
  /** Unix timestamp (seconds). */
  at?: bigint | number | string
  /**
   * The drive the update goes to, payload and SOC both (#862). Without it,
   * `uploadOptions.batchID`, then the primary drive.
   */
  batchID?: string
  /** Optional upload options for the payload upload. */
  uploadOptions?: UploadOptions
  /**
   * Whether to encrypt payload uploads.
   * @defaultValue `true`
   */
  encrypt?: boolean
  /** Optional encryption key for encrypted feed updates. */
  encryptionKey?: Uint8Array | string
  /** Optional hints from previous update for stateless epoch calculation. */
  hints?: {
    lastEpoch?: { start: string; level: number }
    lastTimestamp?: string
  }
}

/**
 * What a `FeedReader` finds when it reads the content. Without an update, every
 * field is absent.
 */
export interface EpochFeedDownloadPayloadResult {
  /** Downloaded payload, if available. */
  payload?: Uint8Array
  /** Reference used to download the payload, if available. */
  reference?: Reference
  /** Encryption key (hex) if the reference is encrypted. */
  encryptionKey?: string
}

/**
 * What a `FeedReader` finds when it reads the reference. Without an update, every
 * field is absent.
 */
export interface EpochFeedDownloadReferenceResult {
  /** Swarm reference (hex), if found. */
  reference?: Reference
  /** Encryption key (hex) if the reference is encrypted. */
  encryptionKey?: string
}

/** What a `FeedWriter` resolves to after an update */
export interface EpochFeedUploadResult {
  /** Chunks this write sent (#932); absent from an identity site older than the field */
  stampedChunks?: number
  /** SOC address for the feed update. */
  socAddress: Reference
  /** Reference stored in the feed update. */
  reference: Reference
  /** Encryption key (hex) if the reference is encrypted. */
  encryptionKey?: string
  /** Epoch used for this update (for caller to store as hint) */
  epoch: { start: string; level: number }
  /** Timestamp used (stringified bigint) */
  timestamp: string
}

/**
 * Epoch feed reader interface.
 */
export interface FeedReader {
  /** Resolve feed owner address (20 bytes). */
  getOwner: () => Promise<Address>
  /** Download the reference for the given timestamp. */
  downloadReference: (
    options?: EpochFeedDownloadOptions,
  ) => Promise<EpochFeedDownloadReferenceResult>
  /** Download the payload for the given timestamp. */
  downloadPayload: (
    options?: EpochFeedDownloadOptions,
  ) => Promise<EpochFeedDownloadPayloadResult>
  /** Download unencrypted reference (for /bzz access). */
  downloadRawReference: (
    options?: Omit<EpochFeedDownloadOptions, "encryptionKey">,
  ) => Promise<EpochFeedDownloadReferenceResult>
  /** Download unencrypted payload (for /bzz access). */
  downloadRawPayload: (
    options?: Omit<EpochFeedDownloadOptions, "encryptionKey">,
  ) => Promise<EpochFeedDownloadPayloadResult>
}

/**
 * Epoch feed writer interface.
 */
export interface FeedWriter extends FeedReader {
  /** Upload payload data and update the feed. */
  uploadPayload: (
    data: Uint8Array | string,
    options?: EpochFeedUploadOptions,
  ) => Promise<EpochFeedUploadResult>
  /** Update the feed with a reference. */
  uploadReference: (
    reference: Uint8Array | string,
    options?: EpochFeedUploadOptions,
  ) => Promise<EpochFeedUploadResult>
  /** Upload unencrypted payload (for /bzz access). */
  uploadRawPayload: (
    data: Uint8Array | string,
    options?: Omit<EpochFeedUploadOptions, "encryptionKey" | "encrypt">,
  ) => Promise<EpochFeedUploadResult>
  /** Upload unencrypted reference (for /bzz access). */
  uploadRawReference: (
    reference: Uint8Array | string,
    options?: Omit<EpochFeedUploadOptions, "encryptionKey">,
  ) => Promise<EpochFeedUploadResult>
}

// ============================================================================
// Sequential Feed Types
// ============================================================================

/**
 * Options for sequential feed reader creation.
 */
export interface SequentialFeedReaderOptions {
  /** Feed topic (32 bytes). */
  topic: Identifier | Uint8Array | string | BeeTopic
  /** Optional feed owner address (20 bytes). */
  owner?: Address | Uint8Array | string
}

/**
 * Options for sequential feed writer creation.
 */
export interface SequentialFeedWriterOptions {
  /** Feed topic (32 bytes). */
  topic: Identifier | Uint8Array | string | BeeTopic
  /** Optional signer private key (32 bytes). */
  signer?: BeePrivateKey | Uint8Array | string
}

/**
 * Options for sequential feed lookups/updates.
 */
export interface SequentialFeedUpdateOptions {
  /** Specific feed index to read/write. */
  index?: FeedIndex | bigint
  /** Timestamp (seconds) used for lookup or payload timestamp. */
  at?: Timestamp | bigint
  /**
   * Whether payload is prefixed with timestamp.
   * @defaultValue `true`
   */
  hasTimestamp?: boolean
  /**
   * Timeout (ms) for sequential index lookups.
   * @defaultValue `2000`
   */
  lookupTimeoutMs?: number
}

/**
 * Options for sequential feed uploads.
 */
export interface SequentialFeedUploadOptions
  extends
    ChunkUploadOptions,
    Pick<UploadOptions, "encrypt">,
    SequentialFeedUpdateOptions {}

/**
 * Options for sequential feed raw download (encryptionKey in options).
 */
export interface SequentialFeedDownloadRawOptions extends SequentialFeedUpdateOptions {
  /** Optional encryption key for decrypting encrypted feed updates. */
  encryptionKey?: Uint8Array | string
}

/**
 * Options for sequential feed raw upload (encryptionKey in options).
 */
export interface SequentialFeedUploadRawOptions extends SequentialFeedUploadOptions {
  /** Optional encryption key for encrypting the payload. */
  encryptionKey?: Uint8Array | string
}

/**
 * Result from sequential payload download.
 */
export interface SequentialFeedPayloadResult {
  /** Payload bytes (timestamp removed if present). */
  payload: Uint8Array
  /** Timestamp extracted from payload, if present. */
  timestamp?: number
  /** Current feed index as a stringified uint64. */
  feedIndex: string
  /** Next feed index as a stringified uint64. */
  feedIndexNext: string
}

/**
 * Result from sequential reference download.
 */
export interface SequentialFeedReferenceResult {
  /** Swarm reference stored in the feed update. */
  reference: string
  /** Current feed index as a stringified uint64. */
  feedIndex: string
  /** Next feed index as a stringified uint64. */
  feedIndexNext: string
}

/**
 * Result from sequential feed upload.
 */
export interface SequentialFeedUploadResult {
  /** Chunks this write sent (#932); absent from an identity site older than the field */
  stampedChunks?: number
  /** SOC address of the feed update. */
  reference: string
  /** Feed index used for the update (stringified uint64). */
  feedIndex: string
  /** Owner address for the feed update. */
  owner: string
  /** Encryption key for decrypting payload (if encrypted). */
  encryptionKey?: string
  /** Upload tag UID, if provided. */
  tagUid?: number
}

/**
 * Sequential feed reader interface.
 */
export interface SequentialFeedReader {
  /** Resolve feed owner address (20 bytes). */
  getOwner: () => Promise<Address>
  /**
   * Download and decrypt payload (requires encryption key).
   * @param encryptionKey - 32-byte encryption key.
   */
  downloadPayload: (
    encryptionKey: Uint8Array | string,
    options?: SequentialFeedUpdateOptions,
  ) => Promise<SequentialFeedPayloadResult>
  /**
   * Download raw payload or decrypt if encryptionKey is provided in options.
   */
  downloadRawPayload: (
    options?: SequentialFeedDownloadRawOptions,
  ) => Promise<SequentialFeedPayloadResult>
  /**
   * Download and decrypt reference (requires encryption key).
   * @param encryptionKey - 32-byte encryption key.
   */
  downloadReference: (
    encryptionKey: Uint8Array | string,
    options?: SequentialFeedUpdateOptions,
  ) => Promise<SequentialFeedReferenceResult>
}

/**
 * Sequential feed writer interface.
 */
export interface SequentialFeedWriter extends SequentialFeedReader {
  /**
   * Upload encrypted payload.
   */
  uploadPayload: (
    data: Uint8Array | string,
    options?: SequentialFeedUploadOptions,
  ) => Promise<SequentialFeedUploadResult>
  /**
   * Upload raw payload (or encrypted if encryptionKey provided in options).
   */
  uploadRawPayload: (
    data: Uint8Array | string,
    options?: SequentialFeedUploadRawOptions,
  ) => Promise<SequentialFeedUploadResult>
  /**
   * Upload a reference payload (encrypted by default).
   */
  uploadReference: (
    reference: Uint8Array | string,
    options?: SequentialFeedUploadOptions,
  ) => Promise<SequentialFeedUploadResult>
}

// ============================================================================
// Auth Status
// ============================================================================

export const AuthStatusSchema = z.object({
  authenticated: z.boolean(),
  origin: z.string().optional(),
})

/** Whether this app has a session */
export type AuthStatus = z.infer<typeof AuthStatusSchema>

// ============================================================================
// Connection Info
// ============================================================================

export const UploadModeSchema = z.enum([
  "user-stamp",
  "subsidised",
  "unavailable",
])

export type UploadMode = z.infer<typeof UploadModeSchema>

export const UploadUnavailableReasonSchema = z.enum([
  "no-stamp",
  "stamper-failed",
  "stamp-expired",
  "stamp-not-usable",
  "stamp-warming-up",
  "no-account-bus",
])

/**
 * Why a session cannot upload, when `uploadMode` is `"unavailable"`.
 *
 * - `no-stamp` — no stamp resolved: the account has no drive, or its pointers
 *   name one that is gone
 * - `stamper-failed` — the stamp resolved and the stamper still did not build.
 *   `initializeStamper` logs and returns rather than throwing, so without this
 *   the symptom is indistinguishable from having no stamp at all.
 * - `stamp-expired` — the stamp resolved, but its stored lifetime has run out
 *   (#745). The stamper builds from the record regardless, so without this the
 *   session claimed `user-stamp` and the first refused write surfaced as
 *   partition contention.
 * - `stamp-not-usable` — the stamp resolved and is not expired, but its
 *   stored record says the node does not have the batch (`exists: false`) or
 *   cannot use it (`usable: false`). Opening the drive in the identity UI
 *   refreshes the record from the chain (#765).
 * - `stamp-warming-up` — the batch is younger than the ten blocks Bee waits
 *   before stamping with one (#924)
 * - `no-account-bus` — the drive is shared between the account's devices, and
 *   this session cannot reach them: the identity site was built with no
 *   signaling server. Who writes where is agreed over that connection, so
 *   without it nothing is written. A server that cannot be reached is not
 *   reported here in advance: the upload itself fails with this reason.
 */
export type UploadUnavailableReason = z.infer<
  typeof UploadUnavailableReasonSchema
>

export const AvatarSourceSchema = z.enum(["generated"])

/**
 * Where an avatar image came from. Only `generated` — derived from the
 * identity id — exists today; a union so another kind of image could be
 * added without reshaping the value.
 */
export type AvatarSource = z.infer<typeof AvatarSourceSchema>

export const AvatarSchema = z.object({
  source: AvatarSourceSchema,
  /**
   * Renderable as an `<img>` source; a `data:` URL for generated avatars. A
   * URL rather than markup, so the shape does not assume the image is an SVG
   * the caller could regenerate.
   */
  url: z.string(),
})

/** An identity's image */
export type Avatar = z.infer<typeof AvatarSchema>

/** The dApp-visible identity, shared by the snapshot and the wire message. */
export const ConnectionIdentitySchema = z.object({
  id: z.string(),
  name: z.string(),
  address: AddressSchema,
  publicKey: CompressedPublicKeySchema.optional(),
  /**
   * The account-wide ACT key (#519): grant to this to share with the person
   * across every app they use, rather than with one app origin (`appKey`).
   * Every app the account connects can read what is granted to it — while the
   * user allows it: absent when this app's data sharing is off (#885), so an
   * app never advertises a key it cannot read with.
   */
  sharingPublicKey: CompressedPublicKeySchema.optional(),
  /**
   * The address the account's postage signer stamps with (#815). An app that
   * funds storage for the account buys a batch with this as `createBatch`'s
   * owner; the account then adopts it in the identity UI with its own key.
   * Bare hex like `address`.
   */
  postageSignerAddress: AddressSchema.optional(),
  /** Ready-to-render account avatar — every identity has one. */
  avatar: AvatarSchema,
})

export type ConnectionIdentity = z.infer<typeof ConnectionIdentitySchema>

export const ConnectionInfoSchema = z.object({
  /** Whether uploads are available (postage batch + signer key + a built stamper, or a subsidised gateway configured) */
  canUpload: z.boolean(),
  /**
   * Whether the browser gave this proxy iframe its own partitioned store
   * (Safari ITP, strict privacy settings). Reported for UI messaging only —
   * since #277 the connect popup hands the stamps and signer keys over
   * directly, so partitioning does not decide whether uploads work.
   */
  storagePartitioned: z.boolean().optional(),
  /** Current upload mode: "user-stamp" (user has postage stamp), "subsidised" (using dApp gateway), "unavailable" (no upload capability) */
  uploadMode: UploadModeSchema.optional(),
  /**
   * Why `uploadMode` is `"unavailable"`; absent whenever uploads work.
   *
   * The two causes look identical from the dApp side without it, and they
   * call for opposite responses: `"no-stamp"` is the user's to fix (buy a
   * drive), `"stamper-failed"` is ours — the stamp resolved and the write path
   * still would not build.
   *
   * Reporting it is what made the real-Safari run (#584) readable: an account
   * with no drive had been reported as a failed `window.opener` handover,
   * which is a claim about ITP rather than about the account.
   */
  uploadUnavailableReason: UploadUnavailableReasonSchema.optional(),
  /**
   * Partition of the postage batch this context currently holds (its lane).
   * `undefined` when none is held (sign-in only, pre-first-upload).
   */
  partition: z.number().int().min(0).optional(),
  /**
   * This proxy's device id — the random per-context id the partition lease and
   * the device roster identify it by, kept in the proxy's own storage.
   *
   * Exposed because whether it CHANGES is a real signal: a partitioned iframe
   * (Safari ITP) keeps it in partitioned storage, so an id that differs across
   * loads means that storage was evicted and every session is joining the
   * roster as a new device (#584, #570). Not a secret — a random uuid the
   * embedding page already shares a browser with.
   */
  deviceId: z.string().optional(),
  identity: ConnectionIdentitySchema.optional(),
  /** App-specific key derived from identity + app origin (use publicKey for ACT grantee operations) */
  appKey: z
    .object({
      address: AddressSchema,
      publicKey: CompressedPublicKeySchema,
    })
    .optional(),
  /**
   * What this app may do with the account-wide sharing key (#885). Changes
   * when the user flips a switch in Swarm ID, like a drive change does;
   * absent without a session.
   */
  permissions: AppPermissionsSchema.optional(),
  /**
   * `true` when the person has set a Bee node of their own in Swarm ID. The
   * app's subsidised gateway is not used then. The address itself stays in
   * the proxy: it is the person's, and the same on every site (#1145).
   * Absent without a session.
   */
  ownBeeNode: z.literal(true).optional(),
})

/** What the app knows of its session: who is connected and what it may do */
export type ConnectionInfo = z.infer<typeof ConnectionInfoSchema>

// ============================================================================
// App Metadata
// ============================================================================

export const AppMetadataSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().max(500).optional(),
  icon: z
    .string()
    .optional()
    .refine(
      (val) => {
        if (!val) return true
        if (!val.startsWith("data:image/")) return false
        const mimeMatch = val.match(/^data:image\/(svg\+xml|png);/)
        if (!mimeMatch) return false
        const base64Match = val.match(/base64,(.+)$/)
        if (base64Match) {
          const approximateSize = (base64Match[1].length * 3) / 4
          if (approximateSize > 4096) return false
        }
        return true
      },
      { message: "Icon must be a data URL with SVG or PNG mime type, max 4KB" },
    ),
})

/**
 * How the app introduces itself on the connect screen. The icon is an SVG or PNG
 * `data:` URL of at most 4 KB.
 */
export type AppMetadata = z.infer<typeof AppMetadataSchema>

// ============================================================================
// Button Configuration
// ============================================================================

export const ButtonConfigSchema = z
  .object({
    connectText: z.string().optional(),
    disconnectText: z.string().optional(),
    loadingText: z.string().optional(),
    backgroundColor: z.string().optional(),
    color: z.string().optional(),
    borderRadius: z.string().optional(),
    fontFamily: z.string().optional(),
    fontSize: z.string().optional(),
    fontWeight: z.union([z.string(), z.number()]).optional(),
  })
  .optional()

/**
 * How the connect button looks. The button is painted inside the cross-origin
 * iframe, where the page's own CSS cannot reach it.
 */
export interface ButtonConfig {
  /**
   * Text of the connect button
   * @defaultValue `"🔐 Login with Swarm ID"`
   */
  connectText?: string
  /**
   * Text of the disconnect button
   * @defaultValue `"🔓 Disconnect from Swarm ID"`
   */
  disconnectText?: string
  /**
   * Text while the state is not known yet
   * @defaultValue `"⏳ Loading..."`
   */
  loadingText?: string
  /** CSS background color. Default: "#dd7200" to connect, "#666" to disconnect */
  backgroundColor?: string
  /**
   * CSS text color
   * @defaultValue `"white"`
   */
  color?: string
  /**
   * CSS border-radius of the button and the iframe
   * @defaultValue `"0"`
   */
  borderRadius?: string
  /**
   * CSS font-family. The iframe resolves it, so a font only the page loads is
   * not available. Default: the iframe's own font
   */
  fontFamily?: string
  /**
   * CSS font-size. Without `containerId` the iframe is 300×50 px and clips a
   * larger button.
   * @defaultValue `"14px"`
   */
  fontSize?: string
  // A number too, since that is how a CSS weight is usually written. Without
  // it a plain-JS caller's `fontWeight: 500` fails outgoing validation at
  // `initialize()` as a bare "Invalid message format".
  /**
   * CSS font-weight
   * @defaultValue `"600"`
   */
  fontWeight?: string | number
}

// ============================================================================
// Message Types: Parent → Iframe
// ============================================================================

export const ParentIdentifyMessageSchema = z.object({
  type: z.literal("parentIdentify"),
  requestId: z.string(),
  beeApiUrl: z.string().url().optional(),
  popupMode: z.enum(["popup", "window"]).optional(),
  metadata: AppMetadataSchema,
  buttonConfig: ButtonConfigSchema,
  subsidisedGatewayUrl: z.string().url().optional(),
  permissions: PermissionsSchema.optional(),
})

export const CheckAuthMessageSchema = z.object({
  type: z.literal("checkAuth"),
  requestId: z.string(),
})

export const DisconnectMessageSchema = z.object({
  type: z.literal("disconnect"),
  requestId: z.string(),
})

export const UploadDataMessageSchema = z.object({
  type: z.literal("uploadData"),
  requestId: z.string(),
  data: z.union([z.instanceof(Uint8Array), PulledSourceSchema]),
  options: UploadOptionsSchema,
  requestOptions: RequestOptionsSchema,
  enableProgress: z.boolean().optional(),
  useWebSocket: z.boolean().optional(),
  useWorkers: z.boolean().optional(),
  workerCount: z.number().int().min(1).max(32).optional(),
  concurrency: z.number().int().min(1).max(256).optional(),
})

export const DownloadDataMessageSchema = z.object({
  type: z.literal("downloadData"),
  requestId: z.string(),
  reference: ReferenceSchema,
  options: DownloadOptionsSchema,
  requestOptions: RequestOptionsSchema,
})

export const DownloadDataStreamMessageSchema = z.object({
  type: z.literal("downloadDataStream"),
  requestId: z.string(),
  reference: ReferenceSchema,
  requestOptions: RequestOptionsSchema,
})

/**
 * The position of a folder's file among the files of `client.collection.upload`, on the pull and
 * piece messages of one; absent for a request with a single source
 */
const SourceIndexSchema = z.number().int().nonnegative().optional()

/** One piece of a pulled upload. No `data` means the source has ended */
export const UploadSourcePieceMessageSchema = z.object({
  type: z.literal("uploadSourcePiece"),
  requestId: z.string(),
  index: SourceIndexSchema,
  data: z.instanceof(Uint8Array).optional(),
})

/** Asks for one more `downloadStreamPiece` */
export const DownloadStreamPullMessageSchema = z.object({
  type: z.literal("downloadStreamPull"),
  requestId: z.string(),
})

// Derive a stable, app-scoped secret HMAC(appSecret, label) inside the iframe.
// The raw appSecret never crosses to the parent; only the derived bytes do (#520).
export const DeriveAppSecretMessageSchema = z.object({
  type: z.literal("deriveAppSecret"),
  requestId: z.string(),
  label: z.string(),
})

export const UploadFileMessageSchema = z.object({
  type: z.literal("uploadFile"),
  requestId: z.string(),
  data: z.union([z.instanceof(Uint8Array), PulledSourceSchema]),
  name: z.string().optional(),
  options: UploadOptionsSchema,
  requestOptions: RequestOptionsSchema,
  enableProgress: z.boolean().optional(),
  useWebSocket: z.boolean().optional(),
  useWorkers: z.boolean().optional(),
  workerCount: z.number().int().min(1).max(32).optional(),
  concurrency: z.number().int().min(1).max(256).optional(),
})

export const DownloadFileMessageSchema = z.object({
  type: z.literal("downloadFile"),
  requestId: z.string(),
  reference: ReferenceSchema,
  path: z.string().optional(),
  options: DownloadOptionsSchema,
  requestOptions: RequestOptionsSchema,
})

export const DownloadFileStreamMessageSchema = z.object({
  type: z.literal("downloadFileStream"),
  requestId: z.string(),
  reference: ReferenceSchema,
  path: z.string().optional(),
  requestOptions: RequestOptionsSchema,
})

export const UploadFilesMessageSchema = z.object({
  type: z.literal("uploadFiles"),
  requestId: z.string(),
  files: z.array(CollectionFileSchema),
  options: UploadFilesOptionsSchema,
  requestOptions: RequestOptionsSchema,
  enableProgress: z.boolean().optional(),
  useWorkers: z.boolean().optional(),
  workerCount: z.number().int().min(1).max(32).optional(),
})

export const ListFilesMessageSchema = z.object({
  type: z.literal("listFiles"),
  requestId: z.string(),
  reference: ReferenceSchema,
  requestOptions: RequestOptionsSchema,
})

export const UploadChunkMessageSchema = z.object({
  type: z.literal("uploadChunk"),
  requestId: z.string(),
  data: z.instanceof(Uint8Array),
  options: UploadOptionsSchema,
  requestOptions: RequestOptionsSchema,
})

export const DownloadChunkMessageSchema = z.object({
  type: z.literal("downloadChunk"),
  requestId: z.string(),
  reference: ReferenceSchema,
  options: DownloadOptionsSchema,
  requestOptions: RequestOptionsSchema,
})

export const IsConnectedMessageSchema = z.object({
  type: z.literal("isConnected"),
  requestId: z.string(),
})

export const GetNodeInfoMessageSchema = z.object({
  type: z.literal("getNodeInfo"),
  requestId: z.string(),
})

export const GsocMineMessageSchema = z.object({
  type: z.literal("gsocMine"),
  requestId: z.string(),
  targetOverlay: z.string(),
  identifier: z.string(),
  proximity: z.number().optional(),
})

export const GsocSendMessageSchema = z.object({
  type: z.literal("gsocSend"),
  requestId: z.string(),
  signer: z.string(),
  identifier: z.string(),
  data: z.instanceof(Uint8Array),
  options: UploadOptionsSchema,
  requestOptions: RequestOptionsSchema,
})

// SOC (Single Owner Chunk) Message Schemas
export const SocUploadMessageSchema = z.object({
  type: z.literal("socUpload"),
  requestId: z.string(),
  identifier: IdentifierSchema,
  data: z.instanceof(Uint8Array),
  signer: PrivateKeySchema.optional(),
  options: UploadOptionsSchema,
  requestOptions: RequestOptionsSchema,
})

export const SocRawUploadMessageSchema = z.object({
  type: z.literal("socRawUpload"),
  requestId: z.string(),
  identifier: IdentifierSchema,
  data: z.instanceof(Uint8Array),
  signer: PrivateKeySchema.optional(),
  options: UploadOptionsSchema,
  requestOptions: RequestOptionsSchema,
})

export const SocDownloadMessageSchema = z.object({
  type: z.literal("socDownload"),
  requestId: z.string(),
  owner: AddressSchema.optional(),
  identifier: IdentifierSchema,
  encryptionKey: EncryptionKeySchema,
  requestOptions: RequestOptionsSchema,
})

export const SocRawDownloadMessageSchema = z.object({
  type: z.literal("socRawDownload"),
  requestId: z.string(),
  owner: AddressSchema.optional(),
  identifier: IdentifierSchema,
  encryptionKey: EncryptionKeySchema.optional(),
  requestOptions: RequestOptionsSchema,
})

export const SocGetOwnerMessageSchema = z.object({
  type: z.literal("socGetOwner"),
  requestId: z.string(),
})

export const EpochFeedDownloadReferenceMessageSchema = z.object({
  type: z.literal("epochFeedDownloadReference"),
  requestId: z.string(),
  topic: IdentifierSchema,
  owner: AddressSchema.optional(),
  at: TimestampSchema,
  after: TimestampSchema.optional(),
  encryptionKey: EncryptionKeySchema.optional(),
  requestOptions: RequestOptionsSchema,
})

// Schema for epoch hints (used for stateless epoch calculation)
export const EpochHintsSchema = z
  .object({
    lastEpoch: z
      .object({
        start: z.string(), // Stringified bigint
        level: z.number(),
      })
      .optional(),
    lastTimestamp: z.string().optional(), // Stringified bigint
  })
  .optional()

export const EpochFeedUploadReferenceMessageSchema = z.object({
  type: z.literal("epochFeedUploadReference"),
  requestId: z.string(),
  topic: IdentifierSchema,
  signer: PrivateKeySchema.optional(),
  at: TimestampSchema,
  reference: ReferenceSchema,
  encryptionKey: EncryptionKeySchema.optional(),
  hints: EpochHintsSchema,
  batchID: DriveTargetSchema,
  requestOptions: RequestOptionsSchema,
})

export const FeedGetOwnerMessageSchema = z.object({
  type: z.literal("feedGetOwner"),
  requestId: z.string(),
})

export const SequentialFeedGetOwnerMessageSchema = z.object({
  type: z.literal("seqFeedGetOwner"),
  requestId: z.string(),
})

export const SequentialFeedDownloadPayloadMessageSchema = z.object({
  type: z.literal("seqFeedDownloadPayload"),
  requestId: z.string(),
  topic: IdentifierSchema,
  owner: AddressSchema.optional(),
  index: FeedIndexSchema.optional(),
  at: TimestampSchema.optional(),
  hasTimestamp: z.boolean().optional(),
  lookupTimeoutMs: z.number().optional(),
  encryptionKey: EncryptionKeySchema,
  requestOptions: RequestOptionsSchema,
})

export const SequentialFeedDownloadRawPayloadMessageSchema = z.object({
  type: z.literal("seqFeedDownloadRawPayload"),
  requestId: z.string(),
  topic: IdentifierSchema,
  owner: AddressSchema.optional(),
  index: FeedIndexSchema.optional(),
  at: TimestampSchema.optional(),
  hasTimestamp: z.boolean().optional(),
  lookupTimeoutMs: z.number().optional(),
  encryptionKey: EncryptionKeySchema.optional(),
  requestOptions: RequestOptionsSchema,
})

export const SequentialFeedDownloadReferenceMessageSchema = z.object({
  type: z.literal("seqFeedDownloadReference"),
  requestId: z.string(),
  topic: IdentifierSchema,
  owner: AddressSchema.optional(),
  index: FeedIndexSchema.optional(),
  at: TimestampSchema.optional(),
  hasTimestamp: z.boolean().optional(),
  lookupTimeoutMs: z.number().optional(),
  encryptionKey: EncryptionKeySchema,
  requestOptions: RequestOptionsSchema,
})

export const SequentialFeedUploadPayloadMessageSchema = z.object({
  type: z.literal("seqFeedUploadPayload"),
  requestId: z.string(),
  topic: IdentifierSchema,
  signer: PrivateKeySchema.optional(),
  data: z.instanceof(Uint8Array),
  index: FeedIndexSchema.optional(),
  at: TimestampSchema.optional(),
  hasTimestamp: z.boolean().optional(),
  lookupTimeoutMs: z.number().optional(),
  options: UploadOptionsSchema,
  requestOptions: RequestOptionsSchema,
})

export const SequentialFeedUploadRawPayloadMessageSchema = z.object({
  type: z.literal("seqFeedUploadRawPayload"),
  requestId: z.string(),
  topic: IdentifierSchema,
  signer: PrivateKeySchema.optional(),
  data: z.instanceof(Uint8Array),
  index: FeedIndexSchema.optional(),
  at: TimestampSchema.optional(),
  hasTimestamp: z.boolean().optional(),
  lookupTimeoutMs: z.number().optional(),
  encryptionKey: EncryptionKeySchema.optional(),
  options: UploadOptionsSchema,
  requestOptions: RequestOptionsSchema,
})

export const SequentialFeedUploadReferenceMessageSchema = z.object({
  type: z.literal("seqFeedUploadReference"),
  requestId: z.string(),
  topic: IdentifierSchema,
  signer: PrivateKeySchema.optional(),
  reference: ReferenceSchema,
  index: FeedIndexSchema.optional(),
  at: TimestampSchema.optional(),
  hasTimestamp: z.boolean().optional(),
  lookupTimeoutMs: z.number().optional(),
  options: UploadOptionsSchema,
  requestOptions: RequestOptionsSchema,
})

// Feed Manifest Message Schema
export const CreateFeedManifestMessageSchema = z.object({
  type: z.literal("createFeedManifest"),
  requestId: z.string(),
  topic: IdentifierSchema,
  owner: AddressSchema.optional(),
  uploadOptions: UploadOptionsSchema,
  requestOptions: RequestOptionsSchema,
})

// ACT (Access Control Tries) Message Schemas
export const ActUploadDataMessageSchema = z.object({
  type: z.literal("actUploadData"),
  requestId: z.string(),
  data: z.union([z.instanceof(Uint8Array), PulledSourceSchema]),
  grantees: z.array(z.string()), // Compressed public keys (33 bytes = 66 hex chars)
  options: ActUploadOptionsSchema,
  requestOptions: RequestOptionsSchema,
  enableProgress: z.boolean().optional(),
  useWebSocket: z.boolean().optional(),
  useWorkers: z.boolean().optional(),
  workerCount: z.number().int().min(1).max(32).optional(),
  concurrency: z.number().int().min(1).max(256).optional(),
})

export const ActDownloadDataMessageSchema = z.object({
  type: z.literal("actDownloadData"),
  requestId: z.string(),
  encryptedReference: ReferenceSchema,
  historyReference: ReferenceSchema,
  publisherPubKey: z.string(), // Compressed public key (33 bytes = 66 hex chars)
  timestamp: z.number().optional(), // Optional: specific ACT version
  requestOptions: RequestOptionsSchema,
})

export const ActDownloadDataStreamMessageSchema = z.object({
  type: z.literal("actDownloadDataStream"),
  requestId: z.string(),
  encryptedReference: ReferenceSchema,
  historyReference: ReferenceSchema,
  publisherPubKey: z.string(), // Compressed public key (33 bytes = 66 hex chars)
  timestamp: z.number().optional(), // Optional: specific ACT version
  requestOptions: RequestOptionsSchema,
})

export const ActAddGranteesMessageSchema = z.object({
  type: z.literal("actAddGrantees"),
  requestId: z.string(),
  historyReference: ReferenceSchema,
  grantees: z.array(z.string()), // Compressed public keys to add
  batchID: DriveTargetSchema,
  requestOptions: RequestOptionsSchema,
})

export const ActRevokeGranteesMessageSchema = z.object({
  type: z.literal("actRevokeGrantees"),
  requestId: z.string(),
  historyReference: ReferenceSchema,
  encryptedReference: ReferenceSchema, // Needed for key rotation
  revokeGrantees: z.array(z.string()), // Compressed public keys to revoke
  batchID: DriveTargetSchema,
  requestOptions: RequestOptionsSchema,
})

export const ActGetGranteesMessageSchema = z.object({
  type: z.literal("actGetGrantees"),
  requestId: z.string(),
  historyReference: ReferenceSchema,
  requestOptions: RequestOptionsSchema,
})

export const GetPostageBatchMessageSchema = z.object({
  type: z.literal("getPostageBatch"),
  requestId: z.string(),
  requestOptions: RequestOptionsSchema,
})

export const GetDrivesMessageSchema = z.object({
  type: z.literal("getDrives"),
  requestId: z.string(),
  requestOptions: RequestOptionsSchema,
})

export const GetPermissionsMessageSchema = z.object({
  type: z.literal("getPermissions"),
  requestId: z.string(),
})

export const GetDriveCapacityMessageSchema = z.object({
  type: z.literal("getDriveCapacity"),
  requestId: z.string(),
  batchID: DriveTargetSchema,
  redundancyLevel: RedundancyLevelSchema.optional(),
})

export const FitProbabilityMessageSchema = z.object({
  type: z.literal("fitProbability"),
  requestId: z.string(),
  bytes: z.number().int().min(0),
  batchID: DriveTargetSchema,
  encrypt: z.boolean().optional(),
  redundancyLevel: RedundancyLevelSchema.optional(),
})

/**
 * Ask the user for more (#711): the proxy opens the permissions popup and
 * answers once it closes, or at once with `opened: false` when the browser
 * blocked it, so the client can open it from the parent instead.
 */
export const RequestPermissionsMessageSchema = z.object({
  type: z.literal("requestPermissions"),
  requestId: z.string(),
  permissions: PermissionsSchema,
  popupMode: z.enum(["popup", "window"]).optional(),
  requestOptions: RequestOptionsSchema,
})

export const ConnectMessageSchema = z.object({
  type: z.literal("connect"),
  requestId: z.string(),
  popupMode: z.enum(["popup", "window"]).optional(),
})

/**
 * Stop the request `requestId` names. Gets no answer: the client has
 * already rejected that request with `aborted`.
 */
export const AbortRequestMessageSchema = z.object({
  type: z.literal("abortRequest"),
  requestId: z.string(),
})

export const ParentToIframeMessageSchema = z.discriminatedUnion("type", [
  ParentIdentifyMessageSchema,
  AbortRequestMessageSchema,
  UploadSourcePieceMessageSchema,
  DownloadStreamPullMessageSchema,
  CheckAuthMessageSchema,
  DisconnectMessageSchema,
  UploadDataMessageSchema,
  DownloadDataMessageSchema,
  DownloadDataStreamMessageSchema,
  DeriveAppSecretMessageSchema,
  UploadFileMessageSchema,
  DownloadFileMessageSchema,
  DownloadFileStreamMessageSchema,
  UploadFilesMessageSchema,
  ListFilesMessageSchema,
  UploadChunkMessageSchema,
  DownloadChunkMessageSchema,
  IsConnectedMessageSchema,
  GetNodeInfoMessageSchema,
  GsocMineMessageSchema,
  GsocSendMessageSchema,
  SocUploadMessageSchema,
  SocRawUploadMessageSchema,
  SocDownloadMessageSchema,
  SocRawDownloadMessageSchema,
  SocGetOwnerMessageSchema,
  EpochFeedDownloadReferenceMessageSchema,
  EpochFeedUploadReferenceMessageSchema,
  FeedGetOwnerMessageSchema,
  SequentialFeedGetOwnerMessageSchema,
  SequentialFeedDownloadPayloadMessageSchema,
  SequentialFeedDownloadRawPayloadMessageSchema,
  SequentialFeedDownloadReferenceMessageSchema,
  SequentialFeedUploadPayloadMessageSchema,
  SequentialFeedUploadRawPayloadMessageSchema,
  SequentialFeedUploadReferenceMessageSchema,
  CreateFeedManifestMessageSchema,
  ActUploadDataMessageSchema,
  ActDownloadDataMessageSchema,
  ActDownloadDataStreamMessageSchema,
  ActAddGranteesMessageSchema,
  ActRevokeGranteesMessageSchema,
  ActGetGranteesMessageSchema,
  GetPostageBatchMessageSchema,
  GetDrivesMessageSchema,
  GetPermissionsMessageSchema,
  FitProbabilityMessageSchema,
  GetDriveCapacityMessageSchema,
  ConnectMessageSchema,
  RequestPermissionsMessageSchema,
])

export type ParentIdentifyMessage = z.infer<typeof ParentIdentifyMessageSchema>
export type CheckAuthMessage = z.infer<typeof CheckAuthMessageSchema>
export type DisconnectMessage = z.infer<typeof DisconnectMessageSchema>
export type UploadDataMessage = z.infer<typeof UploadDataMessageSchema>
export type DownloadDataMessage = z.infer<typeof DownloadDataMessageSchema>
export type DownloadDataStreamMessage = z.infer<
  typeof DownloadDataStreamMessageSchema
>
export type PulledSource = z.infer<typeof PulledSourceSchema>
export type DeriveAppSecretMessage = z.infer<
  typeof DeriveAppSecretMessageSchema
>
export type UploadFileMessage = z.infer<typeof UploadFileMessageSchema>
export type DownloadFileMessage = z.infer<typeof DownloadFileMessageSchema>
export type DownloadFileStreamMessage = z.infer<
  typeof DownloadFileStreamMessageSchema
>
export type UploadFilesMessage = z.infer<typeof UploadFilesMessageSchema>
export type ListFilesMessage = z.infer<typeof ListFilesMessageSchema>
export type UploadChunkMessage = z.infer<typeof UploadChunkMessageSchema>
export type DownloadChunkMessage = z.infer<typeof DownloadChunkMessageSchema>
export type IsConnectedMessage = z.infer<typeof IsConnectedMessageSchema>
export type GetNodeInfoMessage = z.infer<typeof GetNodeInfoMessageSchema>
export type GsocMineMessage = z.infer<typeof GsocMineMessageSchema>
export type GsocSendMessage = z.infer<typeof GsocSendMessageSchema>
export type SocUploadMessage = z.infer<typeof SocUploadMessageSchema>
export type SocRawUploadMessage = z.infer<typeof SocRawUploadMessageSchema>
export type SocDownloadMessage = z.infer<typeof SocDownloadMessageSchema>
export type SocRawDownloadMessage = z.infer<typeof SocRawDownloadMessageSchema>
export type SocGetOwnerMessage = z.infer<typeof SocGetOwnerMessageSchema>
export type EpochFeedDownloadReferenceMessage = z.infer<
  typeof EpochFeedDownloadReferenceMessageSchema
>
export type EpochFeedUploadReferenceMessage = z.infer<
  typeof EpochFeedUploadReferenceMessageSchema
>
export type FeedGetOwnerMessage = z.infer<typeof FeedGetOwnerMessageSchema>
export type SequentialFeedGetOwnerMessage = z.infer<
  typeof SequentialFeedGetOwnerMessageSchema
>
export type SequentialFeedDownloadPayloadMessage = z.infer<
  typeof SequentialFeedDownloadPayloadMessageSchema
>
export type SequentialFeedDownloadRawPayloadMessage = z.infer<
  typeof SequentialFeedDownloadRawPayloadMessageSchema
>
export type SequentialFeedDownloadReferenceMessage = z.infer<
  typeof SequentialFeedDownloadReferenceMessageSchema
>
export type SequentialFeedUploadPayloadMessage = z.infer<
  typeof SequentialFeedUploadPayloadMessageSchema
>
export type SequentialFeedUploadRawPayloadMessage = z.infer<
  typeof SequentialFeedUploadRawPayloadMessageSchema
>
export type SequentialFeedUploadReferenceMessage = z.infer<
  typeof SequentialFeedUploadReferenceMessageSchema
>
export type CreateFeedManifestMessage = z.infer<
  typeof CreateFeedManifestMessageSchema
>
export type ActUploadDataMessage = z.infer<typeof ActUploadDataMessageSchema>
export type ActDownloadDataMessage = z.infer<
  typeof ActDownloadDataMessageSchema
>
export type ActDownloadDataStreamMessage = z.infer<
  typeof ActDownloadDataStreamMessageSchema
>
export type ActAddGranteesMessage = z.infer<typeof ActAddGranteesMessageSchema>
export type ActRevokeGranteesMessage = z.infer<
  typeof ActRevokeGranteesMessageSchema
>
export type ActGetGranteesMessage = z.infer<typeof ActGetGranteesMessageSchema>
export type GetPostageBatchMessage = z.infer<
  typeof GetPostageBatchMessageSchema
>
export type GetDrivesMessage = z.infer<typeof GetDrivesMessageSchema>
export type GetPermissionsMessage = z.infer<typeof GetPermissionsMessageSchema>
export type FitProbabilityMessage = z.infer<typeof FitProbabilityMessageSchema>
export type GetDriveCapacityMessage = z.infer<
  typeof GetDriveCapacityMessageSchema
>
export type ConnectMessage = z.infer<typeof ConnectMessageSchema>
export type RequestPermissionsMessage = z.infer<
  typeof RequestPermissionsMessageSchema
>
export type ParentToIframeMessage = z.infer<typeof ParentToIframeMessageSchema>

// ============================================================================
// Message Types: Iframe → Parent
// ============================================================================

export const ProxyReadyMessageSchema = z.object({
  type: z.literal("proxyReady"),
  authenticated: z.boolean(),
  parentOrigin: z.string(),
  /**
   * Whether the iframe can read the trusted domain's first-party store, which
   * decides which transport `connect()` can use (#613). Optional so an older
   * deployed proxy stays wire-compatible; absent reads as "not proven shared",
   * and the client delegates, which works in both modes.
   */
  storageShared: z.boolean().optional(),
})

export const InitErrorMessageSchema = z.object({
  type: z.literal("initError"),
  error: z.string(),
})

export const AuthStatusResponseMessageSchema = z.object({
  type: z.literal("authStatusResponse"),
  requestId: z.string(),
  authenticated: z.boolean(),
  origin: z.string().optional(),
})

export const DisconnectResponseMessageSchema = z.object({
  type: z.literal("disconnectResponse"),
  requestId: z.string(),
  success: z.boolean(),
})

export const AuthSuccessMessageSchema = z.object({
  type: z.literal("authSuccess"),
  origin: z.string(),
})

export const UploadDataResponseMessageSchema = z.object({
  type: z.literal("uploadDataResponse"),
  requestId: z.string(),
  stampedChunks: StampedChunksSchema,
  reference: ReferenceSchema,
  tagUid: z.number().optional(),
})

export const DownloadDataResponseMessageSchema = z.object({
  type: z.literal("downloadDataResponse"),
  requestId: z.string(),
  data: z.instanceof(Uint8Array),
})

/** The content exists; its bytes follow as they are pulled */
export const DownloadDataStreamResponseMessageSchema = z.object({
  type: z.literal("downloadDataStreamResponse"),
  requestId: z.string(),
  size: z.number().int().nonnegative(),
})

/** Asks for one more `uploadSourcePiece` */
export const UploadSourcePullMessageSchema = z.object({
  type: z.literal("uploadSourcePull"),
  requestId: z.string(),
  index: SourceIndexSchema,
})

/**
 * A write on `requestId` is waiting for its drive (a lane of it, or the
 * context of its browser that leads). Said once the wait has lasted
 * `REQUEST_QUEUED_ANNOUNCE_DELAY_MS` and on a beat while it goes on; the
 * client's timeout does not run meanwhile. A write that gets its drive
 * sooner is never said to be queued
 */
export const RequestQueuedMessageSchema = z.object({
  type: z.literal("requestQueued"),
  requestId: z.string(),
})

/**
 * The write on `requestId`, said to be queued, has its drive: the client's
 * timeout resumes with what the write's active time before the wait left of
 * it. The client ignores it for a request not said to be queued
 */
export const RequestStartedMessageSchema = z.object({
  type: z.literal("requestStarted"),
  requestId: z.string(),
})

/** One piece of a streaming download. No `data` means the content has ended */
export const DownloadStreamPieceMessageSchema = z.object({
  type: z.literal("downloadStreamPiece"),
  requestId: z.string(),
  data: z.instanceof(Uint8Array).optional(),
})

export const DeriveAppSecretResponseMessageSchema = z.object({
  type: z.literal("deriveAppSecretResponse"),
  requestId: z.string(),
  secret: z.instanceof(Uint8Array),
})

export const UploadFileResponseMessageSchema = z.object({
  type: z.literal("uploadFileResponse"),
  requestId: z.string(),
  stampedChunks: StampedChunksSchema,
  reference: ReferenceSchema,
  tagUid: z.number().optional(),
})

export const DownloadFileResponseMessageSchema = z.object({
  type: z.literal("downloadFileResponse"),
  requestId: z.string(),
  name: z.string(),
  data: z.instanceof(Uint8Array),
})

/** The file exists; its bytes follow as they are pulled */
export const DownloadFileStreamResponseMessageSchema = z.object({
  type: z.literal("downloadFileStreamResponse"),
  requestId: z.string(),
  name: z.string(),
  size: z.number().int().nonnegative(),
})

export const UploadFilesResponseMessageSchema = z.object({
  type: z.literal("uploadFilesResponse"),
  requestId: z.string(),
  stampedChunks: StampedChunksSchema,
  reference: ReferenceSchema,
  tagUid: z.number().optional(),
})

export const ListFilesResponseMessageSchema = z.object({
  type: z.literal("listFilesResponse"),
  requestId: z.string(),
  entries: z.array(CollectionEntrySchema),
})

export const UploadChunkResponseMessageSchema = z.object({
  type: z.literal("uploadChunkResponse"),
  requestId: z.string(),
  stampedChunks: StampedChunksSchema,
  reference: ReferenceSchema,
})

export const DownloadChunkResponseMessageSchema = z.object({
  type: z.literal("downloadChunkResponse"),
  requestId: z.string(),
  data: z.instanceof(Uint8Array),
})

export const UploadProgressMessageSchema = z.object({
  type: z.literal("uploadProgress"),
  requestId: z.string(),
  total: z.number(),
  processed: z.number(),
})

export const SwarmIdErrorCodeSchema = z.enum([
  "not-authenticated",
  "upload-unavailable",
  "drive-not-granted",
  "permission-denied",
  "partition-contended",
  "lease-lost",
  "bee-rejected",
  "network",
  "timeout",
  "aborted",
  "invalid-request",
  "invalid-state",
  "init-failed",
  "popup-blocked",
  "internal",
])
/**
 * Why a request failed, as a dApp can branch on it (#761). `error.message`
 * carries the text as before; the code is the stable part.
 *
 * - `not-authenticated` — no session for this origin
 * - `upload-unavailable` — the session refuses to stamp; `reason` says why,
 *   in the same vocabulary as `ConnectionInfo.uploadUnavailableReason`
 * - `drive-not-granted` — the write names a drive this app was not granted
 * - `permission-denied` — the call needs the account-wide sharing key and the
 *   user has not allowed this app to use it that way; `permission` names the
 *   switch (#885). Ask with `requestPermissions()`, or check `getPermissions()`
 *   first
 * - `partition-contended` — every partition of the batch is held by other
 *   devices and none yielded in time. A session that could not ask them at
 *   all fails as `upload-unavailable` with `no-account-bus` instead
 * - `lease-lost` — this device's partition was reclaimed mid-write
 * - `bee-rejected` — Bee or the gateway answered with a non-2xx status:
 *   `status`, `beeMessage` and `url` say which
 * - `network` — the request never got a response (a CORS preflight refusal
 *   shows as this)
 * - `timeout` — a deadline: the proxy's, or the client's round trip
 * - `aborted` — the call's own `signal` aborted it
 * - `invalid-request` — the message or an argument failed validation
 * - `invalid-state` — the client cannot take the call in its current state:
 *   `initialize()` has not resolved, was already called, or `destroy()` ran;
 *   a call (or an `initialize()`) still pending when `destroy()` runs rejects
 *   with it too
 * - `init-failed` — the proxy iframe did not come up: it failed to load, the
 *   proxy refused the origin, or it did not answer within
 *   `initializationTimeout`
 * - `popup-blocked` — the browser blocked the authentication popup `connect()`
 *   opens (not called from a user gesture, or a blocker)
 * - `internal` — anything else, message preserved
 */
export type SwarmIdErrorCode = z.infer<typeof SwarmIdErrorCodeSchema>

export const WireErrorSchema = z.object({
  error: z.string(),
  // Degrade, never drop: the client ships in dApps and meets whatever the
  // trusted domain runs (#662). A newer proxy's code or reason must land as
  // `internal` / no reason with the message intact, not as a message the
  // schema rejects and a request that never settles.
  code: SwarmIdErrorCodeSchema.catch("internal"),
  reason: UploadUnavailableReasonSchema.optional().catch(undefined),
  permission: PermissionNameSchema.optional().catch(undefined),
  status: z.number().int().optional(),
  beeMessage: z.string().optional(),
  url: z.string().optional(),
})
/** The fields of a `SwarmIdError` as they cross the bridge */
export type WireError = z.infer<typeof WireErrorSchema>

export const ErrorMessageSchema = WireErrorSchema.extend({
  type: z.literal("error"),
  requestId: z.string(),
})

export const ConnectionInfoChangedMessageSchema = z.object({
  type: z.literal("connectionInfoChanged"),
  /**
   * The app's drives changed with this one (#933): one joined or left the
   * grant, the primary moved, a lane moved, a drive ran out. Set on the first
   * snapshot too. Carried on the message a client already knows rather than
   * sent as one of its own, so a client older than the flag drops the key
   * and nothing else; the client calls `onDrivesChange` after
   * `onConnectionChange` when it is set.
   */
  drivesChanged: z.boolean().optional(),
  canUpload: z.boolean(),
  storagePartitioned: z.boolean().optional(),
  uploadMode: UploadModeSchema.optional(),
  /**
   * Tolerant on purpose: a reason this lib does not know degrades to
   * `undefined` instead of failing the message. The client drops a
   * `connectionInfoChanged` it cannot parse, and if that is the first one
   * after `proxyReady`, `initialize()` rejects on its timeout — so one
   * unrecognised enum member would stop the dApp starting at all. Reachable
   * through deploy-cache skew alone: an older proxy (#616–#642) can emit a value this lib
   * does not know.
   */
  uploadUnavailableReason:
    UploadUnavailableReasonSchema.optional().catch(undefined),
  deviceId: z.string().optional(),
  identity: ConnectionIdentitySchema.optional(),
  appKey: z
    .object({
      address: AddressSchema,
      publicKey: CompressedPublicKeySchema,
    })
    .optional(),
  partition: z.number().int().min(0).optional(),
  permissions: AppPermissionsSchema.optional(),
  ownBeeNode: z.literal(true).optional(),
})

export const ConnectResponseMessageSchema = z.object({
  type: z.literal("connectResponse"),
  requestId: z.string(),
  success: z.boolean(),
})

export const IsConnectedResponseMessageSchema = z.object({
  type: z.literal("isConnectedResponse"),
  requestId: z.string(),
  connected: z.boolean(),
})

export const GetNodeInfoResponseMessageSchema = z.object({
  type: z.literal("getNodeInfoResponse"),
  requestId: z.string(),
  beeMode: z.string(),
  chequebookEnabled: z.boolean(),
  swapEnabled: z.boolean(),
})

export const GsocMineResponseMessageSchema = z.object({
  type: z.literal("gsocMineResponse"),
  requestId: z.string(),
  signer: z.string(),
})

export const GsocSendResponseMessageSchema = z.object({
  type: z.literal("gsocSendResponse"),
  requestId: z.string(),
  stampedChunks: StampedChunksSchema,
  reference: ReferenceSchema,
  tagUid: z.number().optional(),
})

export const SocUploadResponseMessageSchema = z.object({
  type: z.literal("socUploadResponse"),
  requestId: z.string(),
  stampedChunks: StampedChunksSchema,
  reference: ReferenceSchema,
  tagUid: z.number().optional(),
  encryptionKey: z.string().optional(),
  owner: AddressSchema,
})

export const SocRawUploadResponseMessageSchema = z.object({
  type: z.literal("socRawUploadResponse"),
  requestId: z.string(),
  stampedChunks: StampedChunksSchema,
  reference: ReferenceSchema,
  tagUid: z.number().optional(),
  encryptionKey: z.string().optional(),
  owner: AddressSchema,
})

export const SocDownloadResponseMessageSchema = z.object({
  type: z.literal("socDownloadResponse"),
  requestId: z.string(),
  data: z.instanceof(Uint8Array),
  identifier: IdentifierSchema,
  signature: SignatureSchema,
  span: z.number(),
  payload: z.instanceof(Uint8Array),
  address: ReferenceSchema,
  owner: AddressSchema,
})

export const SocRawDownloadResponseMessageSchema = z.object({
  type: z.literal("socRawDownloadResponse"),
  requestId: z.string(),
  data: z.instanceof(Uint8Array),
  identifier: IdentifierSchema,
  signature: SignatureSchema,
  span: z.number(),
  payload: z.instanceof(Uint8Array),
  address: ReferenceSchema,
  owner: AddressSchema,
})

export const SocGetOwnerResponseMessageSchema = z.object({
  type: z.literal("socGetOwnerResponse"),
  requestId: z.string(),
  owner: AddressSchema,
})

export const EpochFeedDownloadReferenceResponseMessageSchema = z.object({
  type: z.literal("epochFeedDownloadReferenceResponse"),
  requestId: z.string(),
  reference: ReferenceSchema.optional(),
})

export const EpochFeedUploadReferenceResponseMessageSchema = z.object({
  type: z.literal("epochFeedUploadReferenceResponse"),
  requestId: z.string(),
  stampedChunks: StampedChunksSchema,
  socAddress: ReferenceSchema,
  encryptionKey: EncryptionKeySchema.optional(),
  // Epoch info for next update (stateless hints)
  epoch: z.object({
    start: z.string(), // Stringified bigint
    level: z.number(),
  }),
  timestamp: z.string(), // Stringified bigint
})

export const FeedGetOwnerResponseMessageSchema = z.object({
  type: z.literal("feedGetOwnerResponse"),
  requestId: z.string(),
  owner: AddressSchema,
})

export const SequentialFeedGetOwnerResponseMessageSchema = z.object({
  type: z.literal("seqFeedGetOwnerResponse"),
  requestId: z.string(),
  owner: AddressSchema,
})

export const SequentialFeedDownloadPayloadResponseMessageSchema = z.object({
  type: z.literal("seqFeedDownloadPayloadResponse"),
  requestId: z.string(),
  payload: z.instanceof(Uint8Array),
  timestamp: z.number().optional(),
  feedIndex: z.string(),
  feedIndexNext: z.string(),
})

export const SequentialFeedDownloadRawPayloadResponseMessageSchema = z.object({
  type: z.literal("seqFeedDownloadRawPayloadResponse"),
  requestId: z.string(),
  payload: z.instanceof(Uint8Array),
  timestamp: z.number().optional(),
  feedIndex: z.string(),
  feedIndexNext: z.string(),
})

export const SequentialFeedDownloadReferenceResponseMessageSchema = z.object({
  type: z.literal("seqFeedDownloadReferenceResponse"),
  requestId: z.string(),
  reference: ReferenceSchema,
  feedIndex: z.string(),
  feedIndexNext: z.string(),
})

export const SequentialFeedUploadPayloadResponseMessageSchema = z.object({
  type: z.literal("seqFeedUploadPayloadResponse"),
  requestId: z.string(),
  stampedChunks: StampedChunksSchema,
  reference: ReferenceSchema,
  feedIndex: z.string(),
  owner: AddressSchema,
  encryptionKey: z.string().optional(),
  tagUid: z.number().optional(),
})

export const SequentialFeedUploadRawPayloadResponseMessageSchema = z.object({
  type: z.literal("seqFeedUploadRawPayloadResponse"),
  requestId: z.string(),
  stampedChunks: StampedChunksSchema,
  reference: ReferenceSchema,
  feedIndex: z.string(),
  owner: AddressSchema,
  encryptionKey: z.string().optional(),
  tagUid: z.number().optional(),
})

export const SequentialFeedUploadReferenceResponseMessageSchema = z.object({
  type: z.literal("seqFeedUploadReferenceResponse"),
  requestId: z.string(),
  stampedChunks: StampedChunksSchema,
  reference: ReferenceSchema,
  feedIndex: z.string(),
  owner: AddressSchema,
  encryptionKey: z.string().optional(),
  tagUid: z.number().optional(),
})

// Feed Manifest Response Schema
export const CreateFeedManifestResponseMessageSchema = z.object({
  type: z.literal("createFeedManifestResponse"),
  requestId: z.string(),
  stampedChunks: StampedChunksSchema,
  reference: ReferenceSchema,
})

// ACT Response Message Schemas
export const ActUploadDataResponseMessageSchema = z.object({
  type: z.literal("actUploadDataResponse"),
  requestId: z.string(),
  stampedChunks: StampedChunksSchema,
  encryptedReference: ReferenceSchema,
  historyReference: ReferenceSchema,
  granteeListReference: ReferenceSchema,
  publisherPubKey: z.string(), // Compressed public key
  actReference: ReferenceSchema,
  tagUid: z.number().optional(),
})

export const ActDownloadDataStreamResponseMessageSchema = z.object({
  type: z.literal("actDownloadDataStreamResponse"),
  requestId: z.string(),
  size: z.number().int().nonnegative(),
})

export const ActDownloadDataResponseMessageSchema = z.object({
  type: z.literal("actDownloadDataResponse"),
  requestId: z.string(),
  data: z.instanceof(Uint8Array),
})

export const ActAddGranteesResponseMessageSchema = z.object({
  type: z.literal("actAddGranteesResponse"),
  requestId: z.string(),
  stampedChunks: StampedChunksSchema,
  historyReference: ReferenceSchema,
  granteeListReference: ReferenceSchema,
  actReference: ReferenceSchema,
})

export const ActRevokeGranteesResponseMessageSchema = z.object({
  type: z.literal("actRevokeGranteesResponse"),
  requestId: z.string(),
  stampedChunks: StampedChunksSchema,
  encryptedReference: ReferenceSchema,
  historyReference: ReferenceSchema,
  granteeListReference: ReferenceSchema,
  actReference: ReferenceSchema,
})

export const ActGetGranteesResponseMessageSchema = z.object({
  type: z.literal("actGetGranteesResponse"),
  requestId: z.string(),
  grantees: z.array(z.string()),
})

export const GetPostageBatchResponseMessageSchema = z.object({
  type: z.literal("getPostageBatchResponse"),
  requestId: z.string(),
  postageBatch: PostageBatchSchema.optional(),
})

export const GetDrivesResponseMessageSchema = z.object({
  type: z.literal("getDrivesResponse"),
  requestId: z.string(),
  drives: z.array(DriveSchema),
})

export const GetPermissionsResponseMessageSchema = z.object({
  type: z.literal("getPermissionsResponse"),
  requestId: z.string(),
  permissions: AppPermissionsSchema,
})

export const GetDriveCapacityResponseMessageSchema = z.object({
  type: z.literal("getDriveCapacityResponse"),
  requestId: z.string(),
  /** Absent for a scratch drive, whose partitions wrap instead of filling */
  capacity: DriveCapacitySchema.optional(),
})

export const FitProbabilityResponseMessageSchema = z.object({
  type: z.literal("fitProbabilityResponse"),
  requestId: z.string(),
  probability: z.number().min(0).max(1),
})

export const RequestPermissionsResponseMessageSchema = z.object({
  type: z.literal("requestPermissionsResponse"),
  requestId: z.string(),
  /** False when the browser blocked the proxy's popup */
  opened: z.boolean(),
})

export const IframeToParentMessageSchema = z.discriminatedUnion("type", [
  ProxyReadyMessageSchema,
  InitErrorMessageSchema,
  AuthStatusResponseMessageSchema,
  DisconnectResponseMessageSchema,
  AuthSuccessMessageSchema,
  UploadDataResponseMessageSchema,
  DownloadDataResponseMessageSchema,
  DownloadDataStreamResponseMessageSchema,
  UploadSourcePullMessageSchema,
  DownloadStreamPieceMessageSchema,
  RequestQueuedMessageSchema,
  RequestStartedMessageSchema,
  DeriveAppSecretResponseMessageSchema,
  UploadFileResponseMessageSchema,
  DownloadFileResponseMessageSchema,
  DownloadFileStreamResponseMessageSchema,
  UploadFilesResponseMessageSchema,
  ListFilesResponseMessageSchema,
  UploadChunkResponseMessageSchema,
  DownloadChunkResponseMessageSchema,
  UploadProgressMessageSchema,
  ErrorMessageSchema,
  ConnectionInfoChangedMessageSchema,
  ConnectResponseMessageSchema,
  IsConnectedResponseMessageSchema,
  GetNodeInfoResponseMessageSchema,
  GsocMineResponseMessageSchema,
  GsocSendResponseMessageSchema,
  SocUploadResponseMessageSchema,
  SocRawUploadResponseMessageSchema,
  SocDownloadResponseMessageSchema,
  SocRawDownloadResponseMessageSchema,
  SocGetOwnerResponseMessageSchema,
  EpochFeedDownloadReferenceResponseMessageSchema,
  EpochFeedUploadReferenceResponseMessageSchema,
  FeedGetOwnerResponseMessageSchema,
  SequentialFeedGetOwnerResponseMessageSchema,
  SequentialFeedDownloadPayloadResponseMessageSchema,
  SequentialFeedDownloadRawPayloadResponseMessageSchema,
  SequentialFeedDownloadReferenceResponseMessageSchema,
  SequentialFeedUploadPayloadResponseMessageSchema,
  SequentialFeedUploadRawPayloadResponseMessageSchema,
  SequentialFeedUploadReferenceResponseMessageSchema,
  CreateFeedManifestResponseMessageSchema,
  ActUploadDataResponseMessageSchema,
  ActDownloadDataResponseMessageSchema,
  ActDownloadDataStreamResponseMessageSchema,
  ActAddGranteesResponseMessageSchema,
  ActRevokeGranteesResponseMessageSchema,
  ActGetGranteesResponseMessageSchema,
  GetPostageBatchResponseMessageSchema,
  GetDrivesResponseMessageSchema,
  GetPermissionsResponseMessageSchema,
  FitProbabilityResponseMessageSchema,
  GetDriveCapacityResponseMessageSchema,
  RequestPermissionsResponseMessageSchema,
])

export type ProxyReadyMessage = z.infer<typeof ProxyReadyMessageSchema>
export type InitErrorMessage = z.infer<typeof InitErrorMessageSchema>
export type AuthStatusResponseMessage = z.infer<
  typeof AuthStatusResponseMessageSchema
>
export type DisconnectResponseMessage = z.infer<
  typeof DisconnectResponseMessageSchema
>
export type AuthSuccessMessage = z.infer<typeof AuthSuccessMessageSchema>
export type UploadDataResponseMessage = z.infer<
  typeof UploadDataResponseMessageSchema
>
export type DownloadDataResponseMessage = z.infer<
  typeof DownloadDataResponseMessageSchema
>
export type DeriveAppSecretResponseMessage = z.infer<
  typeof DeriveAppSecretResponseMessageSchema
>
export type UploadFileResponseMessage = z.infer<
  typeof UploadFileResponseMessageSchema
>
export type DownloadFileResponseMessage = z.infer<
  typeof DownloadFileResponseMessageSchema
>
export type UploadFilesResponseMessage = z.infer<
  typeof UploadFilesResponseMessageSchema
>
export type ListFilesResponseMessage = z.infer<
  typeof ListFilesResponseMessageSchema
>
export type UploadChunkResponseMessage = z.infer<
  typeof UploadChunkResponseMessageSchema
>
export type DownloadChunkResponseMessage = z.infer<
  typeof DownloadChunkResponseMessageSchema
>
export type UploadProgressMessage = z.infer<typeof UploadProgressMessageSchema>
export type ErrorMessage = z.infer<typeof ErrorMessageSchema>
export type ConnectionInfoChangedMessage = z.infer<
  typeof ConnectionInfoChangedMessageSchema
>
export type ConnectResponseMessage = z.infer<
  typeof ConnectResponseMessageSchema
>
export type IsConnectedResponseMessage = z.infer<
  typeof IsConnectedResponseMessageSchema
>
export type GetNodeInfoResponseMessage = z.infer<
  typeof GetNodeInfoResponseMessageSchema
>
export type GsocMineResponseMessage = z.infer<
  typeof GsocMineResponseMessageSchema
>
export type GsocSendResponseMessage = z.infer<
  typeof GsocSendResponseMessageSchema
>
export type SocUploadResponseMessage = z.infer<
  typeof SocUploadResponseMessageSchema
>
export type SocRawUploadResponseMessage = z.infer<
  typeof SocRawUploadResponseMessageSchema
>
export type SocDownloadResponseMessage = z.infer<
  typeof SocDownloadResponseMessageSchema
>
export type SocRawDownloadResponseMessage = z.infer<
  typeof SocRawDownloadResponseMessageSchema
>
export type SocGetOwnerResponseMessage = z.infer<
  typeof SocGetOwnerResponseMessageSchema
>
export type EpochFeedDownloadReferenceResponseMessage = z.infer<
  typeof EpochFeedDownloadReferenceResponseMessageSchema
>
export type EpochFeedUploadReferenceResponseMessage = z.infer<
  typeof EpochFeedUploadReferenceResponseMessageSchema
>
export type FeedGetOwnerResponseMessage = z.infer<
  typeof FeedGetOwnerResponseMessageSchema
>
export type SequentialFeedGetOwnerResponseMessage = z.infer<
  typeof SequentialFeedGetOwnerResponseMessageSchema
>
export type SequentialFeedDownloadPayloadResponseMessage = z.infer<
  typeof SequentialFeedDownloadPayloadResponseMessageSchema
>
export type SequentialFeedDownloadRawPayloadResponseMessage = z.infer<
  typeof SequentialFeedDownloadRawPayloadResponseMessageSchema
>
export type SequentialFeedDownloadReferenceResponseMessage = z.infer<
  typeof SequentialFeedDownloadReferenceResponseMessageSchema
>
export type SequentialFeedUploadPayloadResponseMessage = z.infer<
  typeof SequentialFeedUploadPayloadResponseMessageSchema
>
export type SequentialFeedUploadRawPayloadResponseMessage = z.infer<
  typeof SequentialFeedUploadRawPayloadResponseMessageSchema
>
export type SequentialFeedUploadReferenceResponseMessage = z.infer<
  typeof SequentialFeedUploadReferenceResponseMessageSchema
>
export type CreateFeedManifestResponseMessage = z.infer<
  typeof CreateFeedManifestResponseMessageSchema
>
export type ActUploadDataResponseMessage = z.infer<
  typeof ActUploadDataResponseMessageSchema
>
export type ActDownloadDataResponseMessage = z.infer<
  typeof ActDownloadDataResponseMessageSchema
>
export type ActAddGranteesResponseMessage = z.infer<
  typeof ActAddGranteesResponseMessageSchema
>
export type ActRevokeGranteesResponseMessage = z.infer<
  typeof ActRevokeGranteesResponseMessageSchema
>
export type ActGetGranteesResponseMessage = z.infer<
  typeof ActGetGranteesResponseMessageSchema
>
export type GetPostageBatchResponseMessage = z.infer<
  typeof GetPostageBatchResponseMessageSchema
>
export type GetDrivesResponseMessage = z.infer<
  typeof GetDrivesResponseMessageSchema
>
export type IframeToParentMessage = z.infer<typeof IframeToParentMessageSchema>

// ============================================================================
// Message Types: Popup → Iframe
// ============================================================================

export const AuthDataSchema = z.object({
  secret: z.string(),
  networkSettings: NetworkSettingsSchemaV1.optional(),
  /**
   * Full synced-account projection (the `serializeSyncedAccount` wire shape:
   * no vault, no app secrets) — stamps incl. signer keys, and the
   * `derivationKey` (docs/Account-Bus.md, phase 3).
   *
   * **Required**, and that requirement is the whole of the check: a handover
   * without it produces a session that cannot upload, cannot derive a bus
   * topic, and therefore cannot be told it was revoked. Refusing it here means
   * the parse fails and the `setSecret` is ignored, so no such session is ever
   * built — no mode to carry, no branch to keep in step.
   *
   * The account also carries the identity the dApp is shown, which is why
   * there are no separate `identity*` fields.
   */
  account: SyncedAccountSchemaV1,
})

export type AuthData = z.infer<typeof AuthDataSchema>

/**
 * A partitioned session at rest (#635), under
 * {@link partitionSessionStorageKey}.
 *
 * It holds the payload the connect popup handed over — plus the deadline the
 * session was given. In full, what is now at rest for the life of the session:
 *
 * - the **app secret**, this origin's own credential;
 * - the **narrowed stamp projection** — #578 limits it to the stamps this app
 *   can spend, signer keys included;
 * - the account's **`derivationKey`**, which `serializeSyncedAccount` carries.
 *   This one is NOT app-narrowed: it derives the bus topic and envelope keys
 *   and the Swarm encryption/backup keys, so it is the most sensitive field
 *   here. `connect-handshake.ts` names the same trade-off for the in-memory
 *   handover; persisting it widens the window, not the exposure.
 *
 * The popup hands all of it over on every load today; keeping it changes the
 * window from the life of the page to the life of the session, in a store only
 * this (SwarmID origin, dApp origin) pair can read.
 *
 * `connectedUntil` is the same clock the unpartitioned path enforces from
 * shared storage, so both modes end a session on the same rule. What the
 * deadline cannot see is a revoke made while the tab was closed; a restored
 * session verifies against the account's own Swarm state for that.
 */
export const PartitionSessionSchemaV1 = z.object({
  version: z.literal(1),
  parentOrigin: z.string(),
  connectedUntil: z.number(),
  data: AuthDataSchema,
})

export type PartitionSession = z.infer<typeof PartitionSessionSchemaV1>

/**
 * The permissions popup's hand-off to a partitioned iframe (#711): the account
 * with the new grant, as the account bus would carry it. The proxy folds it
 * like any delta and narrows it back to the grant; it is not a sign-in, so
 * it touches neither the secret nor the session.
 */
export const GrantUpdatedMessageSchema = z.object({
  type: z.literal("grantUpdated"),
  appOrigin: z.string(),
  challenge: z.string(),
  delta: AccountDeltaMessageSchema,
})

export const SetSecretMessageSchema = z.object({
  type: z.literal("setSecret"),
  appOrigin: z.string(),
  challenge: z.string(),
  data: AuthDataSchema,
})

export const PopupToIframeMessageSchema = z.discriminatedUnion("type", [
  SetSecretMessageSchema,
  GrantUpdatedMessageSchema,
])

export type SetSecretMessage = z.infer<typeof SetSecretMessageSchema>
export type PopupToIframeMessage = z.infer<typeof PopupToIframeMessageSchema>

// ============================================================================
// Client Configuration
// ============================================================================

/** What `new SwarmIdClient()` takes */
export interface ClientOptions {
  /** The origin of the Swarm ID site, e.g. `https://swarm-id.snaha.net` */
  iframeOrigin: string
  /**
   * The path of the proxy page there
   * @defaultValue `"/proxy"`
   */
  iframePath?: string
  /**
   * How long a call may take, in milliseconds. A call's own
   * `requestOptions.timeout` replaces it.
   * @defaultValue `30000`
   */
  timeout?: number
  /**
   * How long `initialize()` may take, in milliseconds
   * @defaultValue `30000`
   */
  initializationTimeout?: number
  /**
   * Invoked whenever the dApp-visible ConnectionInfo changes (identity rename,
   * default-stamp change, local↔synced account migration, postage stamp added,
   * auth transitions, etc.). Fires once on initial auth check, then on every
   * effective change. The current snapshot is also available synchronously
   * via `client.connectionInfo`.
   */
  onConnectionChange?: (info: ConnectionInfo) => void
  /**
   * Invoked when the app's drives change (#933): one joins or leaves the
   * grant, the primary moves, a lane moves, a drive runs out (written to or
   * not). Fires once when the client initialises, connected or not, and then
   * on every such change, after `onConnectionChange` for the same event, so
   * a `client.drive.list()` read here is current. For a dApp that wants drive
   * changes alone, without sifting them out of every connection change.
   */
  onDrivesChange?: () => void
  /**
   * `"popup"` opens a sized window to connect in, `"window"` a full browser tab.
   * @defaultValue `"window"`
   */
  popupMode?: "popup" | "window"
  /** How the app introduces itself on the connect screen */
  metadata: AppMetadata
  /** How the connect button looks */
  buttonConfig?: ButtonConfig
  /**
   * The id of the element to put the iframe in. Without it the iframe floats over
   * the page.
   */
  containerId?: string
  /**
   * What the app asks the user for on the connect screen (#862): `drives` is
   * `"all"`, or one row per drive. Without it the app writes to the account
   * default. `dataSharing` / `writeAccess` ask for the sharing switches
   * (#885): the connect screen shows the ones not already on for the user
   * to turn on; the app can ask again later with `requestPermissions()`.
   */
  permissions?: Permissions
  /** URL of a subsidised gateway for users without postage stamps. Gateway handles stamping server-side. */
  subsidisedGatewayUrl?: string
}

export interface AuthOptions {
  masterKeyStorageKey?: string
}

/**
 * Configuration options for the connect() method.
 */
export interface ConnectOptions {
  /**
   * Override popup mode for this connect call.
   * "popup" opens a sized popup window, "window" opens a full browser tab.
   */
  popupMode?: "popup" | "window"
}

// ============================================================================
// Entity Types (derived from Zod schemas for type safety)
// ============================================================================

export type {
  Account,
  AccountSettings,
  SyncedAccount,
  ConnectedApp,
  PostageStamp,
} from "./schemas"
