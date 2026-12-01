<!--
  Copyright 2026 The Swarm Authors. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->

<!-- A switch group's title with its tooltip: Cross-app data, Privacy. -->
<script lang="ts">
  import Info from '@lucide/svelte/icons/info'

  import type { SwitchGroup } from '$lib/permissions-request'
  import { cn } from '$lib/utils'

  let { group, class: className }: { group: SwitchGroup; class?: string } = $props()
</script>

<p class={cn('flex items-center gap-1 text-sm font-medium', className)}>
  {group.title}
  <span title={group.help} aria-label={group.help} role="img">
    <Info class="text-muted-foreground size-4" />
  </span>
</p>
