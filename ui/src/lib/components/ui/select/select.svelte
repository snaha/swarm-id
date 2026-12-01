<!--
  Copyright 2026 The Swarm Authors. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->
<!-- shadcn-svelte Select (bits-ui), the component the SwarmID-MVP Figma's Select is. -->
<script lang="ts">
  import { Select as SelectPrimitive } from 'bits-ui'

  let {
    open = $bindable(false),
    value = $bindable(),
    ...restProps
  }: SelectPrimitive.RootProps = $props()
</script>

<SelectPrimitive.Root bind:open bind:value={value as never} {...restProps} />
