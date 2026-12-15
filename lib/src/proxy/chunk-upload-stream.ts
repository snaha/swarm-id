// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * One upload's hold on bee-js's chunk stream (`bee.chunk.openStream`, Bee's
 * `/chunks/stream`). bee-js speaks the protocol; this adds what an upload
 * needs around it: an abort that takes effect at once, also while connecting,
 * a deadline on each reply, and an end that does not wait for the node.
 */

import { Reference } from "@ethersphere/bee-js"
import type { Bee, EnvelopeWithBatchId } from "@ethersphere/bee-js"
import { abortedError } from "../errors"
import { withTimeout } from "../utils/promise"

const DEFAULT_STREAM_CONCURRENCY = 32
const REPLY_TIMEOUT_MS = 900_000 // 15 minutes, matching Bee's streamReadTimeout

export interface ChunkUploadStreamOptions {
  /** How many chunks may wait for the node's reply at once */
  concurrency?: number
  /** Ends the stream at once, without waiting for the replies still due */
  signal?: AbortSignal
}

export interface ChunkUploadStream {
  concurrency: number
  /** Resolves once the node has pushed the chunk to the network. */
  send: (
    chunkData: Uint8Array,
    address: Uint8Array,
    envelope: EnvelopeWithBatchId,
  ) => Promise<void>
  /** Close the stream; a send still waiting for its reply rejects at once. */
  end: () => void
}

/** `work`, unless `signal` aborts first: then the signal's reason. */
function orAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    if (signal.aborted) onAbort()
    signal.addEventListener("abort", onAbort, { once: true })
    void work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort))
  })
}

export async function openChunkUploadStream(
  bee: Bee,
  options: ChunkUploadStreamOptions = {},
): Promise<ChunkUploadStream> {
  const { concurrency = DEFAULT_STREAM_CONCURRENCY, signal } = options
  if (signal?.aborted) throw abortedError(signal)

  const ended = new AbortController()
  const opening = bee.chunk.openStream({ maxInFlight: concurrency })

  const endWith = (reason: Error) => {
    if (ended.signal.aborted) return
    signal?.removeEventListener("abort", onAbort)
    ended.abort(reason)
    // Closes a stream that opens only after the abort too. Not awaited:
    // `close` waits for the node's side, which a dead node never sends.
    void opening.then(
      (stream) => stream.close(),
      () => {},
    )
  }
  const onAbort = () => {
    if (signal) endWith(abortedError(signal))
  }
  const end = () => endWith(new Error("The chunk stream has ended"))
  signal?.addEventListener("abort", onAbort, { once: true })

  try {
    const stream = await orAborted(opening, ended.signal)
    return {
      concurrency,
      send: (data, address, envelope) =>
        orAborted(
          withTimeout(
            stream.put({ address: new Reference(address), data }, envelope),
            REPLY_TIMEOUT_MS,
            "The node did not reply to a chunk sent over WebSocket",
          ),
          ended.signal,
        ),
      end,
    }
  } catch (error) {
    end()
    throw error
  }
}
