// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * A list of interchangeable values with one of them current, such as the RPC
 * endpoints of one chain. `next` moves on to the following value and wraps
 * around, so a caller that shares the provider leaves a failed value behind
 * for every later call too.
 */
export class RollingValueProvider<T> {
  private index = 0

  constructor(private readonly values: T[]) {}

  current(): T {
    return this.values[this.index]
  }

  next(): T {
    this.index = (this.index + 1) % this.values.length
    return this.values[this.index]
  }
}
