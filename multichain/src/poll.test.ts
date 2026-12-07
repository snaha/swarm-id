// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { waitFor, withRetries } from "./poll"
import { RollingValueProvider } from "./rolling-value-provider"

const WAIT_MILLIS = 100
const INITIAL_DELAY_MILLIS = 1000
const MAX_DELAY_MILLIS = 5000
const ALLOWED_FAILURES = 5

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe("waitFor", () => {
  it("resolves at the first poll that holds, a throw counting as not yet", async () => {
    const predicate = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("rpc down"))
      .mockResolvedValueOnce(true)

    const done = waitFor(predicate, { attempts: 5, waitMillis: WAIT_MILLIS })
    await vi.advanceTimersByTimeAsync(2 * WAIT_MILLIS)

    await expect(done).resolves.toBeUndefined()
    expect(predicate).toHaveBeenCalledTimes(3)
  })

  it("rejects after its attempts, without a pause after the last", async () => {
    const predicate = vi.fn(async () => false)

    const done = waitFor(predicate, { attempts: 3, waitMillis: WAIT_MILLIS })
    const rejected = expect(done).rejects.toThrow(
      "Timed out waiting for predicate",
    )
    await vi.advanceTimersByTimeAsync(2 * WAIT_MILLIS)

    await rejected
    expect(predicate).toHaveBeenCalledTimes(3)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe("withRetries", () => {
  it("pauses from the initial delay up to the maximum, then rethrows the last failure", async () => {
    const delays: number[] = []
    let calls = 0
    const done = withRetries(
      async () => {
        throw new Error(`failure ${++calls}`)
      },
      {
        allowedFailures: ALLOWED_FAILURES,
        initialDelayMillis: INITIAL_DELAY_MILLIS,
        maxDelayMillis: MAX_DELAY_MILLIS,
        onRetry: (_error, delayMillis) => delays.push(delayMillis),
      },
    )
    const rejected = expect(done).rejects.toThrow("failure 6")
    await vi.runAllTimersAsync()

    await rejected
    expect(delays).toEqual([1000, 2000, 3000, 4000, 5000])
  })

  it("returns the first success", async () => {
    const work = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("once"))
      .mockResolvedValueOnce("ok")

    const done = withRetries(work, {
      allowedFailures: ALLOWED_FAILURES,
      initialDelayMillis: INITIAL_DELAY_MILLIS,
      maxDelayMillis: MAX_DELAY_MILLIS,
    })
    await vi.advanceTimersByTimeAsync(INITIAL_DELAY_MILLIS)

    await expect(done).resolves.toBe("ok")
  })
})

describe("RollingValueProvider", () => {
  it("moves to the next value and wraps around", () => {
    const provider = new RollingValueProvider(["a", "b"])

    expect(provider.current()).toBe("a")
    expect(provider.next()).toBe("b")
    expect(provider.current()).toBe("b")
    expect(provider.next()).toBe("a")
  })
})
