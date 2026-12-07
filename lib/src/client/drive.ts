// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { SwarmIdClient } from "../swarm-id-client"
import type {
  CapacityReadOptions,
  Drive,
  DriveCapacity,
  FitOptions,
  RequestOptions,
} from "../types"

/** The client methods `DriveNamespace` delegates to */
type ClientSlice = Pick<
  SwarmIdClient,
  "getDrives" | "getDriveCapacity" | "fitProbability"
>

/** The drives this app was granted, and how much they hold: `client.drive` (#946). */
export class DriveNamespace {
  private readonly client: ClientSlice

  constructor(client: ClientSlice) {
    this.client = client
  }

  /**
   * The drives this app was granted (#862): each with the fields of
   * `client.stamp.get`, its `kind`, and whether it is the primary — the
   * one a write goes to when it names none. Name any of them on a write with
   * `batchID`; one outside the grant rejects with `drive-not-granted`.
   *
   * @example
   * ```typescript
   * const scratch = (await client.drive.list()).find((d) => d.kind === 'scratch')
   * await client.data.upload(frame, { batchID: scratch?.batchID })
   * ```
   */
  list(requestOptions?: RequestOptions): Promise<Drive[]> {
    return this.client.getDrives(requestOptions)
  }

  /**
   * How much a drive holds and has left for this device (#772): the primary,
   * or the one `batchID` names. The figures are those of the partition this
   * device writes to; `partitions` breaks the drive down. Reads Swarm for the
   * partitions this session does not hold, so call it when showing storage,
   * not on every connection change. `undefined` for a scratch drive, which
   * overwrites its oldest data instead of filling. The byte figures assume
   * encrypted saves at `redundancyLevel` (default 0), since parity takes
   * slots too (#928).
   *
   * @example
   * ```typescript
   * const capacity = await client.drive.getCapacity()
   * if (capacity) show(`${capacity.leftBytes} of ${capacity.sizeBytes} left`)
   * ```
   */
  getCapacity(
    options?: CapacityReadOptions,
  ): Promise<DriveCapacity | undefined> {
    return this.client.getDriveCapacity(options)
  }

  /**
   * The chance, from 0 to 1, that a save of `bytes` fits in a drive (#772):
   * the primary, or the one `batchID` names. A save goes into the partition
   * this device writes to, the same one `client.drive.getCapacity` reports, and
   * fails if any of its chunks lands in a full bucket there. The chunk tree
   * and the save's own extra chunks are counted. Always 1 on a scratch drive,
   * which overwrites its oldest data.
   *
   * @example
   * ```typescript
   * if ((await client.drive.fitProbability(file.size)) < DEFAULT_FIT_CONFIDENCE) {
   *   showDriveFull()
   * }
   * ```
   */
  fitProbability(bytes: number, options?: FitOptions): Promise<number> {
    return this.client.fitProbability(bytes, options)
  }
}
