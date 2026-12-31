// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * `@snaha/swarm-id` — what a dApp imports.
 *
 * The identity UI's half (sync, key derivation, the account bus, the proxy)
 * is `@snaha/swarm-id/internal`; see `internal.ts`. Nothing is exported here
 * for the lib's own sake: the proxy and the client import their modules
 * directly, and tests do the same.
 */

// The client: embeds the hidden iframe, proxies Bee API calls
export { SwarmIdClient } from "./swarm-id-client"

export type {
  ClientOptions,
  ConnectOptions,
  AuthStatus,
  ConnectionInfo,
  Avatar,
  AvatarSource,
  PostageBatch,
  BatchTTLSource,
  Drive,
  DriveCapacity,
  PartitionCapacity,
  FitOptions,
  CapacityReadOptions,
  RedundancyLevel,
  DriveKind,
  DriveRequest,
  DriveRequirement,
  SwitchRequest,
  Permissions,
  AppPermissions,
  PermissionName,
  DriveTargetOptions,
  AppMetadata,
  ButtonConfig,
  RequestOptions,
  UploadOptions,
  UploadProgress,
  ChunkUploadOptions,
  DownloadOptions,
  UploadInput,
  DataDownload,
  FileDownload,
  UploadResult,
  UploadUnavailableReason,
  FileData,
  SingleOwnerChunk,
  SocUploadResult,
  SocRawUploadResult,
  SOCReader,
  SOCWriter,
  FeedReader,
  FeedReaderOptions,
  FeedWriter,
  FeedWriterOptions,
  EpochFeedDownloadOptions,
  EpochFeedDownloadPayloadResult,
  EpochFeedDownloadReferenceResult,
  EpochFeedUploadOptions,
  EpochFeedUploadResult,
  SequentialFeedReader,
  SequentialFeedReaderOptions,
  SequentialFeedWriter,
  SequentialFeedWriterOptions,
  SequentialFeedUpdateOptions,
  SequentialFeedDownloadRawOptions,
  SequentialFeedUploadOptions,
  SequentialFeedUploadRawOptions,
  SequentialFeedPayloadResult,
  SequentialFeedReferenceResult,
  SequentialFeedUploadResult,
  ActPublisher,
  ActUploadOptions,
  ActUploadResult,
  ActAddGranteesResult,
  ActRevokeGranteesResult,
  FeedManifestOptions,
  NodeInfo,
  UploadFilesOptions,
  CollectionFileInput,
  CollectionEntry,
} from "./types"
export type {
  Address,
  FeedIndex,
  Identifier,
  Reference,
  Signature,
  Timestamp,
} from "./schemas"
export { DEFAULT_BEE_NODE_URL } from "./schemas"

// Account avatars — `SwarmIdClient.getAvatar()` resolves the one to render;
// the generator is exported for callers that want the SVG inline
export { generatedAvatar, generatedAvatarSvg } from "./utils/avatar"

// Manifests and mantaray trees, for a dApp that reads a /bzz/ upload back or
// uploads a directory tree
export {
  buildBzzManifestNode,
  extractContentFromFlatManifest,
  extractEntryFromManifest,
} from "./proxy/manifest-builder"
export type { BzzManifestNodeResult } from "./proxy/manifest-builder"
export { saveMantarayTreeRecursively } from "./proxy/mantaray"
export type { UploadCallback } from "./proxy/mantaray"

// The path `client.collection.upload` gives a `File` picked from a folder
export { collectionPath } from "./utils/collection"

// The largest piece a streaming transfer moves across the iframe at once
export { STREAM_PIECE_SIZE } from "./proxy/chunking"

// Stamp lifetime display
export { formatTTL } from "./utils/ttl"

// The fit probability `client.drive.getCapacity()` reports at, to compare
// `client.drive.fitProbability()` against
export { DEFAULT_FIT_CONFIDENCE } from "./utils/drive-capacity"

// Byte⇄hex, 0x-tolerant, throws on malformed input
export { hexToUint8Array, uint8ArrayToHex } from "./utils/hex"

// Every rejection a client call produces: `code` to branch on, `message` as
// before, and Bee's status and message where there was a response (#761)
export { SwarmIdError } from "./errors"
export type { SwarmIdErrorDetails } from "./errors"
export type { SwarmIdErrorCode, WireError } from "./types"

// `withTimeout` and `TimeoutError`: the one way this library bounds a wait,
// and the discriminator for it anywhere, the chain reads included
export { withTimeout, TimeoutError } from "./utils/promise"

// Checked JSON-RPC transport — the one contract for "is this an answer?"
export { jsonRpcCall, jsonRpcBatch } from "./utils/json-rpc"
export type { JsonRpcOptions, JsonRpcRequest } from "./utils/json-rpc"
