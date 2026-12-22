// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * What the contexts of one browser say to each other about a batch: the
 * leader assigns the slots, the others ask it for theirs (#1178). They travel
 * on a `BroadcastChannel` of the batch, which reaches exactly the contexts
 * that share the leader's Web Lock, and never leave the browser.
 */

import { z } from "zod"

const IdSchema = z.string().min(1)
const uploadField = { upload: IdSchema }
/** One hold of a lane by one leader. A new leader, or a lane taken again, is
 *  another hold. */
const holdField = { hold: IdSchema }
/** Ties an answer to its question. */
const requestField = { request: z.number().int() }

export const SlotMessageSchema = z.discriminatedUnion("type", [
  // To the leader
  z.object({
    type: z.literal("open"),
    ...uploadField,
    wait: z.enum(["block", "skip"]),
  }),
  z.object({
    type: z.literal("ask"),
    ...uploadField,
    ...holdField,
    ...requestField,
    buckets: z.array(z.number().int()),
  }),
  z.object({ type: z.literal("commit"), ...uploadField, ...holdField }),
  z.object({ type: z.literal("alive"), ...uploadField }),
  /** No slot of the upload is stamped on from here. */
  z.object({ type: z.literal("close"), ...uploadField }),
  /** Do you hold the lane, and in which hold? */
  z.object({ type: z.literal("who-holds"), from: IdSchema, ...requestField }),
  /** The upload used no slot of `hold` beyond these, and uses no other. */
  z.object({
    type: z.literal("report"),
    ...uploadField,
    ...holdField,
    buckets: z.array(z.number().int()),
    /** Per bucket, the lane's counter after the upload's last slot in it. */
    counters: z.array(z.number().int()),
  }),
  // From the leader
  /** Sent with every confirmation of the leader's connection: it is alive
   *  and, as far as its connection goes, able to write. */
  z.object({
    type: z.literal("leading"),
    leader: IdSchema,
    /** The lane it holds, and the hold. */
    partition: z.number().int().optional(),
    hold: IdSchema.optional(),
    readOnly: z.boolean(),
  }),
  z.object({
    type: z.literal("holding"),
    to: IdSchema,
    ...requestField,
    ...holdField,
    partition: z.number().int(),
    /** The leader's name on the account bus. */
    peer: IdSchema,
  }),
  /** It has the lane and may go on with the uploads of `hold`: report. */
  z.object({ type: z.literal("take-over"), ...holdField }),
  /** The upload goes on, or begins, in `hold`. */
  z.object({ type: z.literal("opened"), ...uploadField, ...holdField }),
  z.object({
    type: z.literal("granted"),
    ...uploadField,
    ...requestField,
    slots: z.array(z.number().int()),
    /** The lane's counter in each bucket, once its slot is used. */
    counters: z.array(z.number().int()),
    /** Counted from when the slots were asked for. */
    validForMs: z.number(),
  }),
  z.object({ type: z.literal("committed"), ...uploadField }),
  z.object({
    type: z.literal("failed"),
    ...uploadField,
    /** Who says so. An upload takes it from its own leader only. */
    leader: IdSchema,
    reason: z.enum(["lane-lost", "contended", "not-connected", "other"]),
    message: z.string(),
  }),
])

export type SlotMessage = z.infer<typeof SlotMessageSchema>
export type SlotReport = Extract<SlotMessage, { type: "report" }>
export type FailureReason = Extract<SlotMessage, { type: "failed" }>["reason"]

/** A `BroadcastChannel`, as far as this needs one; a test passes its own. */
export interface SlotChannel {
  postMessage(message: SlotMessage): void
  onmessage: ((event: MessageEvent) => void) | null
  close(): void
}

export function openSlotChannel(batchId: string): SlotChannel {
  return new BroadcastChannel(`swarm-slots-${batchId}`)
}
