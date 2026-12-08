<!--
  Copyright 2026 The Swarm Authors. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->
<!--
  Every permissions flow in one place (#862, #885): what the next connect asks
  for, what the app holds now, and a request made while connected.
-->
<script lang="ts">
  import type { DriveKind, Permissions } from '@snaha/swarm-id'

  import AsyncButton from '$lib/components/async-button.svelte'
  import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
  } from '$lib/components/ui/card'
  import { Checkbox } from '$lib/components/ui/checkbox'
  import { Input } from '$lib/components/ui/input'
  import { Label } from '$lib/components/ui/label'
  import {
    DRIVE_REQUEST_PRESETS,
    type DriveRequestPreset,
    DEFAULT_SWITCH_DESCRIPTIONS,
    clientStore,
    switchRequest,
  } from '$lib/stores/client.svelte'

  /** What a later request asks for, ticked here. */
  let askDataSharing = $state(false)
  let askWriteAccess = $state(false)
  let askAll = $state(false)
  let askRegular = $state(false)
  let askScratch = $state(false)
  /** What "Ask now" says it does with each item; an empty one sends none. */
  let readDescription = $state(DEFAULT_SWITCH_DESCRIPTIONS.read)
  let writeDescription = $state(DEFAULT_SWITCH_DESCRIPTIONS.write)
  let regularDescription = $state('To save your notes.')
  let scratchDescription = $state('To stream live updates.')
  let lastResult = $state<string | undefined>(undefined)
  let noteResult = $state<string | undefined>(undefined)

  /** A drive row as asked for, with its description when one was typed. */
  function driveRow(kind: DriveKind, description: string) {
    const trimmed = description.trim()
    return trimmed ? { kind, description: trimmed } : { kind }
  }

  const request = $derived.by((): Permissions | undefined => {
    const drives = [
      ...(askRegular ? [driveRow('regular', regularDescription)] : []),
      ...(askScratch ? [driveRow('scratch', scratchDescription)] : []),
    ]
    const permissions: Permissions = {
      ...(askAll ? { drives: 'all' } : drives.length > 0 && { drives }),
      ...(askDataSharing && { dataSharing: switchRequest(readDescription) }),
      ...(askWriteAccess && { writeAccess: switchRequest(writeDescription) }),
    }
    return Object.keys(permissions).length > 0 ? permissions : undefined
  })

  function onOff(value: boolean | undefined): string {
    return value === undefined ? '—' : value ? 'on' : 'off'
  }

  async function requestNow() {
    if (!request) return
    const held = await clientStore.requestPermissions(request)
    lastResult = held
      ? `Cross-app data: read ${onOff(held.dataSharing)}, write ${onOff(held.writeAccess)}; drives: ${
          clientStore.drives
            .map((drive) => `${drive.kind} ${drive.batchID.slice(0, 8)}…`)
            .join(', ') || 'none'
        }`
      : 'The request failed — see the console'
  }

  /**
   * Asking only when needed (#1009): check what the app holds, ask for a
   * drive from the click that needs one, and cope with being refused. The
   * user may have left the drive out at connect, or taken it away since.
   */
  async function saveNote() {
    try {
      const client = clientStore.requireClient()
      let drive = (await client.drive.list()).find((held) => held.kind === 'regular')
      if (!drive) {
        const granted = await client.requestDrives([
          { kind: 'regular', description: 'To save your notes.' },
        ])
        drive = granted.find((held) => held.kind === 'regular')
      }
      if (!drive) {
        noteResult = 'No drive granted, so the note was not saved.'
        return
      }
      const note = new TextEncoder().encode(`A note saved at ${new Date().toISOString()}`)
      const { reference } = await client.data.upload(note, { batchID: drive.batchID })
      noteResult = `Saved to drive ${drive.batchID.slice(0, 8)}…: ${reference}`
    } catch (error) {
      noteResult = `The note was not saved: ${error instanceof Error ? error.message : String(error)}`
    }
  }
</script>

<div class="space-y-6">
  <div>
    <h1 class="text-2xl font-bold text-foreground">Permissions</h1>
    <p class="text-sm text-muted-foreground">
      What the app asks for at connect, what it holds, and asking for more while connected.
    </p>
  </div>

  <Card>
    <CardHeader>
      <CardTitle>Ask at connect</CardTitle>
      <CardDescription>
        Applied on the next connect. Drives are asked as rows on the connect screen; a sharing
        switch is asked there only when it is not already on for this app.
      </CardDescription>
    </CardHeader>
    <CardContent class="space-y-4">
      <label class="block text-sm text-muted-foreground">
        Request drives
        <select
          class="mt-1 w-full rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground"
          value={clientStore.driveRequestPreset}
          onchange={(event) =>
            (clientStore.driveRequestPreset = event.currentTarget.value as DriveRequestPreset)}
        >
          {#each Object.entries(DRIVE_REQUEST_PRESETS) as [key, preset] (key)}
            <option value={key}>{preset.label}</option>
          {/each}
        </select>
      </label>
      <div class="flex items-center gap-2">
        <Checkbox
          id="connect-data-sharing"
          checked={clientStore.sharingRequest.dataSharing}
          onchange={(checked) =>
            (clientStore.sharingRequest = { ...clientStore.sharingRequest, dataSharing: checked })}
        />
        <Label for="connect-data-sharing" class="cursor-pointer text-sm">Cross-app data: Read</Label
        >
      </div>
      <Input
        aria-label="At connect, the description under Cross-app data: Read"
        placeholder="No description: Swarm ID shows its own"
        value={clientStore.sharingRequest.readDescription}
        oninput={(event) =>
          (clientStore.sharingRequest = {
            ...clientStore.sharingRequest,
            readDescription: event.currentTarget.value,
          })}
      />
      <div class="flex items-center gap-2">
        <Checkbox
          id="connect-write-access"
          checked={clientStore.sharingRequest.writeAccess}
          onchange={(checked) =>
            (clientStore.sharingRequest = { ...clientStore.sharingRequest, writeAccess: checked })}
        />
        <Label for="connect-write-access" class="cursor-pointer text-sm"
          >Cross-app data: Write</Label
        >
      </div>
      <Input
        aria-label="At connect, the description under Cross-app data: Write"
        placeholder="No description: Swarm ID shows its own"
        value={clientStore.sharingRequest.writeDescription}
        oninput={(event) =>
          (clientStore.sharingRequest = {
            ...clientStore.sharingRequest,
            writeDescription: event.currentTarget.value,
          })}
      />
    </CardContent>
  </Card>

  <Card>
    <CardHeader>
      <CardTitle>What the app holds</CardTitle>
      <CardDescription>
        From <code class="bg-muted px-1 rounded">connectionInfo.permissions</code> and
        <code class="bg-muted px-1 rounded">drive.list()</code>; changes the user makes in Swarm ID
        arrive live.
      </CardDescription>
    </CardHeader>
    <CardContent class="space-y-2 text-sm">
      {#if clientStore.authenticated}
        <p class="font-medium">Cross-app data</p>
        <p>Read: {onOff(clientStore.permissions?.dataSharing)}</p>
        <p>Write: {onOff(clientStore.permissions?.writeAccess)}</p>
        <p>
          Sharing key: {clientStore.identity?.sharingPublicKey
            ? 'available'
            : 'withheld (cross-app Read is off)'}
        </p>
        <p>
          Drives: {clientStore.drives
            .map(
              (drive) =>
                `${drive.kind} ${drive.batchID.slice(0, 8)}…${drive.primary ? ' (primary)' : ''}`,
            )
            .join(', ') || 'none'}
        </p>
      {:else}
        <p class="text-muted-foreground">Not connected.</p>
      {/if}
    </CardContent>
  </Card>

  <Card>
    <CardHeader>
      <CardTitle>Ask now</CardTitle>
      <CardDescription>
        <code class="bg-muted px-1 rounded">requestPermissions()</code> opens the Permissions popup with
        what is ticked. Nothing opens when every switch asked for is already on and no drive was asked.
      </CardDescription>
    </CardHeader>
    <CardContent class="space-y-4">
      <div class="flex items-center gap-2">
        <Checkbox id="ask-data-sharing" bind:checked={askDataSharing} />
        <Label for="ask-data-sharing" class="cursor-pointer text-sm">Cross-app data: Read</Label>
      </div>
      <Input
        aria-label="Now, the description under Cross-app data: Read"
        placeholder="No description: Swarm ID shows its own"
        bind:value={readDescription}
      />
      <div class="flex items-center gap-2">
        <Checkbox id="ask-write-access" bind:checked={askWriteAccess} />
        <Label for="ask-write-access" class="cursor-pointer text-sm">Cross-app data: Write</Label>
      </div>
      <Input
        aria-label="Now, the description under Cross-app data: Write"
        placeholder="No description: Swarm ID shows its own"
        bind:value={writeDescription}
      />
      <div class="flex items-center gap-2">
        <Checkbox id="ask-all" bind:checked={askAll} />
        <Label for="ask-all" class="cursor-pointer text-sm">All drives</Label>
      </div>
      <div class="flex items-center gap-2">
        <Checkbox id="ask-regular" bind:checked={askRegular} disabled={askAll} />
        <Label for="ask-regular" class="cursor-pointer text-sm">A regular drive</Label>
      </div>
      <Input
        aria-label="Now, the description under the regular drive"
        placeholder="No description: Swarm ID shows its own"
        bind:value={regularDescription}
        disabled={askAll}
      />
      <div class="flex items-center gap-2">
        <Checkbox id="ask-scratch" bind:checked={askScratch} disabled={askAll} />
        <Label for="ask-scratch" class="cursor-pointer text-sm">A scratch drive</Label>
      </div>
      <Input
        aria-label="Now, the description under the scratch drive"
        placeholder="No description: Swarm ID shows its own"
        bind:value={scratchDescription}
        disabled={askAll}
      />
      <AsyncButton
        onclick={requestNow}
        disabled={!clientStore.authenticated || request === undefined}
        loadingText="Waiting for the popup…"
      >
        Request permissions
      </AsyncButton>
      {#if lastResult}
        <p class="text-sm text-muted-foreground">{lastResult}</p>
      {/if}
    </CardContent>
  </Card>

  <Card>
    <CardHeader>
      <CardTitle>Ask when you need it</CardTitle>
      <CardDescription>
        What the docs recommend: connect asking for nothing, and ask for a drive from the click that
        needs one. "Save a note" checks <code class="bg-muted px-1 rounded">drive.list()</code>,
        asks with <code class="bg-muted px-1 rounded">requestDrives()</code> only when there is no regular
        drive, and saves nothing when the user declines.
      </CardDescription>
    </CardHeader>
    <CardContent class="space-y-4">
      <AsyncButton onclick={saveNote} disabled={!clientStore.authenticated} loadingText="Saving…">
        Save a note
      </AsyncButton>
      {#if noteResult}
        <p class="text-sm text-muted-foreground break-all">{noteResult}</p>
      {/if}
    </CardContent>
  </Card>
</div>
