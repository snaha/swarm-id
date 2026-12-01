<!--
  Copyright 2026 The Swarm Authors. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->
<!--
  A drive's kind as an icon (SwarmID-MVP Frame 91): an archive box for a
  regular drive, a cycle for a scratch one. Hovering names the kind and says
  what it is for (#902).
-->
<script lang="ts" module>
  import Archive from '@lucide/svelte/icons/archive'
  import RefreshCw from '@lucide/svelte/icons/refresh-cw'

  import type { DriveKind } from '$lib/drive-request'

  /** The icon alone, for a select option (#902). */
  export const DRIVE_KIND_ICON = { regular: Archive, scratch: RefreshCw } as const
</script>

<script lang="ts">
  import { DRIVE_KIND_DESCRIPTION, DRIVE_KIND_LABEL } from '$lib/drive-request'

  let { kind }: { kind: DriveKind } = $props()

  const Icon = $derived(DRIVE_KIND_ICON[kind])
  const help = $derived(`${DRIVE_KIND_LABEL[kind]} drive: ${DRIVE_KIND_DESCRIPTION[kind]}`)
</script>

<span title={help} aria-label={help} role="img">
  <Icon class="size-4" />
</span>
