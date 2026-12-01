<!--
  Copyright 2026 The Swarm Authors. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->
<script lang="ts">
  import { Select as SelectPrimitive } from 'bits-ui'

  let { ...restProps }: SelectPrimitive.PortalProps = $props()
</script>

<SelectPrimitive.Portal {...restProps} />
