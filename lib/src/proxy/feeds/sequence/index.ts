// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Sequential Feeds
 *
 * Sequential feed indexing for versioned updates.
 */

export type {
  SequentialFeedOptions,
  SequentialLookupResult,
  SequentialFinder,
  SequentialUpdater,
} from "./types"

export { SyncSequentialFinder } from "./finder"
export { AsyncSequentialFinder } from "./async-finder"
export { BasicSequentialUpdater } from "./updater"
export { sequentialFeedIdentifier } from "./identifier"

import { AsyncSequentialFinder } from "./async-finder"
import type { SequentialFeedOptions, SequentialFinder } from "./types"

/**
 * Create an async sequential feed finder
 */
export function createAsyncSequentialFinder(
  options: SequentialFeedOptions,
): SequentialFinder {
  return new AsyncSequentialFinder(options.bee, options.topic, options.owner)
}
