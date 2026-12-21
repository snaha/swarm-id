// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * An in-memory `navigator.locks` for tests, whatever the Node running them
 * provides: exclusive locks only, granted in request order. A request whose `signal`
 * aborts while it queues rejects with the signal's reason and leaves the
 * queue, and one that steals takes the lock from its holder, whose request
 * then rejects with an `AbortError`, as the Web Locks API does.
 */
export class FakeLockManager {
  /** Per held lock, its holder's way of hearing that it was stolen. */
  private readonly held = new Map<string, () => void>()
  private readonly queues = new Map<string, Array<() => void>>()

  request<T>(
    name: string,
    options: { mode?: string; signal?: AbortSignal; steal?: boolean },
    callback: (lock: { name: string; mode: string }) => Promise<T> | T,
  ): Promise<T> {
    const { signal, steal } = options
    if (signal?.aborted) return Promise.reject(signal.reason)
    return new Promise<T>((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener("abort", leaveQueue)
        const stolen = () =>
          reject(new DOMException("The lock was stolen.", "AbortError"))
        this.held.set(name, stolen)
        Promise.resolve()
          .then(() => callback({ name, mode: "exclusive" }))
          .then(resolve, reject)
          .finally(() => {
            if (this.held.get(name) === stolen) this.release(name)
          })
      }
      const leaveQueue = () => {
        const queue = this.queues.get(name) ?? []
        const position = queue.indexOf(grant)
        if (position < 0) return
        queue.splice(position, 1)
        reject(signal?.reason)
      }
      if (steal) this.held.get(name)?.()
      if (steal || !this.held.has(name)) return grant()
      signal?.addEventListener("abort", leaveQueue, { once: true })
      this.queues.set(name, [...(this.queues.get(name) ?? []), grant])
    })
  }

  /** Every holder is gone without a word, as a tab that crashed is. */
  dropHolders(): void {
    for (const name of [...this.held.keys()]) this.release(name)
  }

  private release(name: string): void {
    this.held.delete(name)
    this.queues.get(name)?.shift()?.()
  }
}
