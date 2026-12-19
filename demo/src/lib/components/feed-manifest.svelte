<!--
  Copyright 2026 The Swarm Authors. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->

<script lang="ts">
  import { Button } from '$lib/components/ui/button'
  import { Checkbox } from '$lib/components/ui/checkbox'
  import { Label } from '$lib/components/ui/label'
  import { Separator } from '$lib/components/ui/separator'
  import ResultDisplay from './result-display.svelte'
  import { clientStore } from '$lib/stores/client.svelte'
  import { logStore } from '$lib/stores/log.svelte'
  import type { ResultData } from './result-types'
  import { validateHex } from '$lib/utils/validation'

  interface Props {
    topic: string
    isEpoch: boolean
    feedOwner: string
  }

  let { topic, isEpoch, feedOwner }: Props = $props()

  let encryptManifest = $state(false)
  let result = $state<ResultData | undefined>(undefined)
  let error = $state<string | undefined>(undefined)

  let lastManifestReference: string | undefined
  let lastManifestTopic: string | undefined
  let lastManifestOwner: string | undefined
  let showTestButtons = $state(false)

  const DEFAULT_TIMEOUT = 30000
  const PRINTABLE_RATIO_THRESHOLD = 0.9
  const HEX_PREVIEW_BYTES = 32
  const TEXT_PREVIEW_MAX = 500

  async function handleCreateManifest() {
    result = undefined
    error = undefined

    const topicErr = validateHex(topic, 64, 'Topic')
    if (topicErr) {
      error = topicErr
      logStore.log(topicErr, 'error')
      return
    }

    const owner = feedOwner.trim() || undefined

    try {
      const client = clientStore.requireClient()
      logStore.log(`Creating feed manifest (encrypt: ${encryptManifest})...`)
      const reference = await client.feed.createManifest(topic, {
        owner,
        uploadOptions: {
          ...clientStore.uploadTarget,
          encrypt: encryptManifest,
          deferred: clientStore.deferred,
        },
      })

      logStore.log(`Feed manifest created: ${reference}`)
      lastManifestReference = reference
      lastManifestTopic = topic
      lastManifestOwner = owner
      showTestButtons = true

      result = {
        title: 'Feed Manifest Created:',
        entries: [
          { label: 'Reference', value: reference },
          {
            label: 'Length',
            value: `${reference.length} chars (${reference.length / 2} bytes)`,
          },
        ],
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      logStore.log(`Create feed manifest error: ${msg}`, 'error')
      error = msg
    }
  }

  async function handleTestManifest() {
    result = undefined
    error = undefined

    if (!lastManifestReference) {
      error = 'No feed manifest reference available'
      logStore.log('No feed manifest reference available', 'error')
      return
    }

    try {
      const bzzUrl = `http://localhost:1633/bzz/${lastManifestReference}/`
      logStore.log(`Testing feed manifest: GET ${bzzUrl}`)

      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT)

      const response = await fetch(bzzUrl, { signal: controller.signal }).finally(() =>
        clearTimeout(timeoutId),
      )

      logStore.log('Response headers:')
      response.headers.forEach((value, key) => {
        logStore.log(`  ${key}: ${value}`)
      })

      const status = response.status
      const statusText = response.statusText

      if (response.ok) {
        const contentType = response.headers.get('content-type') || ''
        let bodyPreview: string

        if (contentType.includes('application/json')) {
          const json = await response.json()
          bodyPreview = JSON.stringify(json, undefined, 2)
        } else if (contentType.includes('text/')) {
          bodyPreview = await response.text()
          if (bodyPreview.length > TEXT_PREVIEW_MAX) {
            bodyPreview = bodyPreview.substring(0, TEXT_PREVIEW_MAX) + '...'
          }
        } else {
          const blob = await response.blob()
          const arrayBuffer = await blob.arrayBuffer()
          const bytes = new Uint8Array(arrayBuffer)
          const decoder = new TextDecoder('utf-8', { fatal: false })
          const text = decoder.decode(bytes)
          const hasReplacementChar = text.includes('\uFFFD')
          const printableRatio =
            text
              .split('')
              .filter((c) => c.charCodeAt(0) >= 32 || c === '\n' || c === '\r' || c === '\t')
              .length / text.length

          if (
            !hasReplacementChar &&
            printableRatio > PRINTABLE_RATIO_THRESHOLD &&
            text.length > 0
          ) {
            bodyPreview =
              text.length > TEXT_PREVIEW_MAX ? text.substring(0, TEXT_PREVIEW_MAX) + '...' : text
          } else {
            const hexPreview = Array.from(bytes.slice(0, HEX_PREVIEW_BYTES))
              .map((b) => b.toString(16).padStart(2, '0'))
              .join(' ')
            bodyPreview = `[Binary data: ${blob.size} bytes]\nHex: ${hexPreview}${bytes.length > HEX_PREVIEW_BYTES ? '...' : ''}`
          }
        }

        logStore.log(`Response body: ${bodyPreview}`)
        result = {
          title: 'Test Successful:',
          entries: [
            { label: 'Status', value: `${status} ${statusText}` },
            { label: 'Content-Type', value: contentType },
            {
              label: 'Swarm-Feed-Index',
              value: response.headers.get('swarm-feed-index') || 'N/A',
            },
          ],
          code: bodyPreview,
        }
      } else {
        const errorBody = await response.text()
        logStore.log(`Test failed: ${status} ${statusText} - ${errorBody}`, 'error')
        error = `Test Failed: ${status} ${statusText} - ${errorBody}`
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        logStore.log(`Test timed out after ${DEFAULT_TIMEOUT / 1000}s`, 'error')
        error = 'Request timed out'
      } else {
        const msg = err instanceof Error ? err.message : String(err)
        logStore.log(`Test feed manifest error: ${msg}`, 'error')
        error = msg
      }
    }
  }

  async function handleVerifyData() {
    result = undefined
    error = undefined

    try {
      const client = clientStore.requireClient()
      const currentTopic = lastManifestTopic || topic
      const owner = lastManifestOwner || feedOwner.trim()

      logStore.log('Verifying feed data directly...')

      const reader = client.feed.makeSequentialReader({
        topic: currentTopic,
        owner,
      })
      const feedResult = await reader.downloadRawPayload()

      if (feedResult?.payload) {
        const text = new TextDecoder().decode(feedResult.payload)
        logStore.log(`Sequence feed data verified! Index: ${feedResult.feedIndex}`)
        result = {
          title: 'Sequence Feed Data Verified!',
          titleVariant: 'success',
          entries: [
            { label: 'Feed Index', value: String(feedResult.feedIndex) },
            { label: 'Content length', value: `${feedResult.payload.length} bytes` },
          ],
          code: text,
        }
      } else {
        result = {
          title: 'No Feed Data Found',
          titleVariant: 'warning',
          entries: [
            {
              value: "No sequence feed updates found. Make sure you've uploaded feed data first.",
            },
          ],
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      logStore.log(`Verify feed data error: ${msg}`, 'error')
      error = msg
    }
  }
</script>

<Separator />

<div class="space-y-3">
  <div class="flex items-start gap-2">
    <Checkbox bind:checked={encryptManifest} id="encrypt-manifest" />
    <div>
      <Label for="encrypt-manifest" class="cursor-pointer">Encrypt manifest</Label>
      <p class="text-xs text-muted-foreground mt-1">
        When enabled, reference will be 128 chars (64 bytes = address + key).
      </p>
    </div>
  </div>

  <Button
    onclick={handleCreateManifest}
    disabled={!clientStore.canUpload || isEpoch}
    class="w-full"
  >
    Create Feed Manifest
  </Button>

  {#if isEpoch}
    <p class="text-xs text-muted-foreground">
      Feed manifests don't work with epoch feeds (/bzz endpoint doesn't support them)
    </p>
  {/if}

  {#if showTestButtons}
    <Button onclick={handleTestManifest} class="w-full" variant="outline">
      Test Feed Manifest (/bzz/)
    </Button>
    <Button onclick={handleVerifyData} class="w-full" variant="outline">
      Verify Feed Data (Direct SOC Check)
    </Button>
  {/if}

  <ResultDisplay {result} {error} />
</div>
