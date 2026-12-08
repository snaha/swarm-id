// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { SwarmIdClient } from "../swarm-id-client"
import type {
  FeedManifestOptions,
  FeedReader,
  FeedReaderOptions,
  FeedWriter,
  FeedWriterOptions,
  RequestOptions,
  SequentialFeedReader,
  SequentialFeedReaderOptions,
  SequentialFeedWriter,
  SequentialFeedWriterOptions,
} from "../types"

/** The client methods `Feed` delegates to */
type ClientSlice = Pick<
  SwarmIdClient,
  | "makeEpochFeedReader"
  | "makeEpochFeedWriter"
  | "makeSequentialFeedReader"
  | "makeSequentialFeedWriter"
  | "createFeedManifest"
>

/** Epoch and sequential feeds and their manifests: `client.feed`, as bee-js 13's `bee.feed` (#946). */
export class Feed {
  private readonly client: ClientSlice

  constructor(client: ClientSlice) {
    this.client = client
  }

  /**
   * Returns an object for reading epoch-based feeds.
   *
   * @param options - Feed reader options
   * @param options.topic - Feed topic (32 bytes)
   * @param options.owner - Optional feed owner address
   * @param requestOptions - Optional request configuration (timeout, headers, endlesslyRetry). `timeout` replaces the client default for this call's whole round trip, not only the Bee request
   * @returns FeedReader with `getOwner`, `downloadReference`, and `downloadPayload`
   * @throws {Error} If the client is not initialized
   * @throws {Error} If the request times out
   */
  makeEpochReader(
    options: FeedReaderOptions,
    requestOptions?: RequestOptions,
  ): FeedReader {
    return this.client.makeEpochFeedReader(options, requestOptions)
  }

  /**
   * Returns an object for reading and writing epoch-based feeds.
   *
   * @param options - Feed writer options
   * @param options.topic - Feed topic (32 bytes)
   * @param options.signer - Optional feed signer private key. If omitted, the proxy uses the app signer.
   * @param requestOptions - Optional request configuration (timeout, headers, endlesslyRetry). `timeout` replaces the client default for this call's whole round trip, not only the Bee request. Time queued behind another write on the same drive is not counted past its first second, and is unbounded: pass `requestOptions.signal` to cap it
   * @returns FeedWriter with `getOwner`, `downloadReference`, `downloadPayload`, `uploadPayload`, and `uploadReference`
   * @throws {Error} If the client is not initialized
   * @throws {Error} If the request times out
   */
  makeEpochWriter(
    options: FeedWriterOptions,
    requestOptions?: RequestOptions,
  ): FeedWriter {
    return this.client.makeEpochFeedWriter(options, requestOptions)
  }

  /**
   * Returns a sequential feed reader (chunk API only).
   *
   * @param options - Sequential feed reader options
   * @param options.topic - Feed topic (32 bytes)
   * @param options.owner - Optional feed owner address
   * @param requestOptions - Optional request configuration (timeout, headers, endlesslyRetry). `timeout` replaces the client default for this call's whole round trip, not only the Bee request
   * @returns SequentialFeedReader with payload/reference download helpers
   */
  makeSequentialReader(
    options: SequentialFeedReaderOptions,
    requestOptions?: RequestOptions,
  ): SequentialFeedReader {
    return this.client.makeSequentialFeedReader(options, requestOptions)
  }

  /**
   * Returns a sequential feed writer (chunk API only).
   *
   * @param options - Sequential feed writer options
   * @param options.topic - Feed topic (32 bytes)
   * @param options.signer - Optional signer private key. If omitted, proxy uses app signer.
   * @param requestOptions - Optional request configuration (timeout, headers, endlesslyRetry). `timeout` replaces the client default for this call's whole round trip, not only the Bee request. Time queued behind another write on the same drive is not counted past its first second, and is unbounded: pass `requestOptions.signal` to cap it
   * @returns SequentialFeedWriter with payload/reference upload helpers
   */
  makeSequentialWriter(
    options: SequentialFeedWriterOptions,
    requestOptions?: RequestOptions,
  ): SequentialFeedWriter {
    return this.client.makeSequentialFeedWriter(options, requestOptions)
  }

  /**
   * Creates a feed manifest for accessing feed content via URL.
   *
   * A feed manifest enables accessing the latest feed content via a URL path
   * (e.g., `/bzz/{manifest-reference}/`). The manifest stores metadata about
   * the feed including owner, topic, and type.
   *
   * @param topic - Feed topic (32-byte hex string)
   * @param options - Optional configuration
   * @param options.owner - Feed owner address; if omitted, uses app signer
   * @param options.uploadOptions - Upload configuration (pin, deferred, etc.)
   * @param requestOptions - Request configuration (timeout, headers). `timeout` replaces the client default for this call's whole round trip, not only the Bee request. Time queued behind another write on the same drive is not counted past its first second, and is unbounded: pass `requestOptions.signal` to cap it
   * @returns Promise resolving to the manifest reference
   * @throws {Error} If the client is not initialized
   * @throws {Error} If no owner is provided and no app signer is available
   * @throws {Error} If the request times out
   *
   * @example
   * ```typescript
   * // Create manifest for a feed (uses app signer as owner)
   * const manifestRef = await client.feed.createManifest(topic)
   * console.log('Feed accessible at /bzz/' + manifestRef)
   *
   * // Create manifest with explicit owner
   * const manifestRef = await client.feed.createManifest(topic, {
   *   owner: '0x1234...',
   * })
   * ```
   */
  createManifest(
    topic: string,
    options?: FeedManifestOptions,
    requestOptions?: RequestOptions,
  ): Promise<string> {
    return this.client.createFeedManifest(topic, options, requestOptions)
  }
}
