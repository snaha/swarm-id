<!--
  Copyright 2026 The Swarm Authors. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->

<script lang="ts">
  import ActUploadSection from '$lib/components/act-upload-section.svelte'
  import ActDownloadSection from '$lib/components/act-download-section.svelte'
  import ActGranteesSection from '$lib/components/act-grantees-section.svelte'

  let actEncryptedRef = $state('')
  let actHistoryRef = $state('')
  let actPublisherPubKey = $state('')
  let actTimestamp = $state('')
  let actAddHistoryRef = $state('')

  function handleActUploadResult(result: {
    encryptedReference: string
    historyReference: string
    publisherPubKey: string
    timestamp: number
  }) {
    actEncryptedRef = result.encryptedReference
    actHistoryRef = result.historyReference
    actPublisherPubKey = result.publisherPubKey
    actTimestamp = String(result.timestamp)
    actAddHistoryRef = result.historyReference
  }

  function handleActHistoryUpdate(newHistoryRef: string) {
    actHistoryRef = newHistoryRef
    // Adding grantees keeps the access key: the new ones read at the latest
    // version, not at the one the upload was sealed under
    actTimestamp = ''
    actAddHistoryRef = newHistoryRef
  }
</script>

<div class="space-y-6">
  <div class="text-foreground">
    <h1 class="text-2xl font-bold mb-1">Access Control</h1>
    <p class="text-muted-foreground text-sm">
      The Access Control Trie (ACT) wraps your content in an encryption layer with a grantee list.
      Only identities you authorize can decrypt. Upload encrypted content, then manage who has
      access.
    </p>
  </div>

  <ActUploadSection onUploadResult={handleActUploadResult} />
  <ActDownloadSection
    bind:encryptedRef={actEncryptedRef}
    bind:historyRef={actHistoryRef}
    bind:publisherPubKey={actPublisherPubKey}
    bind:timestamp={actTimestamp}
  />
  <ActGranteesSection bind:historyRef={actAddHistoryRef} onHistoryUpdate={handleActHistoryUpdate} />
</div>
