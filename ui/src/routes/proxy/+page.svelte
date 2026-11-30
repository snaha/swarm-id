<!--
  Copyright 2026 The Swarm Authors. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->

<!--
  Iframe proxy endpoint. dApps embed this page in a hidden iframe via the
  @snaha/swarm-id client; the library renders the auth button into the
  container and handles the postMessage protocol.
-->
<script lang="ts">
  import { onMount } from 'svelte'

  import init, { HoverflyClient } from '@omnipin/hoverfly'
  import { withTimeout } from '@snaha/swarm-id'
  import { initProxy } from '@snaha/swarm-id/internal'

  import { busSignalingUrl } from '$lib/bus-signaling-url'

  // Account-bus signaling server (docs/Account-Bus.md). Shared with the SwarmID
  // tab's publisher, so a build cannot end up with a bus on one and not the other.
  const signalingUrl = busSignalingUrl()

  let container = $state<HTMLDivElement>()

  /** Mainnet bootnode, and the hourly re-derived list of browser-dialable peers. */
  const HOVERFLY_BOOTSTRAP = '/dnsaddr/mainnet.ethswarm.org'
  const HOVERFLY_PEERS_SEED_URL =
    'https://raw.githubusercontent.com/omnipin/hoverfly-peers/main/peers.ws.json'
  const HOVERFLY_PEERS_KEY = 'hoverfly-peers'
  /** The values hoverfly's own upload dApp runs its foreground node with. */
  const HOVERFLY_MAINTENANCE_SECS = 300
  const HOVERFLY_DISCOVER_WAIT_SECS = 8
  const HOVERFLY_WARM_POOL = 8
  const HOVERFLY_TIMEOUT_SECS = 30
  const HOVERFLY_START_WAIT_MS = 30_000
  const MAINNET = 1n

  /** Experimental (#306), started only when the network settings ask for it. */
  async function startHoverfly() {
    await init()
    const node = new HoverflyClient(undefined, MAINNET, undefined, HOVERFLY_TIMEOUT_SECS)
    // ponytail: localStorage, not IndexedDB; the list is ~100 kB and best effort.
    try {
      const saved = localStorage.getItem(HOVERFLY_PEERS_KEY)
      if (saved) node.loadPeers(saved)
    } catch (error) {
      console.warn('[hoverfly] saved peers unreadable', error)
    }
    try {
      const seed = await fetch(HOVERFLY_PEERS_SEED_URL)
      if (seed.ok) node.mergePeers(await seed.text())
    } catch (error) {
      console.warn('[hoverfly] peer seed unavailable', error)
    }
    // Reads time out until some sessions are open, so wait for them; but not for
    // long, as peers can also be dialed on demand from the seed.
    const started = performance.now()
    const ready = node
      .start(
        HOVERFLY_BOOTSTRAP,
        HOVERFLY_MAINTENANCE_SECS,
        HOVERFLY_DISCOVER_WAIT_SECS,
        HOVERFLY_WARM_POOL,
      )
      .then((peers) => {
        console.info(
          `[hoverfly] discovery done in ${Math.round(performance.now() - started)} ms: ${peers} peers`,
        )
        localStorage.setItem(HOVERFLY_PEERS_KEY, node.exportPeers())
      })
      .catch((error) => console.warn('[hoverfly] discovery failed', error))
    await withTimeout(ready, HOVERFLY_START_WAIT_MS, '[hoverfly] discovery still running').catch(
      (error) => console.warn(error.message),
    )
    return node
  }

  onMount(() => {
    const proxy = initProxy({ signalingUrl, startHoverfly })
    if (container) {
      proxy.setAuthButtonContainer(container)
    }
  })
</script>

<div bind:this={container} class="h-svh w-full"></div>

<style>
  /* Embedded in the dApp's page — blend in instead of painting our theme. */
  :global(body) {
    background: transparent;
    overflow: hidden;
  }
</style>
