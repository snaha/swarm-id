// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { AppPermissions, ConnectedApp } from "./types"

/**
 * What an app may do with the account-wide sharing key (#885) and its own
 * secrets (#889): off unless the user turned it on for this app (#998).
 * Write access never outlives data sharing — the switch is only shown once
 * data sharing is on. One function for the proxy (which enforces it) and the
 * identity UI (which shows it), so the two cannot disagree.
 */
export function effectivePermissions(
  app:
    | Pick<
        ConnectedApp,
        "dataSharing" | "writeAccess" | "revealPublic" | "revealSecrets"
      >
    | undefined,
): AppPermissions {
  const dataSharing = app?.dataSharing === true
  return {
    dataSharing,
    writeAccess: dataSharing && app?.writeAccess === true,
    revealPublic: app?.revealPublic === true,
    revealSecrets: app?.revealSecrets === true,
  }
}

/**
 * The last-writer-wins clock each editable field rides, one per field, so
 * concurrent edits to different fields on different devices converge
 * instead of a stale copy of one clobbering the other (`merge-snapshot.ts`).
 */
export type FieldClocks = Readonly<Record<string, string>>

/** What an app holds: the drives (#862), the four switches and its session length (#885, #889), its storage (#999). */
export const GRANT_CLOCKS: FieldClocks = {
  drives: "drivesAt",
  appStorage: "appStorageAt",
  dataSharing: "dataSharingAt",
  writeAccess: "writeAccessAt",
  revealPublic: "revealPublicAt",
  revealSecrets: "revealSecretsAt",
  sessionDuration: "sessionDurationAt",
} satisfies Partial<Record<keyof ConnectedApp, keyof ConnectedApp>>

/** `patch` with the clock of every field it names (even to `undefined`) set to `now`. */
export function stampClocks<T extends object>(
  patch: T,
  clocks: FieldClocks,
  now: number,
): T {
  const stamped: Record<string, unknown> = { ...(patch as object) }
  for (const field of Object.keys(patch)) {
    const clock = clocks[field]
    if (clock) stamped[clock] = now
  }
  return stamped as T
}

/** `winner`, with each clocked field (and its clock) taken from `loser` where the loser's clock is newer. */
export function overlayNewer<T extends object>(
  winner: T,
  loser: T,
  clocks: FieldClocks,
): T {
  const from = loser as Record<string, unknown>
  const merged: Record<string, unknown> = { ...(winner as object) }
  for (const [field, clock] of Object.entries(clocks)) {
    if (Number(from[clock] ?? 0) > Number(merged[clock] ?? 0)) {
      merged[field] = from[field]
      merged[clock] = from[clock]
    }
  }
  return merged as T
}
