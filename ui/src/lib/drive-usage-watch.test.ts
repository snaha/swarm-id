// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { BatchId, PrivateKey } from '@ethersphere/bee-js'
import type {
  DriveUsageReader,
  DriveUsageSource,
  PostageStamp,
  SyncedAccount,
} from '@snaha/swarm-id/internal'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { DriveLaneEntry } from '$lib/stores/account-bus'

import { SECOND_LOOK_MS, watchDriveUsage } from './drive-usage-watch'

const A = 'aa'.repeat(32)
const B = 'bb'.repeat(32)
const DEPTH = 20

function drive(batchHex: string): PostageStamp {
  return {
    batchID: new BatchId(batchHex),
    signerKey: new PrivateKey('11'.repeat(32)),
    utilization: 0,
    usable: true,
    depth: DEPTH,
    amount: 1n,
    bucketDepth: 16,
    blockNumber: 1,
    immutableFlag: false,
    exists: true,
    createdAt: 1,
  }
}

const entryOf = (batchId: string, partition: number, seq: number): DriveLaneEntry => ({
  batchId,
  partition,
  pointer: { seq, referenceHex: 'ab'.repeat(32) },
})

/** Everything already due has run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('watchDriveUsage', () => {
  const stops: (() => void)[] = []
  beforeEach(() => void vi.spyOn(console, 'warn').mockImplementation(() => undefined))
  afterEach(() => {
    for (const stop of stops.splice(0)) stop()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  /** A watcher over `stamps`, whose reads are settled by the test. */
  function watch(stamps: PostageStamp[], { apart = false } = {}) {
    const target = {
      stamps,
      toSyncedRecord: () => ({}) as SyncedAccount,
      updateStampUtilization: vi.fn(),
    }
    const reads: {
      batchId: string
      source: DriveUsageSource
      resolve: (utilization: number) => void
      reject: (error: Error) => void
    }[] = []
    const read: DriveUsageReader = (_account, stamp, source) =>
      new Promise((resolve, reject) => {
        reads.push({ batchId: stamp.batchID.toHex(), source, resolve, reject })
      })
    const saved = new Set<(batchId: string) => void>()
    const announced = new Set<(entry: DriveLaneEntry) => void>()
    const listen = <T>(handlers: Set<T>, handler: T) => {
      handlers.add(handler)
      return () => void handlers.delete(handler)
    }
    let account: typeof target | undefined = target
    const stop = watchDriveUsage(() => account, read, {
      onSaved: (handler) => listen(saved, handler),
      onLaneEntry: (handler) => listen(announced, handler),
      appsHaveOwnStorage: () => apart,
    })
    stops.push(stop)
    return {
      target,
      reads,
      stop,
      save: (batchId: string) => saved.forEach((handler) => handler(batchId)),
      announce: (entry: DriveLaneEntry) => announced.forEach((handler) => handler(entry)),
      listeners: () => saved.size + announced.size,
      signOut: () => (account = undefined),
      /** Answer read `index`, and let what follows it start. */
      answer: async (index: number, utilization: number) => {
        reads[index].resolve(utilization)
        await settle()
      },
      drivesRead: () => reads.map(({ batchId }) => batchId),
    }
  }

  it('reads every drive at the start, one after another', async () => {
    const { target, answer, drivesRead } = watch([drive(A), drive(B)])
    expect(drivesRead()).toEqual([A])
    await answer(0, 0.1)
    expect(drivesRead()).toEqual([A, B])
    await answer(1, 0.2)
    expect(
      target.updateStampUtilization.mock.calls.map(([batchID, ...rest]) => [
        batchID.toHex(),
        ...rest,
      ]),
    ).toEqual([
      [A, 0.1, DEPTH],
      [B, 0.2, DEPTH],
    ])
  })

  it('reads a drive again when its counters were saved, and only it', async () => {
    const { answer, save, drivesRead } = watch([drive(A), drive(B)])
    await answer(0, 0)
    await answer(1, 0)
    save(B)
    await settle()
    expect(drivesRead()).toEqual([A, B, B])
  })

  it('reads once more after a read that was overtaken by any number of signals', async () => {
    const { answer, save, drivesRead } = watch([drive(A)])
    save(A)
    save(A)
    save(A)
    expect(drivesRead()).toEqual([A])
    await answer(0, 0)
    expect(drivesRead()).toEqual([A, A])
    await answer(1, 0)
    expect(drivesRead()).toEqual([A, A])
  })

  it('does not hold up a signalled drive behind the first reads', async () => {
    const { save, drivesRead } = watch([drive(A), drive(B)])
    save(B)
    await settle()
    expect(drivesRead()).toEqual([A, B])
  })

  it('reads a drive added later once it is signalled', async () => {
    const { target, answer, save, drivesRead } = watch([drive(A)])
    await answer(0, 0)
    save(B)
    await settle()
    expect(drivesRead()).toEqual([A])
    target.stamps = [...target.stamps, drive(B)]
    save(B)
    await settle()
    expect(drivesRead()).toEqual([A, B])
  })

  it('reads a lane from its announced entry where app storage is apart', async () => {
    const { answer, announce, reads } = watch([drive(A)], { apart: true })
    await answer(0, 0)
    announce(entryOf(A, 1, 4))
    await settle()
    expect(reads[1].source).toEqual({
      partition: 1,
      pointer: { seq: 4, referenceHex: 'ab'.repeat(32) },
    })
  })

  it('reads only the newest entry of each lane announced during a read', async () => {
    const { answer, announce, reads } = watch([drive(A)], { apart: true })
    announce(entryOf(A, 1, 4))
    announce(entryOf(A, 1, 6))
    announce(entryOf(A, 1, 5))
    announce(entryOf(A, 0, 2))
    await answer(0, 0)
    await answer(1, 0)
    await answer(2, 0)
    expect(reads.slice(1).map(({ source }) => source)).toEqual([
      expect.objectContaining({ partition: 1, pointer: expect.objectContaining({ seq: 6 }) }),
      expect.objectContaining({ partition: 0, pointer: expect.objectContaining({ seq: 2 }) }),
    ])
  })

  it('looks for published entries at the start only, not when counters were saved', async () => {
    const { answer, save, reads } = watch([drive(A)], { apart: true })
    await answer(0, 0)
    save(A)
    await settle()
    expect(reads.map(({ source }) => source)).toEqual(['everywhere', 'saved'])
  })

  it('looks for published entries once more when the node may have missed one', async () => {
    vi.useFakeTimers()
    const { reads } = watch([drive(A)], { apart: true })
    reads[0].resolve(0)
    await vi.advanceTimersByTimeAsync(SECOND_LOOK_MS - 1)
    expect(reads).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(reads.map(({ source }) => source)).toEqual(['everywhere', 'everywhere'])
    reads[1].resolve(0)
    await vi.advanceTimersByTimeAsync(SECOND_LOOK_MS * 2)
    expect(reads).toHaveLength(2)
  })

  it('looks once where apps share this storage, and not after it was stopped', async () => {
    vi.useFakeTimers()
    const shared = watch([drive(A)])
    shared.reads[0].resolve(0)
    const stopped = watch([drive(A)], { apart: true })
    stopped.reads[0].resolve(0)
    await vi.advanceTimersByTimeAsync(0)
    stopped.stop()
    await vi.advanceTimersByTimeAsync(SECOND_LOOK_MS)
    expect(shared.reads).toHaveLength(1)
    expect(stopped.reads).toHaveLength(1)
  })

  it('leaves the entries be where apps share this storage', async () => {
    const { answer, announce, drivesRead } = watch([drive(A)])
    await answer(0, 0)
    announce(entryOf(A, 1, 4))
    await settle()
    expect(drivesRead()).toEqual([A])
  })

  it('leaves the figure over a failed read, and goes on', async () => {
    const { target, reads, save, drivesRead } = watch([drive(A), drive(B)])
    reads[0].reject(new Error('offline'))
    await settle()
    expect(target.updateStampUtilization).not.toHaveBeenCalled()
    expect(drivesRead()).toEqual([A, B])
    save(A)
    await settle()
    expect(drivesRead()).toEqual([A, B, A])
  })

  it('drops a reading that ends after it was stopped, or after a sign-out', async () => {
    const stopped = watch([drive(A), drive(B)])
    stopped.stop()
    expect(stopped.listeners()).toBe(0)
    await stopped.answer(0, 0.5)
    expect(stopped.drivesRead()).toEqual([A])
    expect(stopped.target.updateStampUtilization).not.toHaveBeenCalled()

    const signedOut = watch([drive(A)])
    signedOut.signOut()
    await signedOut.answer(0, 0.5)
    expect(signedOut.target.updateStampUtilization).not.toHaveBeenCalled()
  })
})
