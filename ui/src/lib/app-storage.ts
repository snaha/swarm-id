// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * Storage the app provides itself, through a subsidised gateway (#1009, #999).
 */
import { DEFAULT_BEE_NODE_URL } from '@snaha/swarm-id'

import { networkSettingsStore } from '$lib/stores/network-settings.svelte'

/**
 * Whether to offer the app's storage: the app said it has some (`appStorage`
 * on the popup's URL), and the user is on the default Bee node. The proxy
 * drops the gateway for anyone on their own node (`handleParentIdentify`), so
 * offering it there would hand the app a session with nowhere to write.
 */
export function appStorageOffered(asked: boolean): boolean {
  return asked && networkSettingsStore.beeNodeUrl === DEFAULT_BEE_NODE_URL
}
