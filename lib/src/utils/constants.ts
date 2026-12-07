// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Time and Session Constants
 *
 * Centralized constants for time units and default session durations.
 */

// ============================================================================
// Time Units (in milliseconds)
// ============================================================================

export const SECOND = 1_000
export const MINUTE = 60 * SECOND
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR

// ============================================================================
// Request Timing
// ============================================================================

/** How long the client waits for the proxy's answer to a request, by default */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30 * SECOND

/**
 * How long a write waits for its drive before the proxy first says it is
 * queued (`requestQueued`): a write that finds its drive free says nothing.
 * Short, so a caller's own timeout does not run out before the client hears.
 */
export const REQUEST_QUEUED_ANNOUNCE_DELAY_MS = 1 * SECOND

/**
 * How often the proxy says a write waiting for its drive is still queued
 * (`requestQueued`), once {@link REQUEST_QUEUED_ANNOUNCE_DELAY_MS} is up.
 */
export const REQUEST_QUEUED_INTERVAL_MS = 5 * SECOND

/**
 * How long the client lets a queued write's proxy go without a beat, or the
 * request's own timeout when that is longer: a proxy that has died is caught
 * within it, whatever timeout the client was built with. A browser may run a
 * hidden page's repeating timers only once a minute, so the proxy's beats can
 * arrive a minute apart: the allowance is that minute plus slack.
 */
export const QUEUED_SILENCE_TIMEOUT_MS = 90 * SECOND

/**
 * The silence either side of a streaming transfer tolerates by default: the
 * client waiting on the proxy, the proxy waiting on an upload's source or a
 * download's reader. A longer `requestOptions.timeout` raises both, an
 * upload's source up to {@link STREAM_SOURCE_IDLE_MAX_MS}.
 */
export const STREAM_IDLE_TIMEOUT_MS = 2 * MINUTE

/**
 * The longest an upload's source may stay silent, whatever
 * `requestOptions.timeout` asks: the upload holds the drive's cross-tab write
 * lock for every writer on the device while it waits. A download's reader
 * holds no lock and has no such ceiling.
 */
export const STREAM_SOURCE_IDLE_MAX_MS = 10 * MINUTE

/**
 * How much longer than the proxy the client waits on an upload's source
 * before giving up on its own, so the proxy's `timeout` normally answers first
 * and the client's deadline only catches a proxy that has gone.
 */
export const STREAM_SOURCE_DEADLINE_SLACK_MS = 10 * SECOND

/**
 * How long a folder upload (`client.collection.upload`) holds its drive's write lock before
 * it gives the lock up at the next file boundary, so the device's other writes
 * to the drive get in between its files. A folder that goes through faster
 * takes the lock once. A single file holds it for its whole length.
 */
export const LOCK_YIELD_AFTER_MS = 30 * SECOND

/**
 * The proxy posts an upload's progress at most this often: a report per chunk
 * would be hundreds of thousands of messages for a large file, each parsed on
 * the dApp's main thread. A report held back is posted once the interval is
 * up, and the last one always is.
 */
export const PROGRESS_INTERVAL_MS = 250

// ============================================================================
// Session Defaults
// ============================================================================

export const DEFAULT_SESSION_DURATION = 30 * DAY

/**
 * How long a connection to a dApp lasts, in ms: the app's own setting when
 * the user gave it one, else the account's, else the default above.
 *
 * One rule with two callers on opposite sides of the handover — the popup
 * writes `connectedUntil` from it when it saves the connection
 * (`ui/src/lib/connect-handshake.ts`), and a partitioned proxy recomputes the
 * same deadline when it hydrates (`hydratePartitionAccount`). Two copies of
 * `?? DEFAULT_SESSION_DURATION` is one copy that goes stale when the rule
 * gains a clamp or a floor (#590).
 */
export function appSessionDuration(
  settings?: { appSessionDuration?: number },
  app?: { sessionDuration?: number },
): number {
  return (
    app?.sessionDuration ??
    settings?.appSessionDuration ??
    DEFAULT_SESSION_DURATION
  )
}
