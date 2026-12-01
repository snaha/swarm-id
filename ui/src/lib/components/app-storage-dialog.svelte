<!--
  Copyright 2026 The Swarm Authors. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->

<!--
  Confirm turning the app's own storage on or off on its page (#999,
  SwarmID-MVP Frames 391 and 396). Nothing moves either way: what was saved
  stays where it went, for as long as whoever pays for it keeps paying.
-->
<script lang="ts">
  import CircleAlert from '@lucide/svelte/icons/circle-alert'
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert'

  import { Alert, AlertDescription } from '$lib/components/ui/alert'
  import { Button } from '$lib/components/ui/button'
  import { Dialog } from '$lib/components/ui/dialog'

  interface Props {
    /** The switch's new position */
    on: boolean
    /** Whether the app has drives of the user's to go back to */
    hasDrives: boolean
    onConfirm: () => void
    onCancel: () => void
  }

  let { on, hasDrives, onConfirm, onCancel }: Props = $props()
</script>

{#if on}
  <Dialog onclose={onCancel} title="Use storage provided by this app?">
    <div class="flex flex-col gap-1">
      <p>Data will be stored on Swarm and paid for by the app.</p>
      <p class="text-muted-foreground text-sm">
        Your existing data remains on Swarm and visible to the app until your drives expire.
      </p>
    </div>
    <Alert variant="destructive">
      <TriangleAlert />
      <AlertDescription>
        Availability of new data will depend on the app. You have no control over it. Only use app
        storage if you trust the app.
      </AlertDescription>
    </Alert>
    <div class="flex gap-2">
      <Button onclick={onConfirm}>Use app storage</Button>
      <Button variant="outline" onclick={onCancel}>Cancel</Button>
    </div>
  </Dialog>
{:else}
  <Dialog onclose={onCancel} title="Stop using storage provided by this app?">
    <div class="flex flex-col gap-1">
      <p>
        {hasDrives
          ? 'New data will be stored on your own drives again.'
          : 'New data can’t be stored until you set up your own storage.'}
      </p>
      <p class="text-muted-foreground text-sm">
        Data stored by the app remains available only as long as the app keeps paying for its
        storage.
      </p>
    </div>
    {#if !hasDrives}
      <Alert>
        <CircleAlert />
        <AlertDescription>
          The app may ask you to set up storage the next time you open it.
        </AlertDescription>
      </Alert>
    {/if}
    <div class="flex gap-2">
      <Button onclick={onConfirm}>Stop using app storage</Button>
      <Button variant="outline" onclick={onCancel}>Cancel</Button>
    </div>
  </Dialog>
{/if}
