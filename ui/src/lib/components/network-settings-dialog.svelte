<!--
  Copyright 2026 The Swarm Authors. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->

<script lang="ts">
  import CircleAlert from '@lucide/svelte/icons/circle-alert'
  import { DEFAULT_BEE_NODE_URL } from '@snaha/swarm-id'
  import { DEFAULT_GNOSIS_RPC_URL, isHttpUrl } from '@snaha/swarm-id/internal'

  import { Alert, AlertAction, AlertDescription } from '$lib/components/ui/alert'
  import { Button } from '$lib/components/ui/button'
  import { Dialog } from '$lib/components/ui/dialog'
  import { Input } from '$lib/components/ui/input'
  import { chainIdentity, probeChainId } from '$lib/payment/chain'
  // Through the seam, never `$lib/dev/*` directly: a direct import puts the
  // local rail, the anvil cheat codes and the dev faucet key back in the
  // shipped bundle, however dead the branch that reads them.
  import { devSourceChain } from '$lib/payment/dev-funding'
  import { networkSettingsStore } from '$lib/stores/network-settings.svelte'

  interface Props {
    onclose: () => void
  }

  let { onclose }: Props = $props()

  // Dismissed until the dialog is next opened: it is mounted per opening (#1077).
  let warningVisible = $state(true)

  // OK unmounts with the alert, so focus moves on to the first field rather
  // than falling to <body>.
  function dismissWarning() {
    warningVisible = false
    document.getElementById('bee-node-url')?.focus()
  }

  let beeNodeUrl = $state(networkSettingsStore.beeNodeUrl)
  let gnosisRpcUrl = $state(networkSettingsStore.gnosisRpcUrl)
  // Captured once so the narrowing survives into the closures below.
  const source = devSourceChain
  let sourceRpcUrl = $state(source ? source.rpcUrl() : '')

  // Same http(s)-only validator the store's schema uses, so a value that saves
  // here also survives the next load (a scheme-less `localhost:1633` fails both).
  const beeNodeUrlValid = $derived(isHttpUrl(beeNodeUrl.trim()))
  const gnosisRpcUrlValid = $derived(isHttpUrl(gnosisRpcUrl.trim()))
  // Same rule as the other two: a scheme-less `localhost:31337` saves but fails
  // every probe, which the screens report as the bridged rail not existing
  // rather than as a bad URL. True when there is no dev source chain at all.
  const sourceRpcUrlValid = $derived(!source || isHttpUrl(sourceRpcUrl.trim()))
  const canSave = $derived(beeNodeUrlValid && gnosisRpcUrlValid && sourceRpcUrlValid)
  const beeNodeUrlError = $derived(beeNodeUrl.trim().length > 0 && !beeNodeUrlValid)
  const gnosisRpcUrlError = $derived(gnosisRpcUrl.trim().length > 0 && !gnosisRpcUrlValid)
  const sourceRpcUrlError = $derived(sourceRpcUrl.trim().length > 0 && !sourceRpcUrlValid)
  /** Whether the field has been edited away from what `connected` describes. */
  const gnosisRpcUrlEdited = $derived(gnosisRpcUrl.trim() !== networkSettingsStore.gnosisRpcUrl)

  /**
   * What is actually answering at the SAVED endpoint. Worth showing, because a
   * dev chain reports the same chain id as mainnet on purpose — so the URL is
   * otherwise the only clue, and a stale `localhost` looks exactly like the
   * real thing. Probed for the saved value rather than the field being edited,
   * so typing a URL does not fire a request per keystroke — and hidden as soon
   * as the two differ, since otherwise typing the real mainnet RPC over a stale
   * `localhost` leaves "funds here are not real" sitting under the mainnet URL
   * that was just entered.
   *
   * A chain that is neither says so rather than borrowing either line: nothing
   * in the app works there, and calling it fake would be an all-clear about
   * somebody's real funds.
   */
  const connected = chainIdentity(networkSettingsStore.gnosisRpcUrl).then(
    (identity) => {
      switch (identity.kind) {
        case 'mainnet':
          return { label: 'Gnosis Chain', tone: 'text-muted-foreground' }
        case 'dev':
          return { label: 'Gnosis Chain (fake) — funds here are not real', tone: 'font-medium' }
        case 'unsupported':
          return {
            label: `Not Gnosis Chain — this endpoint serves chain ${identity.chainId}`,
            tone: 'text-destructive',
          }
      }
    },
    () => ({ label: 'Not reachable', tone: 'text-destructive' }),
  )

  /**
   * The payment source chain, checked the same way. Dev builds only: it exists
   * so a bridged payment can be rehearsed, and a production build has Relay's
   * real chains instead. Reported by chain id rather than genesis, since it
   * stands in for a chain it is not pretending to be.
   *
   * Not probed at all when there is no such chain — a shipped page must not ask
   * `localhost` anything.
   */
  const sourceConnected = source
    ? probeChainId(source.rpcUrl()).then(
        (chainId) =>
          chainId === source.chainId
            ? { label: 'Ethereum Mainnet (fake)', tone: 'font-medium' }
            : {
                label: `Unexpected chain ${chainId} — expected ${source.chainId}`,
                tone: 'text-destructive',
              },
        () => ({
          label: 'Not reachable — bridged payments will be unavailable',
          tone: 'text-destructive',
        }),
      )
    : Promise.resolve(undefined)

  function save() {
    if (!canSave) {
      return
    }
    networkSettingsStore.updateSettings({
      beeNodeUrl: beeNodeUrl.trim(),
      gnosisRpcUrl: gnosisRpcUrl.trim(),
    })
    // Kept out of the shared settings record: it is dev-only and never syncs.
    // The rail reads it per access, so this takes effect without a reload.
    source?.saveRpcUrl(sourceRpcUrl.trim())
    onclose()
  }

  // Fill the fields with the defaults; only persisted once the user hits Save.
  function resetToDefaults() {
    beeNodeUrl = DEFAULT_BEE_NODE_URL
    gnosisRpcUrl = DEFAULT_GNOSIS_RPC_URL
  }
</script>

<Dialog title="Network settings" {onclose}>
  {#if warningVisible}
    <!-- The Figma alert: muted, with its OK centred on the row. -->
    <Alert class="bg-muted">
      <CircleAlert />
      <AlertDescription class="text-foreground">
        Wrong settings can stop Swarm ID from working or expose your activity. Only change them if
        you know what you're doing.
      </AlertDescription>
      <AlertAction class="top-1/2 -translate-y-1/2">
        <Button variant="outline" size="xs" onclick={dismissWarning}>OK</Button>
      </AlertAction>
    </Alert>
  {/if}

  <div class="flex w-full flex-col gap-2">
    <label for="bee-node-url" class="text-sm font-medium">Bee address</label>
    <Input
      id="bee-node-url"
      bind:value={beeNodeUrl}
      placeholder={DEFAULT_BEE_NODE_URL}
      class="font-mono"
      aria-invalid={beeNodeUrlError}
    />
    {#if beeNodeUrlError}
      <p class="text-destructive text-xs">Please enter a valid URL</p>
    {/if}
  </div>

  <div class="flex w-full flex-col gap-2">
    <label for="gnosis-rpc-url" class="text-sm font-medium">Gnosis Chain RPC</label>
    <Input
      id="gnosis-rpc-url"
      bind:value={gnosisRpcUrl}
      placeholder={DEFAULT_GNOSIS_RPC_URL}
      class="font-mono"
      aria-invalid={gnosisRpcUrlError}
    />
    {#if gnosisRpcUrlError}
      <p class="text-destructive text-xs">Please enter a valid URL</p>
    {:else if !gnosisRpcUrlEdited}
      {#await connected then chain}
        <p class="text-xs {chain.tone}">Connected to: {chain.label}</p>
      {/await}
    {/if}
  </div>

  {#if source}
    <div class="flex w-full flex-col gap-2">
      <label for="source-rpc-url" class="text-sm font-medium"> Ethereum Mainnet RPC (fake) </label>
      <Input
        id="source-rpc-url"
        bind:value={sourceRpcUrl}
        placeholder={source.defaultRpcUrl}
        class="font-mono"
        aria-invalid={sourceRpcUrlError}
      />
      {#if sourceRpcUrlError}
        <p class="text-destructive text-xs">Please enter a valid URL</p>
      {:else}
        {#await sourceConnected then chain}
          {#if chain}
            <p class="text-xs {chain.tone}">Connected to: {chain.label}</p>
          {/if}
        {/await}
      {/if}
      <p class="text-muted-foreground text-xs">
        Only for rehearsing a bridged payment. Paying from Gnosis needs no source chain at all.
      </p>
    </div>
  {/if}

  <div class="flex w-full items-center gap-2">
    <Button disabled={!canSave} onclick={save}>Save</Button>
    <Button variant="outline" onclick={onclose}>Cancel</Button>
    <Button variant="ghost" class="ml-auto" onclick={resetToDefaults}>Reset</Button>
  </div>
</Dialog>
