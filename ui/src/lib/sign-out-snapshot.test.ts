// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { BatchId, EthAddress, PrivateKey } from '@ethersphere/bee-js'
import type { SignedInAccount } from '@snaha/swarm-id/internal'
import { describe, expect, it } from 'vitest'

import type { Account } from '$lib/types'

import { decryptSignOutSnapshot, encryptSignOutSnapshot } from './sign-out-snapshot'

const BATCH_HEX = 'c'.repeat(64)
const DERIVATION_KEY = 'f'.repeat(64)

const record: SignedInAccount = {
  id: new EthAddress('a'.repeat(40)),
  name: 'Signed out',
  createdAt: 1,
  derivationKey: DERIVATION_KEY,
  publicKey: '02' + 'ab'.repeat(32),
  access: { type: 'password', kdfSalt: 'a'.repeat(32), kdfIterations: 1 },
  encryptedSeed: 'ab'.repeat(44),
  partitionCount: 2,
  devices: [],
  connectedApps: [{ appUrl: 'https://app.example.com', appName: 'dApp', lastConnectedAt: 1 }],
  postageStamps: [
    {
      batchID: new BatchId(BATCH_HEX),
      signerKey: new PrivateKey('b'.repeat(64)),
      depth: 20,
      amount: 1n,
      bucketDepth: 16,
      blockNumber: 1,
      immutableFlag: false,
      utilization: 0,
      usable: true,
      exists: true,
      createdAt: 1,
    },
  ],
  defaultPostageStampBatchID: new BatchId(BATCH_HEX),
}

const account = { toRecord: () => record, derivationKey: DERIVATION_KEY } as unknown as Account

/** The snapshot with its envelope's version set to `version`. */
async function snapshotAt(version: number): Promise<string> {
  const envelope = JSON.parse(await encryptSignOutSnapshot(account))
  return JSON.stringify({ ...envelope, version })
}

// A version 1 snapshot was taken before the key rotation of
// GHSA-6fh9-7572-rmf9, and its drives' signer keys are public.
describe('decryptSignOutSnapshot', () => {
  it('restores a version 1 snapshot without its drives', async () => {
    const restored = await decryptSignOutSnapshot(await snapshotAt(1), DERIVATION_KEY)

    expect(restored.postageStamps).toEqual([])
    expect(restored.defaultPostageStampBatchID).toBeUndefined()
    expect(restored.connectedApps).toHaveLength(1)
  })

  it('restores a current snapshot with its drives', async () => {
    const restored = await decryptSignOutSnapshot(
      await encryptSignOutSnapshot(account),
      DERIVATION_KEY,
    )

    expect(restored.postageStamps).toHaveLength(1)
  })
})
