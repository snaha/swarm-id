<!--
  Copyright 2026 The Swarm Authors. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->

<!--
  The switches a connect or a permissions request asks for (#885, #889), off
  for the user to turn on, under their group's heading: Cross-app data, then
  Privacy. Write sits disabled until Read is on; the privacy switches stand
  alone.
-->
<script lang="ts">
  import type { AppPermissions, PermissionName } from '@snaha/swarm-id/internal'

  import SwitchGroupHeading from '$lib/components/switch-group-heading.svelte'
  import { Switch } from '$lib/components/ui/switch'
  import { SWITCH_COPY, SWITCH_GROUPS, switchAriaLabel } from '$lib/permissions-request'

  interface Props {
    /** The switches asked for (`switchesToAsk`) */
    names: readonly PermissionName[]
    /** What they show */
    shown: AppPermissions
    onflip: (name: PermissionName) => void
  }

  let { names, shown, onflip }: Props = $props()

  const groups = $derived(
    SWITCH_GROUPS.map((group) => ({
      group,
      names: group.names.filter((name) => names.includes(name)),
    })).filter((entry) => entry.names.length > 0),
  )
</script>

{#each groups as { group, names: asked } (group.title)}
  <SwitchGroupHeading {group} />
  {#each asked as name (name)}
    <div class="flex w-full items-start gap-3">
      <Switch
        checked={shown[name]}
        disabled={name === 'writeAccess' && !shown.dataSharing}
        aria-label={switchAriaLabel(name)}
        onclick={() => onflip(name)}
      />
      <div class="flex flex-col gap-1 text-sm">
        <span class="font-medium">{SWITCH_COPY[name].label}</span>
        <span class="text-muted-foreground">{SWITCH_COPY[name].description}</span>
      </div>
    </div>
  {/each}
{/each}
