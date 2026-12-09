// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import {
  type Permissions,
  PermissionsSchema,
  STORAGE_CHALLENGE_KEY,
} from '@snaha/swarm-id/internal'

import type { Account } from '$lib/types'

/**
 * A dApp connection request, parsed from the URL hash the @snaha/swarm-id
 * client puts on the connect popup (e.g. #origin=…&appName=…&challenge=…).
 * Held in memory so it survives in-popup navigation through the account
 * creation flow; lost on reload by design (the user can retry from the dApp).
 */
export interface ConnectRequest {
  appOrigin: string
  appName: string
  appDescription?: string
  appIcon?: string
  /**
   * Set when the proxy iframe could not share localStorage with this popup
   * (storage partitioning). The app secret then goes back to the iframe via
   * a `setSecret` postMessage instead of a storage event.
   */
  partitionChallenge?: string
  /**
   * What the app asked for (#862): `drives` is `"all"`, or a row per drive
   * for the done page's picker. Absent when the app asked for nothing, which
   * keeps the account default.
   */
  permissions?: Permissions
  /** The app offers storage of its own (a subsidised gateway), #1009. */
  appStorage?: boolean
}

/**
 * An approved connection the done page has yet to commit: the handshake
 * runs on "Go to app", after the drive picker, so a partitioned session is
 * handed exactly the drives the grant names. `appSecret` is this one app's
 * secret, derived at unlock or reused from a still-valid prior connection;
 * the master key material never reaches this store.
 */
export interface PendingConnect {
  account: Account
  appSecret: string
}

/**
 * Remembers (per popup tab) a challenge we already matched in localStorage.
 * The challenge key is consumed on first match, so without this marker a
 * reload or back-navigation re-running initFromHash would misread the missing
 * key as partitioned storage and hand the session over on a channel the dApp
 * is not listening on.
 */
const CHALLENGE_MATCHED_KEY = 'swarm-id-challenge-matched'

function deriveAppName(origin: string): string {
  try {
    return new URL(origin).hostname.split('.')[0] || origin
  } catch {
    return origin
  }
}

let request = $state<ConnectRequest | undefined>(undefined)
// Whether the user just passed the account's security method (passkey,
// wallet, password) to connect, rather than reusing a still-valid prior
// connection. The done page confirms it with a toast (#1009).
let verified = $state(false)
let pending = $state<PendingConnect | undefined>(undefined)

function parsePermissions(raw: string | null): Permissions | undefined {
  if (raw === null) return undefined
  try {
    const parsed = PermissionsSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

export const connectStore = {
  get request() {
    return request
  },

  get verified() {
    return verified
  },

  setVerified(value: boolean) {
    verified = value
  },
  get pending() {
    return pending
  },
  setPending(value: PendingConnect) {
    pending = value
  },

  /**
   * Parse a connect request from the popup URL hash. Keeps any previously
   * parsed request when the hash carries none (e.g. back-navigation to
   * /connect). Returns whether a request is active afterwards.
   */
  initFromHash(hash: string): boolean {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- ephemeral, parsed and discarded
    const params = new URLSearchParams(hash.slice(1))
    const appOrigin = params.get('origin')
    if (!appOrigin) {
      return request !== undefined
    }

    // Storage partitioning detection: the proxy iframe wrote this challenge
    // to localStorage right before opening the popup. If we can't read it
    // (and didn't already consume it earlier in this tab), our storage is
    // partitioned from the iframe's.
    let partitionChallenge: string | undefined = undefined
    const challenge = params.get('challenge')
    if (challenge) {
      if (localStorage.getItem(STORAGE_CHALLENGE_KEY) === challenge) {
        localStorage.removeItem(STORAGE_CHALLENGE_KEY)
        sessionStorage.setItem(CHALLENGE_MATCHED_KEY, challenge)
      } else if (sessionStorage.getItem(CHALLENGE_MATCHED_KEY) !== challenge) {
        partitionChallenge = challenge
      }
    }

    request = {
      appOrigin,
      appName: params.get('appName') ?? deriveAppName(appOrigin),
      appDescription: params.get('appDescription') ?? undefined,
      appIcon: params.get('appIcon') ?? undefined,
      partitionChallenge,
      permissions: parsePermissions(params.get('permissions')),
      appStorage: params.get('appStorage') === '1',
    }
    return true
  },

  clear() {
    request = undefined
    verified = false
    pending = undefined
  },
}
