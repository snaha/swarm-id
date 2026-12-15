// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

export function sleepMillis(millis: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, millis))
}

export interface WaitForOptions {
  attempts: number
  waitMillis: number
}

/**
 * Poll `predicate` until it holds, `waitMillis` apart, at most `attempts`
 * times. A predicate that throws counts as one that does not hold yet.
 */
export async function waitFor(
  predicate: () => Promise<boolean>,
  options: WaitForOptions,
): Promise<void> {
  for (let attempt = 0; attempt < options.attempts; attempt++) {
    if (await predicate().catch(() => false)) {
      return
    }
    if (attempt < options.attempts - 1) {
      await sleepMillis(options.waitMillis)
    }
  }
  throw new Error("Timed out waiting for predicate")
}

export interface RetryOptions {
  /** How many failures are retried; the work runs at most `allowedFailures + 1` times. */
  allowedFailures: number
  /** The pause after the first failure. */
  initialDelayMillis: number
  /** The pause the delays grow towards, reached at the failure before the last retried one. */
  maxDelayMillis: number
  /** Told about each failure that is retried, before the pause. */
  onRetry?: (error: unknown, delayMillis: number) => void
}

/**
 * Run `work`, retrying a failure after a pause that grows linearly from
 * `initialDelayMillis`. The last failure is rethrown.
 */
export async function withRetries<T>(
  work: () => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  const { allowedFailures, initialDelayMillis, maxDelayMillis } = options
  const steps = Math.max(allowedFailures - 1, 1)
  for (let failures = 0; ; failures++) {
    try {
      return await work()
    } catch (error) {
      if (failures === allowedFailures) {
        throw error
      }
      const delayMillis =
        initialDelayMillis +
        (maxDelayMillis - initialDelayMillis) * (failures / steps)
      options.onRetry?.(error, delayMillis)
      await sleepMillis(delayMillis)
    }
  }
}
