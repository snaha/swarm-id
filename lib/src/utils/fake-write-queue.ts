// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { abortedError } from "../errors"

/**
 * Writes that wait for each other, for tests of what the proxy does while a
 * write has to wait: it says so, and an aborted one leaves without running.
 * In production a write waits for a lane (`BatchWriteCoordinator`).
 */
export class FakeWriteQueue {
  private last: Promise<unknown> = Promise.resolve()

  async run<T>(
    op: () => Promise<T>,
    {
      signal,
      onWait,
    }: { signal?: AbortSignal; onWait?: (waiting: boolean) => void } = {},
  ): Promise<T> {
    if (signal?.aborted) throw abortedError(signal)
    const before = this.last
    let done = () => {}
    const mine = new Promise<void>((resolve) => (done = resolve))
    this.last = before.then(() => mine)
    try {
      onWait?.(true)
      await new Promise<void>((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(abortedError(signal)))
        void before.then(() => resolve())
      })
      onWait?.(false)
      return await op()
    } finally {
      done()
    }
  }
}
