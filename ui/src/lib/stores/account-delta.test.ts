// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * The receive half of `account-delta` in the SwarmID tab (#608).
 *
 * What these pin is the pair of rules a consumer gets wrong in opposite
 * directions: a merge that keeps the wire's stripped session fields logs this
 * device out of apps nobody revoked, and one that always keeps ours ignores the
 * revoke it was sent. Plus the echo guard — folding a peer's delta must not
 * publish anything, or two devices trade the same change forever.
 */
import { BatchId, EthAddress } from '@ethersphere/bee-js'
import {
  type AccountStateSnapshot,
  type ConnectedApp,
  type SignedInAccount,
  createAccountsStorageManager,
} from '@snaha/swarm-id/internal'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DELETED_ELSEWHERE_MESSAGE } from '$lib/account-deleted'

import { applyAccountDelta } from './account-delta'
import { accountsStore, setAccountsSyncHook } from './accounts.svelte'
import { sessionStore } from './session.svelte'
import { toastStore } from './toast.svelte'

// Same harness as `accounts.svelte.test.ts`: the store reads `browser` and
// `window.localStorage` at import time, and `browser: false` keeps the
// boot-time load and the cross-tab listener out of the way.
vi.mock('$app/env', () => ({ browser: false }))

vi.hoisted(() => {
  const backing = new Map<string, string>()
  const localStorageStub = {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => void backing.set(key, value),
    removeItem: (key: string) => void backing.delete(key),
    clear: () => backing.clear(),
  }
  Object.assign(globalThis, {
    window: {
      localStorage: localStorageStub,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => true,
    },
    localStorage: localStorageStub,
  })
})

const ID_HEX = 'a'.repeat(40)
const OTHER_ID_HEX = 'b'.repeat(40)
const APP_URL = 'https://dapp.example.com'
const OTHER_APP_URL = 'https://other.example.com'
const APP_SECRET = '44'.repeat(32)
const BATCH_ID_HEX = 'cc'.repeat(32)
const PEER_BATCH_ID_HEX = 'dd'.repeat(32)
const CREATED_AT = 1_000_000

function localApp(overrides?: Partial<ConnectedApp>): ConnectedApp {
  return {
    appUrl: APP_URL,
    appName: 'dApp',
    lastConnectedAt: CREATED_AT,
    appSecret: APP_SECRET,
    connectedUntil: CREATED_AT + 1_000,
    ...overrides,
  }
}

/**
 * A held, signed-in account. Typed as that member rather than the `Account`
 * union: every case here starts from one, and the union needs a cast that
 * would turn a schema change into runtime test noise instead of a type error.
 * The signed-out case reaches its state through `signOut()`, as the app does.
 */
function record(overrides?: Partial<SignedInAccount>): SignedInAccount {
  return {
    id: new EthAddress(ID_HEX),
    name: 'Local Name',
    createdAt: CREATED_AT,
    derivationKey: 'f'.repeat(64),
    publicKey: '02' + 'ab'.repeat(32),
    access: { type: 'password', kdfSalt: 'a'.repeat(32), kdfIterations: 1 },
    encryptedSeed: 'ab'.repeat(44),
    partitionCount: 2,
    devices: [],
    connectedApps: [localApp()],
    postageStamps: [],
    ...overrides,
  }
}

/**
 * A peer's snapshot as it arrives: the schema strips `appSecret` and
 * `connectedUntil` off every entry on receive, so the fixtures must not carry
 * them either — a test that leaves them in tests a message that cannot exist.
 */
function delta(overrides?: {
  accountId?: string
  connectedApps?: ConnectedApp[]
  accountName?: string
  accountNameAt?: number
  defaultPostageStampBatchID?: string
  defaultStampAt?: number
  deleted?: boolean
  deletedAt?: number
}): AccountStateSnapshot {
  return {
    version: 1,
    timestamp: CREATED_AT + 5_000,
    accountId: overrides?.accountId ?? ID_HEX,
    metadata: {
      accountName: overrides?.accountName ?? 'Local Name',
      defaultPostageStampBatchID: overrides?.defaultPostageStampBatchID,
      publicKey: '02' + 'ab'.repeat(32),
      settings: undefined,
      accountNameAt: overrides?.accountNameAt ?? CREATED_AT,
      defaultStampAt: overrides?.defaultStampAt ?? CREATED_AT,
      settingsAt: CREATED_AT,
      deleted: overrides?.deleted ?? false,
      deletedAt: overrides?.deletedAt ?? CREATED_AT,
      createdAt: CREATED_AT,
      lastModified: CREATED_AT + 5_000,
      devices: [],
      partitionCount: 2,
    },
    connectedApps: overrides?.connectedApps ?? [
      { appUrl: APP_URL, appName: 'dApp', lastConnectedAt: CREATED_AT },
    ],
    postageStamps: [],
  }
}

/** Read what is actually persisted, through an independent manager instance. */
function storedApp(appUrl = APP_URL): ConnectedApp | undefined {
  const account = createAccountsStorageManager()
    .load()
    .find((entry) => entry.id.equals(new EthAddress(ID_HEX)))
  return account && 'connectedApps' in account
    ? account.connectedApps.find((app) => app.appUrl === appUrl)
    : undefined
}

beforeEach(() => {
  accountsStore.clear()
  setAccountsSyncHook(undefined)
})

describe('applyAccountDelta', () => {
  it('folds a peer’s revoke into stored truth', () => {
    accountsStore.add(record())
    const revokedAt = CREATED_AT + 5_000

    applyAccountDelta(
      delta({
        connectedApps: [
          {
            appUrl: APP_URL,
            appName: 'dApp',
            lastConnectedAt: CREATED_AT,
            disconnectedAt: revokedAt,
            revokedAt,
          },
        ],
      }),
    )

    expect(storedApp()?.revokedAt).toBe(revokedAt)
    // The credential goes with it, or an unpartitioned proxy reading this
    // record stays authenticated for an app that was removed.
    expect(storedApp()?.appSecret).toBeUndefined()
  })

  // The wire carries no session fields at all, so a merely NEWER entry — a
  // rename, a reconnect on another device — would otherwise blank the secret
  // this device is actively using.
  it('keeps this device’s session for an app the delta did not end', () => {
    accountsStore.add(record())

    applyAccountDelta(
      delta({
        connectedApps: [
          {
            appUrl: APP_URL,
            appName: 'dApp renamed elsewhere',
            lastConnectedAt: CREATED_AT + 5_000,
          },
        ],
      }),
    )

    expect(storedApp()?.appName).toBe('dApp renamed elsewhere')
    expect(storedApp()?.appSecret).toBe(APP_SECRET)
    expect(storedApp()?.connectedUntil).toBe(CREATED_AT + 1_000)
  })

  // A plain Disconnect is not a tombstone, so the entry survives — but the
  // session it names does not.
  it('ends the session on a disconnect newer than ours', () => {
    accountsStore.add(record())

    applyAccountDelta(
      delta({
        connectedApps: [
          {
            appUrl: APP_URL,
            appName: 'dApp',
            lastConnectedAt: CREATED_AT,
            disconnectedAt: CREATED_AT + 5_000,
          },
        ],
      }),
    )

    expect(storedApp()?.revokedAt).toBeUndefined()
    expect(storedApp()?.appSecret).toBeUndefined()
  })

  it('learns about an app connected on another device', () => {
    accountsStore.add(record())

    applyAccountDelta(
      delta({
        connectedApps: [
          { appUrl: APP_URL, appName: 'dApp', lastConnectedAt: CREATED_AT },
          { appUrl: OTHER_APP_URL, appName: 'other', lastConnectedAt: CREATED_AT + 5_000 },
        ],
      }),
    )

    expect(storedApp(OTHER_APP_URL)?.appName).toBe('other')
    // ...without losing our own session for the app we already had.
    expect(storedApp()?.appSecret).toBe(APP_SECRET)
  })

  it('folds the scalars on their own clocks, in both directions', () => {
    accountsStore.add(record())

    applyAccountDelta(delta({ accountName: 'Renamed', accountNameAt: CREATED_AT + 5_000 }))
    expect(accountsStore.get(ID_HEX)?.name).toBe('Renamed')

    applyAccountDelta(delta({ accountName: 'Older', accountNameAt: CREATED_AT + 1 }))
    expect(accountsStore.get(ID_HEX)?.name).toBe('Renamed')
  })

  it('follows a default stamp moved on another device', () => {
    accountsStore.add(record({ defaultPostageStampBatchID: new BatchId(BATCH_ID_HEX) }))

    applyAccountDelta(
      delta({
        defaultPostageStampBatchID: PEER_BATCH_ID_HEX,
        defaultStampAt: CREATED_AT + 5_000,
      }),
    )

    expect(accountsStore.get(ID_HEX)?.defaultPostageStampBatchID?.toHex()).toBe(PEER_BATCH_ID_HEX)
  })

  // The echo guard. `applyRefreshed` commits with `skipSync`, so nothing
  // reaches the propagation seam — the proxy states the same rule as
  // `source === "bus"`. Without it two devices trade one change forever.
  it('publishes nothing back', () => {
    accountsStore.add(record())
    const syncHook = vi.fn()
    setAccountsSyncHook(syncHook)

    applyAccountDelta(delta({ accountName: 'Renamed', accountNameAt: CREATED_AT + 5_000 }))
    expect(syncHook).not.toHaveBeenCalled()

    // A control, or the assertion above would also pass with the seam unwired.
    accountsStore.get(ID_HEX)?.rename('Renamed here')
    expect(syncHook).toHaveBeenCalledTimes(1)
  })

  it('ignores a delta for an account this device does not hold', () => {
    accountsStore.add(record())

    applyAccountDelta(
      delta({
        accountId: OTHER_ID_HEX,
        accountName: 'Elsewhere',
        accountNameAt: CREATED_AT + 5_000,
      }),
    )

    expect(accountsStore.get(ID_HEX)?.name).toBe('Local Name')
  })

  // The remnant kept no `derivationKey`; writing synced state back onto it
  // would resurrect an account the user signed out of.
  it('ignores a delta for a signed-out account', () => {
    const account = accountsStore.add(record())
    account.signOut('encrypted-state')

    applyAccountDelta(delta({ accountName: 'Renamed', accountNameAt: CREATED_AT + 5_000 }))

    expect(accountsStore.get(ID_HEX)?.name).not.toBe('Renamed')
  })
})

describe('applyAccountDelta — account deletion', () => {
  const DELETED_AT = CREATED_AT + 5_000

  afterEach(() => {
    vi.restoreAllMocks()
    sessionStore.clearCurrentAccount()
  })

  it('forgets an account a peer deleted, and says so', () => {
    const account = accountsStore.add(record())
    sessionStore.setCurrentAccount(account.id)
    const syncHook = vi.fn()
    setAccountsSyncHook(syncHook)
    const show = vi.spyOn(toastStore, 'show')

    applyAccountDelta(delta({ deleted: true, deletedAt: DELETED_AT }))

    expect(accountsStore.get(ID_HEX)).toBeUndefined()
    expect(createAccountsStorageManager().load()).toHaveLength(0)
    expect(sessionStore.currentAccountId).toBeUndefined()
    expect(show).toHaveBeenCalledWith(DELETED_ELSEWHERE_MESSAGE)
    // Folded from a peer, so nothing is published back at it.
    expect(syncHook).not.toHaveBeenCalled()
  })

  it('leaves the current session alone when another account is deleted', () => {
    accountsStore.add(record())
    const other = accountsStore.add(record({ id: new EthAddress(OTHER_ID_HEX) }))
    sessionStore.setCurrentAccount(other.id)

    applyAccountDelta(delta({ deleted: true, deletedAt: DELETED_AT }))

    expect(accountsStore.get(ID_HEX)).toBeUndefined()
    expect(sessionStore.currentAccountId).toBe(OTHER_ID_HEX)
  })

  it('keeps an account restored after the deletion', () => {
    accountsStore.add(record({ deleted: false, deletedAt: DELETED_AT + 1 }))

    applyAccountDelta(delta({ deleted: true, deletedAt: DELETED_AT }))

    expect(accountsStore.get(ID_HEX)?.deleted).toBe(false)
  })

  // The deleting device keeps its record until its own publish has landed;
  // a peer's delta in that window must neither remove it early nor undo it.
  it('does not act on the deletion this device is still publishing', () => {
    const account = accountsStore.add(record())
    account.markDeleted()
    const show = vi.spyOn(toastStore, 'show')

    applyAccountDelta(delta({ deleted: false, deletedAt: CREATED_AT }))
    applyAccountDelta(delta({ deleted: true, deletedAt: DELETED_AT }))

    expect(accountsStore.get(ID_HEX)?.deleted).toBe(true)
    expect(show).not.toHaveBeenCalled()
  })

  it('does not bring back an account this device already removed', () => {
    accountsStore.add(record())
    accountsStore.remove(ID_HEX)

    applyAccountDelta(delta({ deleted: false, deletedAt: DELETED_AT }))

    expect(accountsStore.get(ID_HEX)).toBeUndefined()
  })
})
