<!--
  Copyright 2026 The Swarm Authors. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->
<!--
  Post-connect confirmation, and where the connection is committed: the
  chooser hands over the unlocked account (`connectStore.pending`), the user
  settles the drives, and "Go to app" runs the handshake with the grant —
  so a partitioned session is handed exactly the drives the grant names
  (#862). The middle is what the app suggests (SwarmID-MVP, CONNECT —
  INITIAL SETUP, #1009):
  - a list of drives: one row each, regular rows first, with a select over
    the account's drives of that kind — "None" first, "Add new drive…" last —
    or a "Set up a drive" button when it has none;
  - "all": one checkbox, with the live-grant warning;
  - no drives: nothing, and the app gets the account default, if any;
    an empty list: nothing, and no drive.
  A reconnect starts from what the app holds and only adds to it
  (`connectDriveGrant`): a drive is taken away on the app's page.
  Under the drives, the sharing switches the app asked for that are not
  already on (#885), each off; one turned on is pinned for this app.
  Nothing here blocks "Go to app": the user is in control, and the app
  finds out what it got from `getDrives()` and asks again when it needs to.
-->
<script lang="ts">
  import { onMount } from 'svelte'

  import ArrowRight from '@lucide/svelte/icons/arrow-right'
  import {
    type AppPermissions,
    type ConnectedApp,
    type PermissionName,
    effectivePermissions,
  } from '@snaha/swarm-id/internal'

  import { goto } from '$app/navigation'
  import { resolve } from '$app/paths'

  import { appStorageOffered } from '$lib/app-storage'
  import AccountAvatar from '$lib/components/account-avatar.svelte'
  import AppHeader from '$lib/components/app-header.svelte'
  import CrossAppDataHeading from '$lib/components/cross-app-data-heading.svelte'
  import DriveAddDialog from '$lib/components/drive-add-dialog.svelte'
  import { DRIVE_KIND_ICON } from '$lib/components/drive-kind-icon.svelte'
  import { Button } from '$lib/components/ui/button'
  import { Select, type SelectOption } from '$lib/components/ui/select'
  import { Switch } from '$lib/components/ui/switch'
  import { type ConnectGrant, commitConnect } from '$lib/connect-handshake'
  import {
    ADD_NEW_DRIVE,
    type PickerRow,
    fillEmptyRows,
    kindOf,
    pickerRows,
    rowChoices,
  } from '$lib/drive-request'
  import { driveDisplayName } from '$lib/drives'
  import {
    SWITCH_COPY,
    askedPatch,
    connectDriveGrant,
    switchAriaLabel,
    switchDescription,
    switchesToAsk,
  } from '$lib/permissions-request'
  import routes from '$lib/routes'
  import { accountsStore } from '$lib/stores/accounts.svelte'
  import { connectStore } from '$lib/stores/connect.svelte'
  import { sessionStore } from '$lib/stores/session.svelte'
  import { toastStore } from '$lib/stores/toast.svelte'
  import { truncateAddress } from '$lib/utils'

  const AVATAR_SIZE = 80

  const account = $derived(
    sessionStore.currentAccountId ? accountsStore.get(sessionStore.currentAccountId) : undefined,
  )
  const request = connectStore.request
  const pending = connectStore.pending
  const requested = request?.permissions?.drives

  const drives = $derived(account?.stamps ?? [])
  const regularDrives = $derived(drives.filter((drive) => kindOf(drive) === 'regular'))
  const defaultBatchHex = $derived(
    account?.defaultPostageStampBatchID?.toHex() ?? regularDrives[0]?.batchID.toHex(),
  )

  let rows = $state<PickerRow[]>([])
  let grantAll = $state(false)
  /** The app's entry before this connect: what a reconnect starts from. */
  let existing = $state<ConnectedApp | undefined>(undefined)
  /** "All drives" already held: the box shows it, and is changed on the app's page. */
  const holdsAll = $derived(existing?.revokedAt === undefined && existing?.drives === 'all')
  /** The app holds drives of its own already, which this screen does not take away. */
  const holdsDrives = $derived(
    existing?.revokedAt === undefined &&
      (existing?.drives === 'all' || (existing?.drives?.length ?? 0) > 0),
  )
  /**
   * The app offers storage of its own and asks for a regular drive: one switch
   * stands in for the regular rows (SwarmID-MVP, "Subsidised storage", #1009).
   * On by default only for an account with no regular drive to use instead.
   */
  const offersStorage = $derived(
    appStorageOffered(request?.appStorage === true) && rows.some((row) => row.kind === 'regular'),
  )
  let useAppStorage = $state(false)
  // Regular rows come first (`pickerRows`), so the switch sits above row 0.
  const regularRows = $derived(rows.filter((row) => row.kind === 'regular'))
  /** The sharing switches (#885): what was in effect at load, and what they show now. */
  let initialSharing = $state<AppPermissions>({ dataSharing: true, writeAccess: true })
  let sharing = $state<AppPermissions>({ dataSharing: true, writeAccess: true })

  /** Flip a switch; write access cannot outlive data sharing. */
  function flip(name: PermissionName) {
    sharing[name] = !sharing[name]
    if (name === 'dataSharing' && !sharing.dataSharing) sharing.writeAccess = false
  }
  // Write access stays on screen while data sharing is off, disabled: both
  // asked for means both shown, and one enables the other.
  const switches = $derived(switchesToAsk(request?.permissions, initialSharing))
  /** Whether the app suggested anything to set up here. */
  const asksSetup = $derived(
    requested === 'all' ||
      (Array.isArray(requested) && requested.length > 0) ||
      switches.length > 0,
  )
  /** The row the Add drive dialog is creating for. */
  let addingFor = $state<number | undefined>(undefined)
  /** Re-mounts the selects after the dialog closes: a cancelled "Add new
   * drive…" left the native select on that entry with the row unchanged. */
  let selectEpoch = $state(0)
  let batchesBeforeAdd = new Set<string>()

  function labelFor(batchHex: string, name: string): string {
    return name + (batchHex === defaultBatchHex ? ' (default)' : '')
  }

  function optionsFor(index: number): SelectOption[] {
    const choices = rowChoices(rows, index, drives).map((drive) => ({
      value: drive.batchID.toHex(),
      label: labelFor(drive.batchID.toHex(), driveDisplayName(drive)),
      icon: DRIVE_KIND_ICON[kindOf(drive)],
    }))
    return [
      { value: '', label: 'None' },
      ...choices,
      { value: ADD_NEW_DRIVE, label: 'Add new drive…' },
    ]
  }

  function choose(index: number, value: string) {
    if (value === ADD_NEW_DRIVE) {
      openAddDialog(index)
    } else {
      rows[index] = { ...rows[index], chosen: value, picked: true }
    }
  }

  function openAddDialog(index: number) {
    batchesBeforeAdd = new Set(drives.map((drive) => drive.batchID.toHex()))
    addingFor = index
  }

  function closeAddDialog() {
    addingFor = undefined
    selectEpoch += 1
  }

  /** The dialog added a drive: the row it was opened for takes it. */
  function onDriveAdded(message: string) {
    toastStore.show(message)
    const added = drives.find((drive) => !batchesBeforeAdd.has(drive.batchID.toHex()))
    if (addingFor !== undefined && added) {
      rows[addingFor] = { ...rows[addingFor], chosen: added.batchID.toHex(), picked: true }
      // A drive of their own, set up from here, is the user choosing it.
      if (rows[addingFor].kind === 'regular') useAppStorage = false
    }
  }

  onMount(() => {
    if (!account || !request || !pending) {
      goto(resolve(routes.ROOT))
      return
    }
    // A reconnect starts from what the app already holds.
    existing = account.connectedApps.find((app) => app.appUrl === request.appOrigin)
    const held =
      existing?.revokedAt === undefined && Array.isArray(existing?.drives)
        ? existing.drives.map((batch) => batch.toHex())
        : []
    if (Array.isArray(requested)) {
      rows = pickerRows(requested, drives, defaultBatchHex, held)
    }
    // A reconnect keeps the earlier choice; a first one is on only for an
    // account with no regular drive to use instead.
    const chosenBefore = existing?.revokedAt === undefined ? existing?.appStorage : undefined
    useAppStorage = offersStorage && (chosenBefore ?? regularDrives.length === 0)
    grantAll = holdsAll
    initialSharing = effectivePermissions(existing, account.settings)
    sharing = { ...initialSharing }
    if (connectStore.verified) toastStore.show('Security verification successful')
  })

  // A drive created meanwhile in another tab of the identity UI — its Storage
  // tab, another popup — reaches the account store over the storage event; a
  // row still waiting on one takes it, unless the user picked it (#879). Not while the Add drive
  // dialog is open: its drive belongs to the row it was opened for, and
  // `onDriveAdded` runs before the dialog closes and this runs again.
  $effect(() => {
    if (addingFor !== undefined) return
    const filled = fillEmptyRows(rows, drives, defaultBatchHex)
    if (filled !== rows) rows = filled
  })

  /** The drives, and a pin for each switch turned on here; nothing for none. */
  function grantFor(): ConnectGrant | undefined {
    const grant = {
      // On the app's storage, the regular rows grant nothing: with no stamp
      // of the user's to write with, the session writes through the gateway.
      ...connectDriveGrant(
        existing,
        requested,
        grantAll,
        useAppStorage ? rows.filter((row) => row.kind !== 'regular') : rows,
        defaultBatchHex,
      ),
      ...askedPatch(initialSharing, sharing, switches),
      // Written either way, so "off" is enforced too, not left to the
      // fallback that uses the gateway when no stamp resolves (#1108).
      // Unchanged, it is left alone, as the drives are.
      ...(offersStorage && useAppStorage !== existing?.appStorage && { appStorage: useAppStorage }),
    }
    return Object.keys(grant).length > 0 ? grant : undefined
  }

  function goToApp() {
    if (!account || !request || !pending) {
      return
    }
    commitConnect(account, request, pending.appSecret, grantFor())
    connectStore.clear()
    window.close()
  }
</script>

{#if account && request}
  <div class="flex min-h-svh flex-col">
    <AppHeader />
    <main class="flex w-full flex-1 flex-col items-center justify-center px-8 pb-24">
      <div class="flex w-full max-w-96 flex-col items-center gap-8">
        <div class="flex w-full flex-col items-center gap-4">
          <AccountAvatar
            value={account.id.toHex()}
            size={AVATAR_SIZE}
            class="shrink-0 overflow-hidden rounded-lg"
          />
          <div class="flex w-full flex-col items-center gap-2 text-center">
            <p class="w-full truncate text-lg leading-none font-bold">{account.name}</p>
            <p class="text-sm">{truncateAddress(account.id.toChecksum())}</p>
          </div>
        </div>
        <div class="flex w-full flex-col gap-4">
          <p class="text-center text-base">
            {#if asksSetup}
              Almost there! {request.appName} needs the following to work with your Swarm ID.
            {:else}
              Your Swarm ID is now connected to {request.appName}!
            {/if}
          </p>
          {#if holdsDrives && requested !== undefined}
            <p class="text-muted-foreground text-sm">
              {request.appName} keeps the drives it has. To take one away, open it under Apps.
            </p>
          {/if}
          {#if requested === 'all'}
            <label class="flex w-full items-start gap-2 text-sm">
              <input
                type="checkbox"
                bind:checked={grantAll}
                disabled={holdsAll}
                class="mt-0.5 size-4 shrink-0"
              />
              <span class="flex flex-col gap-1">
                <span class="font-medium">Grant this app full drive access</span>
                <span class="text-muted-foreground">
                  This app is requesting access to all drives in your account, including any drives
                  you add in the future. Only grant this if you trust the app developer.
                </span>
              </span>
            </label>
          {:else if Array.isArray(requested)}
            {#each rows as row, index (index)}
              {@const storageRow = offersStorage && row.kind === 'regular'}
              {#if storageRow && index === 0}
                <div class="flex w-full flex-col gap-2 text-sm">
                  <div class="flex flex-col">
                    {#if regularRows.length === 1}
                      <p>Drive</p>
                      <p class="text-muted-foreground">{row.description}</p>
                    {:else}
                      <p>Drives</p>
                    {/if}
                  </div>
                  <label class="flex items-start gap-2">
                    <Switch
                      checked={useAppStorage}
                      aria-label="Use storage provided by this app"
                      onclick={() => (useAppStorage = !useAppStorage)}
                    />
                    <span class="flex flex-col gap-0.5">
                      <span>Use storage provided by this app</span>
                      <span class="text-muted-foreground">
                        This app offers storage on Swarm. Switch on to use it instead of your own
                        drive. The app controls your data once it’s stored there.
                      </span>
                    </span>
                  </label>
                  {#if !useAppStorage}
                    <p>or</p>
                  {/if}
                </div>
              {/if}
              {#if !(storageRow && useAppStorage)}
                <div class="flex w-full flex-col gap-2">
                  <div class="flex flex-col text-sm">
                    <!-- Several regular rows each keep their own description. -->
                    {#if storageRow && regularRows.length === 1}
                      <p>Use your own drive</p>
                    {:else}
                      <p>{row.kind === 'scratch' ? 'Scratch drive' : 'Drive'}</p>
                      <p class="text-muted-foreground">{row.description}</p>
                    {/if}
                  </div>
                  {#if rowChoices(rows, index, drives).length > 0}
                    {#key selectEpoch}
                      <Select
                        options={optionsFor(index)}
                        value={row.chosen}
                        onchange={(value) => choose(index, value)}
                      />
                    {/key}
                  {:else}
                    <Button variant="outline" class="w-full" onclick={() => openAddDialog(index)}>
                      Set up a drive
                    </Button>
                  {/if}
                </div>
              {/if}
            {/each}
          {/if}
          {#if switches.length > 0}
            <CrossAppDataHeading />
          {/if}
          {#each switches as name (name)}
            <div class="flex w-full items-start gap-3">
              <Switch
                checked={sharing[name]}
                disabled={name === 'writeAccess' && !sharing.dataSharing}
                aria-label={switchAriaLabel(name)}
                onclick={() => flip(name)}
              />
              <div class="flex flex-col gap-1 text-sm">
                <span class="font-medium">{SWITCH_COPY[name].label}</span>
                <span class="text-muted-foreground"
                  >{switchDescription(request.permissions, name)}</span
                >
              </div>
            </div>
          {/each}
          <Button class="w-full" onclick={goToApp}>
            Go to app
            <ArrowRight />
          </Button>
        </div>
        {#if offersStorage && useAppStorage && regularDrives.length === 0}
          <div class="bg-muted flex w-full flex-col gap-2 rounded-xl p-2 text-center text-sm">
            <div class="flex flex-col">
              <p class="font-bold">{request.appName} pays for your storage.</p>
              <p>
                Your data’s availability depends on the app, not you. Prefer to stay in control?
              </p>
            </div>
            <Button variant="outline" class="w-full" onclick={() => openAddDialog(0)}>
              Set up a drive
            </Button>
          </div>
        {/if}
      </div>
    </main>

    {#if addingFor !== undefined}
      <DriveAddDialog
        {account}
        kind={rows[addingFor].kind}
        onClose={closeAddDialog}
        onAdded={onDriveAdded}
      />
    {/if}
  </div>
{/if}
