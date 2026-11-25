// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { DEFAULT_BEE_NODE_URL } from '@snaha/swarm-id'
import {
  DEFAULT_GNOSIS_RPC_URL,
  type NetworkSettings,
  createNetworkSettingsStorageManager,
} from '@snaha/swarm-id/internal'

import { browser } from '$app/env'

/**
 * Read through the getters, written only through `updateSettings` (pin these
 * exact endpoints) or `reset` (go back to following the defaults). Readonly on
 * purpose: a store with two write paths invites saving half a pair.
 */
export interface NetworkSettingsStore {
  readonly settings: NetworkSettings
  readonly beeNodeUrl: string
  readonly gnosisRpcUrl: string
  readonly useHoverfly: boolean
  updateSettings(newSettings: NetworkSettings): void
  reset(): void
}

function withNetworkSettingsStore(): NetworkSettingsStore {
  const storageManager = browser ? createNetworkSettingsStorageManager() : undefined

  const defaultSettings: NetworkSettings = {
    beeNodeUrl: DEFAULT_BEE_NODE_URL,
    gnosisRpcUrl: DEFAULT_GNOSIS_RPC_URL,
  }

  // Load initial settings from localStorage or use defaults
  const initialSettings = storageManager?.load() ?? defaultSettings

  let settings = $state<NetworkSettings>(initialSettings)

  function updateSettings(newSettings: NetworkSettings) {
    settings = newSettings
    storageManager?.save(newSettings)
  }

  /**
   * Back to following the defaults — storage cleared, not overwritten with
   * today's values. Saving the current defaults would pin them, so a later
   * change to `DEFAULT_BEE_NODE_URL` would never reach anyone who had once
   * pressed this.
   */
  function reset() {
    settings = defaultSettings
    storageManager?.clear()
  }

  return {
    get settings() {
      return settings
    },
    get beeNodeUrl() {
      return settings.beeNodeUrl
    },
    get gnosisRpcUrl() {
      return settings.gnosisRpcUrl
    },
    get useHoverfly() {
      return settings.useHoverfly ?? false
    },
    updateSettings,
    reset,
  }
}

export const networkSettingsStore = withNetworkSettingsStore()
