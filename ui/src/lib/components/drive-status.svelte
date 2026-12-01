<!--
  Copyright 2026 The Swarm Authors. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->

<!--
  A drive's state at a glance, as its row on the Storage tab and on an app's
  page show it: expired or expiring, else the time left; then full, else its
  size and, for a regular drive, how much of it is used.
-->
<script lang="ts">
  import type { PostageStamp } from '@snaha/swarm-id/internal'

  import { Badge } from '$lib/components/ui/badge'
  import UtilizationBar from '$lib/components/utilization-bar.svelte'
  import { describeDrive } from '$lib/drives'

  interface Props {
    drive: PostageStamp
  }

  let { drive }: Props = $props()

  const d = $derived(describeDrive(drive))
</script>

{#if d.status === 'expired'}
  <Badge>Drive expired</Badge>
{:else if d.status === 'expires-soon'}
  <Badge variant="destructive">Expires soon</Badge>
{:else if d.timeLeftLabel}
  <span class="text-muted-foreground text-sm whitespace-nowrap">
    {d.timeLeftLabel}
  </span>
{/if}

{#if d.status !== 'expired'}
  {#if d.storageFull}
    <Badge variant="destructive">Storage full</Badge>
  {:else}
    <span class="text-sm whitespace-nowrap">{d.sizeLabel}</span>
    {#if !d.scratch}
      <UtilizationBar percent={d.usedPercent} />
    {/if}
  {/if}
{/if}
