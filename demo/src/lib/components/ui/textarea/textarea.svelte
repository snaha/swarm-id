<!--
  Copyright 2026 The Swarm Authors. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->

<script lang="ts">
  import type { HTMLTextareaAttributes } from 'svelte/elements'

  import { cn } from '$lib/utils'

  interface Props extends HTMLTextareaAttributes {
    class?: string
    value?: string
  }

  let { class: className, value = $bindable(''), ...restProps }: Props = $props()
</script>

<textarea
  class={cn(
    'flex min-h-[60px] w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50',
    className,
  )}
  bind:value
  {...restProps}
></textarea>
