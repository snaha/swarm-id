<!--
  Copyright 2026 The Swarm Authors. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->
<!--
  The shadcn Select (select.svelte and its parts), driven by a list of
  options: what every select in the identity UI needs. An option's icon is
  drawn on its item and, while it is selected, in the trigger (#902).
-->
<script lang="ts" module>
  export interface SelectOption {
    value: string
    label: string
    /** Listed but unchoosable — an option whose own precondition failed, kept
     * visible so the list does not silently lose an entry the user saw. */
    disabled?: boolean
    icon?: Component
  }
</script>

<script lang="ts">
  import type { Component } from 'svelte'

  import { cn } from '$lib/utils'

  import SelectContent from './select-content.svelte'
  import SelectItem from './select-item.svelte'
  import SelectTrigger from './select-trigger.svelte'
  import SelectRoot from './select.svelte'

  interface Props {
    options: SelectOption[]
    value: string
    class?: string
    disabled?: boolean
    'aria-label'?: string
    onchange?: (value: string) => void
  }

  let {
    options,
    value = $bindable(),
    class: className,
    disabled = false,
    'aria-label': ariaLabel,
    onchange,
  }: Props = $props()

  const selected = $derived(options.find((option) => option.value === value))
  // When some options have an icon, the ones without keep its space, so the
  // text does not jump sideways as the selection changes.
  const iconColumn = $derived(options.some((option) => option.icon !== undefined))
</script>

<SelectRoot type="single" bind:value {disabled} onValueChange={(next) => onchange?.(next)}>
  <!-- `data-value` is the selected option's value, which a native select
       exposed as `.value` and the trigger, a button, does not. -->
  <SelectTrigger class={cn('w-full', className)} aria-label={ariaLabel} data-value={value}>
    <!-- An empty value is the placeholder ("Please select", "None"), muted as in Figma. -->
    <span
      data-slot="select-value"
      class={cn('min-w-0 flex-1 truncate text-left', value === '' && 'text-muted-foreground')}
    >
      {#if selected?.icon}
        <selected.icon />
      {:else if iconColumn}
        <span class="size-4 shrink-0" aria-hidden="true"></span>
      {/if}
      {selected?.label ?? ''}
    </span>
  </SelectTrigger>
  <SelectContent>
    {#each options as option (option.value)}
      <SelectItem value={option.value} label={option.label} disabled={option.disabled}>
        {#if option.icon}
          <option.icon />
        {:else if iconColumn}
          <span class="size-4 shrink-0" aria-hidden="true"></span>
        {/if}
        {option.label}
      </SelectItem>
    {/each}
  </SelectContent>
</SelectRoot>
