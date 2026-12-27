// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { BatchId } from '@ethersphere/bee-js'
import {
  type PostageStamp,
  UtilizationAwareStamper,
  UtilizationStoreDB,
} from '@snaha/swarm-id/internal'

import { browser } from '$app/env'

import { accountsStore } from '$lib/stores/accounts.svelte'

// ============================================================================
// Postage-stamp runtime view
//
// Stamp DATA is owned by the nested account (`accountsStore`); this module
// is the batchID-keyed RUNTIME over it: locate a stamp across accounts and
// build a utilization-aware stamper. It satisfies the lib
// `PostageStampsStoreInterface` consumed by `createSyncAccount`.
// ============================================================================

let utilizationStore: UtilizationStoreDB | undefined

/**
 * The tab's ONE utilization cache: a second instance is a second connection
 * to the same IndexedDB database for nothing.
 *
 * @throws off the browser, where there is no IndexedDB to open. Callers that
 *   can run during SSR check `browser` before asking.
 */
export const getUtilizationStore = () => {
  if (!browser) {
    throw new Error('Utilization store not available (browser only)')
  }
  if (!utilizationStore) {
    utilizationStore = new UtilizationStoreDB()
  }
  return utilizationStore
}

/**
 * Locate a LIVE stamp by batchID across all accounts. Tombstoned (`deletedAt`)
 * stamps are ignored so a deleted batch is never used to sign an upload, and
 * re-assigning a previously-deleted batch revives it (the assign flow treats
 * "not found" as a fresh add).
 */
function findStamp(batchID: BatchId): PostageStamp | undefined {
  for (const account of accountsStore.accounts) {
    const stamp = account.postageStamps.find(
      (s) => s.batchID.equals(batchID) && s.deletedAt === undefined,
    )
    if (stamp) return stamp
  }
  return undefined
}

export const postageStampsStore = {
  getStamp(batchID: BatchId): PostageStamp | undefined {
    return findStamp(batchID)
  },

  async getStamper(batchID: BatchId): Promise<UtilizationAwareStamper | undefined> {
    const stamp = findStamp(batchID)
    if (!stamp) return undefined

    return UtilizationAwareStamper.create(
      stamp.signerKey.toUint8Array(),
      stamp.batchID,
      stamp.depth,
      getUtilizationStore(),
    )
  },
}
