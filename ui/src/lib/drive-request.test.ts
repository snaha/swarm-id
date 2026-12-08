// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { BatchId, PrivateKey } from '@ethersphere/bee-js'
import type { PostageStamp } from '@snaha/swarm-id/internal'
import { describe, expect, it } from 'vitest'

import { fillEmptyRows, pickerRows, rowChoices, rowsGrant } from '$lib/drive-request'

const REGULAR_A = 'aa'.repeat(32)
const REGULAR_B = 'bb'.repeat(32)
const SCRATCH_C = 'cc'.repeat(32)

function drive(batchHex: string, kind?: 'scratch'): PostageStamp {
  return {
    batchID: new BatchId(batchHex),
    signerKey: new PrivateKey('11'.repeat(32)),
    utilization: 0,
    usable: true,
    depth: 20,
    amount: 1n,
    bucketDepth: 16,
    blockNumber: 1,
    immutableFlag: false,
    exists: true,
    createdAt: 1,
    kind,
  }
}

const DRIVES = [drive(REGULAR_A), drive(REGULAR_B), drive(SCRATCH_C, 'scratch')]

describe('pickerRows', () => {
  it('starts a row on a drive of its kind the app already holds (#1092)', () => {
    const rows = pickerRows([{ kind: 'regular' }, { kind: 'scratch' }], DRIVES, REGULAR_A, [
      SCRATCH_C,
      REGULAR_B,
    ])
    expect(rows.map((row) => row.chosen)).toEqual([REGULAR_B, SCRATCH_C])
  })

  it('orders regulars first and starts each row on a free drive of its kind, the default first', () => {
    const rows = pickerRows(
      [
        { kind: 'scratch' },
        { kind: 'regular' },
        { kind: 'regular', description: 'Used to store your messages' },
      ],
      DRIVES,
      REGULAR_B,
    )
    expect(rows.map((row) => [row.kind, row.chosen])).toEqual([
      ['regular', REGULAR_B],
      ['regular', REGULAR_A],
      ['scratch', SCRATCH_C],
    ])
    expect(rows.map((row) => row.description)).toEqual([
      'Used to store permanent data',
      'Used to store your messages',
      'Used to store streaming data',
    ])
  })

  it('leaves a row empty when the account has nothing of its kind, and lets every row be emptied', () => {
    const rows = pickerRows(
      [{ kind: 'scratch' }, { kind: 'regular' }],
      [drive(REGULAR_A)],
      undefined,
    )
    expect(rows.map((row) => row.chosen)).toEqual([REGULAR_A, ''])
    expect(rows.every((row) => row.optional)).toBe(true)
  })
})

// #879: a drive created in another tab arrives while the popup waits.
describe('fillEmptyRows', () => {
  it('fills a waiting row with a drive that arrived, and nothing else', () => {
    const rows = pickerRows(
      [{ kind: 'regular' }, { kind: 'scratch' }],
      [drive(REGULAR_A)],
      REGULAR_A,
    )
    expect(rows.map((row) => row.chosen)).toEqual([REGULAR_A, ''])
    // Nothing new of the kind: the same array back.
    expect(fillEmptyRows(rows, [drive(REGULAR_A), drive(REGULAR_B)], REGULAR_A)).toBe(rows)
    const filled = fillEmptyRows(rows, DRIVES, REGULAR_A)
    expect(filled).not.toBe(rows)
    expect(filled.map((row) => row.chosen)).toEqual([REGULAR_A, SCRATCH_C])
    expect(rows[1].chosen).toBe('')
  })

  // #1009: "None" is the user's choice, not a row waiting for a drive.
  it('leaves a row the user set to None, and never hands out a held drive', () => {
    const rows = pickerRows(
      [{ kind: 'regular' }, { kind: 'regular' }],
      [drive(REGULAR_A)],
      undefined,
    )
    expect(rows.map((row) => row.chosen)).toEqual([REGULAR_A, ''])
    // The first row set to None stays empty; the waiting second row takes the freed default.
    const cleared = [{ ...rows[0], chosen: '', picked: true }, rows[1]]
    expect(fillEmptyRows(cleared, DRIVES, REGULAR_A).map((row) => row.chosen)).toEqual([
      '',
      REGULAR_A,
    ])
    const waiting = [{ ...rows[0], chosen: '' }, rows[0]]
    expect(fillEmptyRows(waiting, DRIVES, REGULAR_A).map((row) => row.chosen)).toEqual([
      REGULAR_B,
      REGULAR_A,
    ])
  })
})

describe('rowChoices', () => {
  it('offers a row its kind, minus what the other rows hold', () => {
    const rows = pickerRows([{ kind: 'regular' }, { kind: 'regular' }], DRIVES, REGULAR_A)
    expect(rowChoices(rows, 1, DRIVES).map((d) => d.batchID.toHex())).toEqual([REGULAR_B])
    expect(rowChoices(rows, 0, DRIVES).map((d) => d.batchID.toHex())).toEqual([REGULAR_A])
  })
})

describe('rowsGrant', () => {
  it('lists the chosen drives in row order and skips empty rows', () => {
    const rows = pickerRows([{ kind: 'scratch' }, { kind: 'regular' }], DRIVES, REGULAR_B)
    rows[1] = { ...rows[1], chosen: '', picked: true }
    expect(rowsGrant(rows)).toEqual([REGULAR_B])
    expect(rowsGrant([])).toEqual([])
  })
})
