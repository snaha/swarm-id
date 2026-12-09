// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it } from 'vitest'

import { appStorageOffered } from './app-storage'
import { networkSettingsStore } from './stores/network-settings.svelte'

describe('appStorageOffered', () => {
  afterEach(() => networkSettingsStore.reset())

  it('offers what the app said it has, on the default node', () => {
    expect(appStorageOffered(true)).toBe(true)
    expect(appStorageOffered(false)).toBe(false)
  })

  // The proxy drops the gateway on the user's own node, so the offer would
  // leave the session with nowhere to write.
  it('never offers it on a node of the user’s own', () => {
    networkSettingsStore.updateSettings({
      ...networkSettingsStore.settings,
      beeNodeUrl: 'http://localhost:1633',
    })
    expect(appStorageOffered(true)).toBe(false)
  })
})
