// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Cross-module timing constants for the multi-device sync path.
 *
 * This module has NO imports on purpose: it is the single source of truth for
 * values several sync modules share, so it can be imported by any of them
 * (including `utils/batch-utilization`) without a circular import. Keeping the
 * values here removes the drift risk of the same literal defined independently
 * in each module.
 */

/**
 * Client-side timeout for a single cross-device SOC/feed read (roster entry,
 * state-pointer). Bee has no fast authoritative
 * "not found" — a retrieval of an absent chunk fails only after exhausting
 * peers — so an absent target would otherwise block for tens of seconds. A
 * present chunk in its neighborhood retrieves well under this; a timed-out read
 * is treated as inconclusive (see each caller's sentinel handling).
 *
 * Sized for the public gateway's misses, which answer with a 404: 0.45 s
 * median and 2.7 s at worst in our sample, up to 5.7 s in Solar Punk's (#1150).
 * A present chunk or a gateway miss answers well before it, so only a read that
 * would hang anyway waits the full bound.
 */
export const SYNC_READ_TIMEOUT_MS = 6000

/** Read limits a reader may spend on the one answer it cannot do without. */
const ROSTER_EMPTY_CONFIRM_READ_LIMITS = 5

/**
 * How long a reader that must know whether the device roster is empty waits
 * for a miss (`emptyConfirmTimeoutMs` of `readRoster`). The public gateway has
 * answered such a miss with its 404 after 11.5 s: late, and still an answer.
 */
export const ROSTER_EMPTY_CONFIRM_TIMEOUT_MS =
  ROSTER_EMPTY_CONFIRM_READ_LIMITS * SYNC_READ_TIMEOUT_MS

/** How long a holder may go without a confirmed connection (`TStop`). */
export const LEASE_STOP_MS = 6000

/**
 * How long everyone else must have been absent before a lane is taken without
 * their answer (`Wait`). The model needs `Wait >= TStop` when clocks keep
 * time, and `3 * Wait >= 4 * TStop` when one may run up to a third faster than
 * another: 8000 / 6000 meets that exactly, with no slack.
 *
 * It is also the least time an acknowledged pointer entry has had to become
 * readable when a context that joined the room after it was acknowledged
 * takes the lane unanswered, and nothing enforces that it is enough. A
 * context that was in the room, or is answered, knows the entry by number
 * (`settle()`; `docs/decisions.md`, 2026-12-10).
 */
export const LEASE_WAIT_MS = 8000
