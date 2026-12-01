<!--
  Copyright 2026 The Swarm Authors. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->

<script lang="ts">
  import Info from '@lucide/svelte/icons/info'

  import { CROSS_APP_DATA } from '$lib/permissions-request'
  import { cn } from '$lib/utils'

  let { class: className }: { class?: string } = $props()
</script>

<p class={cn('flex items-center gap-1 text-sm font-medium', className)}>
  {CROSS_APP_DATA.title}
  <span title={CROSS_APP_DATA.help} aria-label={CROSS_APP_DATA.help} role="img">
    <Info class="text-muted-foreground size-4" />
  </span>
</p>
