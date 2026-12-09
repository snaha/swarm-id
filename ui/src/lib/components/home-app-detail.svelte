<!--
  Copyright 2026 The Swarm Authors. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->
<!--
  One app of the Apps tab (SwarmID-MVP, APPS → APP PAGE): App storage, App
  permissions, and the two ways out, Disconnect and Revoke access. Every
  control applies as it is changed; like every route but `/proxy`, it refuses
  to render framed (`routes/+layout.svelte`).

  App storage (#990, #999): the drives the app writes to, its primary first
  marked (where a write that names no drive goes, as the lib resolves it; the
  account default is the star), each with a menu to change it or, but for the
  primary, remove it.
  Either waits for a typed confirmation, since what the app saved stays
  behind (#925). An app that offered storage of its own at its last connect
  gets a switch for it on top, confirmed both ways. It shows where the app's
  writes go, by the proxy's rule: the user's choice, or with none made, on
  when the app has no drive to write to. While on, a write that names no drive
  goes to the app's storage, so no drive is primary; the drives stay listed,
  as a write that names one still lands there.

  App permissions (#998): the session length, applied at the app's next
  connect (a running session keeps its deadline), with the account default
  as its first option, and the cross-app data switches, off until turned on
  here or asked for by the app. "Reset permissions" puts them all back. Not here yet: Privacy, which waits on #922.
-->
<script lang="ts">
  import ArrowLeftRight from '@lucide/svelte/icons/arrow-left-right'
  import ChevronLeft from '@lucide/svelte/icons/chevron-left'
  import CircleAlert from '@lucide/svelte/icons/circle-alert'
  import EllipsisVertical from '@lucide/svelte/icons/ellipsis-vertical'
  import LogOut from '@lucide/svelte/icons/log-out'
  import Star from '@lucide/svelte/icons/star'
  import Trash2 from '@lucide/svelte/icons/trash-2'
  import X from '@lucide/svelte/icons/x'
  import {
    type ConnectedApp,
    type PermissionName,
    appSessionDuration,
    effectivePermissions,
    resolveStampForApp,
  } from '@snaha/swarm-id/internal'

  import { appStorageOffered } from '$lib/app-storage'
  import AppDrivesDialog from '$lib/components/app-drives-dialog.svelte'
  import AppStorageDialog from '$lib/components/app-storage-dialog.svelte'
  import CrossAppDataHeading from '$lib/components/cross-app-data-heading.svelte'
  import DriveKindIcon from '$lib/components/drive-kind-icon.svelte'
  import DriveStatus from '$lib/components/drive-status.svelte'
  import { Alert, AlertDescription, AlertTitle } from '$lib/components/ui/alert'
  import { Badge } from '$lib/components/ui/badge'
  import { Button } from '$lib/components/ui/button'
  import { DropdownMenu, DropdownMenuItem } from '$lib/components/ui/dropdown-menu'
  import { Select } from '$lib/components/ui/select'
  import { Switch } from '$lib/components/ui/switch'
  import { type PickerRow, kindOf, rowChoices } from '$lib/drive-request'
  import { driveDisplayName } from '$lib/drives'
  import { CONNECTION_DAYS_OPTIONS, daysToMs, msToDays } from '$lib/duration'
  import {
    CROSS_APP_DATA,
    type Grant,
    PERMISSION_NAMES,
    SWITCH_COPY,
    appStorageInUse,
    askedPatch,
    customised,
    drivesTakenAway,
    editRows,
    grantAfterRowEdit,
    grantToConfirm,
    rowsAfterChange,
    switchAriaLabel,
    unknownDriveLabel,
    writableBatches,
  } from '$lib/permissions-request'
  import { toastStore } from '$lib/stores/toast.svelte'
  import type { Account } from '$lib/types'

  /** The session-length option that follows the account default. */
  const ACCOUNT_DEFAULT = 'default'

  interface Props {
    account: Account
    app: ConnectedApp
    onback: () => void
  }

  let { account, app, onback }: Props = $props()

  const drives = $derived(account.stamps)
  const defaultBatchHex = $derived(
    account.defaultPostageStampBatchID?.toHex() ??
      drives.find((drive) => kindOf(drive) === 'regular')?.batchID.toHex(),
  )
  const connected = $derived(app.connectedUntil !== undefined && app.connectedUntil > Date.now())
  const sharing = $derived(effectivePermissions(app))
  const switches = $derived(
    PERMISSION_NAMES.filter((name) => name !== 'writeAccess' || sharing.dataSharing),
  )
  const defaultDays = $derived(msToDays(appSessionDuration(account.settings)))
  const durationOptions = $derived([
    { value: ACCOUNT_DEFAULT, label: `${defaultDays} days (default)` },
    ...CONNECTION_DAYS_OPTIONS,
  ])
  const durationValue = $derived(
    app.sessionDuration === undefined ? ACCOUNT_DEFAULT : String(msToDays(app.sessionDuration)),
  )

  // What a grant with no list resolves to in the lib: the explicit default
  // only, never the picker's first-regular-drive fallback.
  const explicitDefaultHex = $derived(account.defaultPostageStampBatchID?.toHex())

  // The app's storage: offered at its last connect, and only where the
  // proxy keeps the app's gateway (`appStorageOffered`).
  const offersStorage = $derived(appStorageOffered(app.offersStorage === true))
  /** Where a write that names no drive goes (#862); tombstones are skipped. */
  const primaryHex = $derived(
    resolveStampForApp(app, account, account.postageStamps)?.batchID.toHex(),
  )
  const usesAppStorage = $derived(
    appStorageInUse(
      offersStorage,
      app.appStorage,
      drives.find((drive) => drive.batchID.toHex() === primaryHex),
    ),
  )
  let storageSwitchTo = $state<boolean | undefined>(undefined)
  /** The drive badged primary: none while the app's storage takes those writes. */
  const shownPrimaryHex = $derived(usesAppStorage ? undefined : primaryHex)

  // An edit that takes drives away waits for the user to confirm it (#925).
  // `before` is the grant it was proposed against, so a change that lands
  // meanwhile (another device, the permissions popup) is not overwritten.
  let pending = $state<
    | {
        before: Grant
        grant: Grant
        takenAway: string[]
        keepsAny: boolean
        shrinks: boolean
      }
    | undefined
  >(undefined)

  /** "Change drive": the drive being replaced and the one picked for it. */
  let changing = $state<{ from: string; chosen: string } | undefined>(undefined)

  const rows: PickerRow[] = $derived(editRows(app.drives, drives, defaultBatchHex))
  /** The rows holding a drive, with their place in `rows`. */
  const listed = $derived(
    rows.map((row, index) => ({ row, index })).filter(({ row }) => row.chosen !== ''),
  )
  /** The row "Change drive" is open for; -1 once the grant no longer holds it. */
  const changingIndex = $derived(rows.findIndex((row) => row.chosen === changing?.from))
  // A drive that leaves the grant closes its dialog for good, so it does not
  // reopen if another device gives the drive back.
  $effect(() => {
    if (changing && changingIndex === -1) changing = undefined
  })

  function nameOf(hex: string): string {
    const drive = drives.find((candidate) => candidate.batchID.toHex() === hex)
    return drive ? driveDisplayName(drive) : unknownDriveLabel(hex)
  }

  function choicesFor(index: number) {
    return rowChoices(rows, index, drives).filter(
      (drive) => drive.batchID.toHex() !== rows[index].chosen,
    )
  }

  function applyDrives(grant: Grant) {
    account.setAppPermissions(app.appUrl, { drives: grant })
    toastStore.show('Permissions saved')
  }

  function grantFor(edited: PickerRow[]): Grant {
    return grantAfterRowEdit(app.drives, edited, defaultBatchHex, explicitDefaultHex)
  }

  /** What confirming `grant` would take away, for the dialog. */
  function proposal(grant: Grant) {
    // Tombstones included, so dropping a deleted drive is not asked about.
    const stamps = account.postageStamps
    const left = writableBatches(grant, stamps, explicitDefaultHex).length
    return {
      before: app.drives,
      grant,
      takenAway: drivesTakenAway(app.drives, grant, stamps, explicitDefaultHex).map(nameOf),
      keepsAny: left > 0,
      shrinks: left < writableBatches(app.drives, stamps, explicitDefaultHex).length,
    }
  }

  /** Apply `grant` at once, or ask first when it takes drives away */
  function propose(grant: Grant) {
    const next = proposal(grant)
    if (next.takenAway.length === 0) {
      applyDrives(grant)
    } else {
      pending = next
    }
  }

  function removeRow(index: number) {
    propose(grantFor(rows.filter((_, i) => i !== index)))
  }

  function startChange(index: number) {
    const first = choicesFor(index)[0]
    if (first) changing = { from: rows[index].chosen, chosen: first.batchID.toHex() }
  }

  const changedRows = $derived(changing && rowsAfterChange(rows, changing.from, changing.chosen))
  const changeProposal = $derived(changedRows && proposal(grantFor(changedRows)))

  function confirm(next: { before: Grant; grant: Grant } | undefined) {
    if (!next) return
    const grant = grantToConfirm(next.before, app.drives, next.grant)
    if (grant === 'stale') {
      toastStore.show("This app's drives changed meanwhile; nothing was saved")
    } else {
      applyDrives(grant)
    }
    pending = undefined
    changing = undefined
  }

  function setAppStorage(on: boolean) {
    account.setAppPermissions(app.appUrl, { appStorage: on })
    storageSwitchTo = undefined
    toastStore.show('Permissions saved')
  }

  // The popup's rule: write access is hidden while data sharing is off, so
  // turning data sharing on pins it off rather than granting it unseen.
  function flip(name: PermissionName) {
    const shown = { ...sharing, [name]: !sharing[name] }
    account.setAppPermissions(app.appUrl, askedPatch(sharing, shown, [name]))
  }

  function setDuration(value: string) {
    account.setAppPermissions(app.appUrl, {
      sessionDuration: value === ACCOUNT_DEFAULT ? undefined : daysToMs(Number(value)),
    })
  }

  function resetPermissions() {
    account.setAppPermissions(app.appUrl, {
      dataSharing: undefined,
      writeAccess: undefined,
      sessionDuration: undefined,
    })
    toastStore.show('Permissions reset')
  }

  function revoke() {
    account.removeApp(app.appUrl)
    onback()
  }
</script>

<div class="flex w-full flex-col gap-8">
  <div class="flex w-full items-center gap-2">
    <Button
      variant="ghost"
      size="icon"
      aria-label="Back to apps"
      class="size-8 shrink-0 [&_svg]:size-4"
      onclick={onback}
    >
      <ChevronLeft />
    </Button>
    <p class="min-w-0 flex-1 truncate text-base font-bold">{app.appName}</p>
    <p class="text-muted-foreground min-w-0 flex-1 truncate text-right text-sm">{app.appUrl}</p>
  </div>

  <div class="bg-border h-px w-full"></div>

  <section class="flex w-full flex-col gap-4" aria-labelledby="app-storage">
    <h2 id="app-storage" class="text-sm font-bold">App storage</h2>

    {#if offersStorage}
      <label class="flex w-full cursor-pointer items-start gap-2 text-sm">
        <Switch
          checked={usesAppStorage}
          aria-label="Use storage provided by this app"
          onclick={() => (storageSwitchTo = !usesAppStorage)}
        />
        <span class="flex flex-col gap-0.5">
          <span>Use storage provided by this app</span>
          <span class="text-muted-foreground">
            This app offers storage on Swarm. Switch on to use it instead of your own drives. Your
            data’s availability depends on the app.
          </span>
        </span>
      </label>
    {/if}

    {#if app.drives === 'all'}
      <label class="flex w-full items-start gap-2 text-sm">
        <input
          type="checkbox"
          checked={pending === undefined}
          class="mt-0.5 size-4 shrink-0"
          onchange={(event) => {
            if (!event.currentTarget.checked) propose(undefined)
          }}
        />
        <span class="flex flex-col gap-1">
          <span class="font-medium">Grant this app full drive access</span>
          <span class="text-muted-foreground">
            Access to all drives in your account, including any drives you add in the future. Only
            grant this if you trust the app developer.
          </span>
        </span>
      </label>
    {:else if listed.length === 0}
      {#if !usesAppStorage}
        <Alert role="note">
          <CircleAlert class="text-muted-foreground" />
          <AlertTitle>No storage set up</AlertTitle>
          <AlertDescription>
            {#if offersStorage}
              You’re not using storage provided by this app, so it can’t store data. Switch it on
              above, or open the app to set up your own storage: it may ask you to choose drives.
            {:else}
              This app can’t store data yet. Open the app to set up storage: it may ask you to
              choose drives.
            {/if}
          </AlertDescription>
        </Alert>
      {/if}
    {:else}
      <ul class="flex w-full flex-col gap-2">
        {#each listed as { row, index } (row.chosen)}
          {@const drive = drives.find((candidate) => candidate.batchID.toHex() === row.chosen)}
          {@const primary = row.chosen === shownPrimaryHex}
          {@const canChange = choicesFor(index).length > 0}
          <li class="border-border flex w-full items-center gap-2 rounded-md border p-2 pl-4">
            <p class="truncate text-sm">{nameOf(row.chosen)}</p>
            <span class="flex shrink-0 items-center gap-1">
              <DriveKindIcon kind={row.kind} />
              {#if row.chosen === explicitDefaultHex}
                <Star class="size-4 fill-current" role="img" aria-label="Default drive" />
              {/if}
            </span>
            {#if primary}
              <Badge variant="outline">Primary</Badge>
            {/if}
            <div class="flex flex-1 items-center justify-end gap-3">
              {#if drive}
                <DriveStatus {drive} />
              {/if}
              {#if canChange || !primary}
                <DropdownMenu class="top-full right-0 mt-1 min-w-40 p-1">
                  {#snippet trigger(props)}
                    <Button
                      variant="ghost"
                      size="icon"
                      class="size-8"
                      aria-label="Drive actions"
                      {...props}
                    >
                      <EllipsisVertical />
                    </Button>
                  {/snippet}
                  {#if canChange}
                    <DropdownMenuItem onclick={() => startChange(index)}>
                      <ArrowLeftRight class="size-4 shrink-0" />
                      <span class="flex-1 whitespace-nowrap">Change drive</span>
                    </DropdownMenuItem>
                  {/if}
                  <!-- The primary takes the writes that name no drive. -->
                  {#if !primary}
                    <DropdownMenuItem onclick={() => removeRow(index)}>
                      <Trash2 class="size-4 shrink-0" />
                      <span class="flex-1 whitespace-nowrap">Remove drive</span>
                    </DropdownMenuItem>
                  {/if}
                </DropdownMenu>
              {:else}
                <span class="size-8 shrink-0"></span>
              {/if}
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  </section>

  <div class="bg-border h-px w-full"></div>

  <section class="flex w-full flex-col gap-4" aria-labelledby="app-permissions">
    <div class="flex w-full items-center gap-2">
      <h2 id="app-permissions" class="flex-1 text-sm font-bold">App permissions</h2>
      <Button variant="outline" size="xs" disabled={!customised(app)} onclick={resetPermissions}>
        Reset permissions
      </Button>
    </div>

    <div class="flex w-full items-center gap-2">
      <p class="flex-1 text-sm">Keep app connected for</p>
      <Select
        options={durationOptions}
        value={durationValue}
        class="flex-1"
        aria-label="Keep app connected for"
        onchange={setDuration}
      />
    </div>

    <div class="flex w-full items-start gap-2">
      <div class="flex-1">
        <CrossAppDataHeading class="font-normal" />
      </div>
      <div class="flex flex-1 flex-col gap-2">
        {#each switches as name (name)}
          <label class="flex w-full cursor-pointer items-start gap-2 text-sm">
            <Switch
              checked={sharing[name]}
              aria-label={switchAriaLabel(name)}
              onclick={() => flip(name)}
            />
            <span>{SWITCH_COPY[name].label}</span>
          </label>
        {/each}
      </div>
    </div>

    <Alert role="note">
      <CircleAlert class="text-muted-foreground" />
      <AlertDescription>
        App may be able to recognise you and track your activity if you turn on
        {CROSS_APP_DATA.title} permissions.
      </AlertDescription>
    </Alert>
  </section>

  <div class="bg-border h-px w-full"></div>

  <div class="flex w-full items-center justify-between gap-4">
    {#if connected}
      <Button variant="outline" onclick={() => account.disconnectApp(app.appUrl)}>
        <LogOut />
        Disconnect
      </Button>
    {:else}
      <span></span>
    {/if}
    <Button variant="destructive" onclick={revoke}>
      <X />
      Revoke access
    </Button>
  </div>
</div>

{#if pending}
  <AppDrivesDialog
    appName={app.appName}
    takenAway={pending.takenAway}
    keepsAny={pending.keepsAny || usesAppStorage}
    shrinks={pending.shrinks}
    onConfirm={() => confirm(pending)}
    onCancel={() => (pending = undefined)}
  />
{/if}

{#if changing && changeProposal}
  <AppDrivesDialog
    appName={app.appName}
    title="Change drive"
    takenAway={changeProposal.takenAway}
    keepsAny={changeProposal.keepsAny || usesAppStorage}
    shrinks={changeProposal.shrinks}
    onConfirm={() => confirm(changeProposal)}
    onCancel={() => (changing = undefined)}
  >
    <Select
      options={choicesFor(changingIndex).map((drive) => ({
        value: drive.batchID.toHex(),
        label: driveDisplayName(drive),
      }))}
      value={changing.chosen}
      aria-label="New drive"
      onchange={(value) => {
        if (changing) changing.chosen = value
      }}
    />
  </AppDrivesDialog>
{/if}

{#if storageSwitchTo !== undefined}
  {@const on = storageSwitchTo}
  <AppStorageDialog
    {on}
    hasDrives={listed.length > 0 || app.drives === 'all'}
    onConfirm={() => setAppStorage(on)}
    onCancel={() => (storageSwitchTo = undefined)}
  />
{/if}
