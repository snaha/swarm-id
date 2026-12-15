// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/** The largest delay `setTimeout` honours; past it, it fires almost at once. */
export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1

/**
 * Rejection type for {@link withTimeout}. Callers classify a timed-out read
 * (INCONCLUSIVE — the target may exist behind a slow gateway) apart from a
 * clean miss / other failure with `error instanceof TimeoutError` — never by
 * matching the message text, which is display-only.
 */
export class TimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TimeoutError"
  }
}

/**
 * Time-bound `work`: resolve/reject with `work` if it settles within `ms`, else
 * reject with a {@link TimeoutError}. Unlike a hand-rolled
 * `Promise.race([work, rejectionTimer])`, the timer is cleared once the race
 * settles, so a fast read leaves no stray timer to fire later (matters in
 * tight read loops).
 */
export function withTimeout<T>(
  work: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(message)), ms)
  })
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Resolve after `ms` milliseconds — the default delay behind a poll or backoff.
 *
 * A caller whose timing a test needs to drive should keep taking an injectable
 * wait and pass this as its default rather than calling it directly, which
 * would pin real time into the test path.
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Like {@link withTimeout}, but the deadline is `ms` from the last
 * `keepAlive()` the work reported (or from the start, if it reported nothing) —
 * so it bounds silence, not total elapsed time. For work of unbounded duration
 * whose progress is observable: a payment signed in a wallet, a long upload.
 *
 * `work` is a function so it can be handed the `keepAlive` callback. A
 * synchronous throw from it becomes a rejection, and a `keepAlive` after the
 * work settles is ignored — both so the timer is always cleared.
 */
export function withIdleTimeout<T>(
  work: (keepAlive: () => void) => Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  let settled = false
  let keepAlive: () => void = () => undefined
  const timeout = new Promise<never>((_, reject) => {
    keepAlive = () => {
      if (settled) {
        return
      }
      clearTimeout(timer)
      timer = setTimeout(() => reject(new TimeoutError(message)), ms)
    }
    keepAlive()
  })
  // Wrapped so a synchronous throw rejects rather than escaping the `finally`.
  const started = (async () => work(keepAlive))()
  return Promise.race([started, timeout]).finally(() => {
    settled = true
    clearTimeout(timer)
  })
}

/**
 * Let the tasks that queued up meanwhile run — messages, socket frames,
 * timers that are due — and come back. For long CPU work on a thread that
 * also has to answer something.
 *
 * A message port and not `setTimeout(0)`: a hidden tab's timers are clamped
 * to once a second, which would stretch the work a hundredfold.
 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel()
    channel.port1.onmessage = () => {
      channel.port1.close()
      resolve()
    }
    channel.port2.postMessage(undefined)
  })
}

/**
 * How long CPU work runs on the thread before it gives way. Long enough that
 * yielding costs little, short enough that a page stays responsive and a
 * write-path holder keeps answering the account bus.
 */
export const CPU_SLICE_MS = 30

let sliceStartedAt = 0
let lastInSlice: Promise<unknown> = Promise.resolve()

/**
 * Run a short piece of CPU work in turn with every other piece handed in
 * here, letting waiting tasks run once {@link CPU_SLICE_MS} of it has gone by.
 * For work whose inputs can all arrive at once, such as a batch of chunks to
 * decrypt. One queue for the whole thread: two downloads share the slice.
 */
export function inCpuSlices<T>(work: () => T): Promise<T> {
  const result = lastInSlice.then(async () => {
    if (performance.now() - sliceStartedAt >= CPU_SLICE_MS) {
      await yieldToEventLoop()
      sliceStartedAt = performance.now()
    }
    return work()
  })
  lastInSlice = result.catch(() => {})
  return result
}
