<!--
  Copyright 2026 The Swarm Authors. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->

<script lang="ts">
  import { onDestroy, untrack } from 'svelte'

  import ArrowLeft from '@lucide/svelte/icons/arrow-left'
  import ArrowRight from '@lucide/svelte/icons/arrow-right'
  import LoaderCircle from '@lucide/svelte/icons/loader-circle'
  import type { SwapInput } from '@swarm-id/multichain'

  import { createAttemptTracker } from '$lib/attempt'
  import { Button } from '$lib/components/ui/button'
  import { Dialog } from '$lib/components/ui/dialog'
  import { Select } from '$lib/components/ui/select'
  import { prefix0x } from '$lib/crypto/hex'
  import { postageChain } from '$lib/payment/chain'
  import { devSourceChain } from '$lib/payment/dev-funding'
  import type { OperationNeed } from '$lib/payment/drive-operation'
  import { quoteFunding } from '$lib/payment/funding-quote'
  import type { CancelOptions } from '$lib/payment/funding-request.svelte'
  import {
    BUILT_IN_LABEL,
    CARD_CONTINUE_LABEL,
    CARD_LABEL,
    CARD_TOP_UP_EXPLAINER,
    type FundingMethod,
    type PaymentMethod,
    WIDGET_CONTINUE_LABEL,
    WIDGET_EXPLAINER,
    WIDGET_LABEL,
  } from '$lib/payment/payment-method'
  import { relayQuoteUrl } from '$lib/payment/relay-quote-url'
  import { networkSettingsStore } from '$lib/stores/network-settings.svelte'
  import type { PayRequest } from '$lib/wallet-app/protocol'
  import { type WalletPayment, payInWalletApp } from '$lib/wallet-app/wallet-task'

  /**
   * Choose how to pay, and hand the payment over.
   *
   * The built-in method's screens — wallet, chain, token, cost, signature — run
   * in the wallet app (`wallet/`), which draws them over this page and reports
   * how the payment ended. What it reports is only a reason to look: the caller
   * settles from the owner address's own balances.
   *
   * The popup methods settle the whole operation themselves, so choosing one
   * hands control back to the caller.
   */
  interface Props {
    need: OperationNeed
    /** The payment is reported as arrived, made in `paidWith`. */
    onPaid: (paidWith: SwapInput) => void
    onCancel: (options?: CancelOptions) => void
    /**
     * Hand the payment to the widget instead. Passed only by
     * callers that widget can serve: its PostageStamp ABI carries `createBatch`
     * alone, so it can buy a drive and can neither extend nor resize one.
     * Absent, the built-in engine is the only method listed.
     */
    onUseWidget?: () => void
    /**
     * Hand the payment to the card shop instead, which extends the drive from
     * its own treasury. Passed only by the extend dialog, and only while the
     * card route is switched on; buying chooses the card before it gets here.
     */
    onUseCard?: () => void
    /**
     * Which method the chooser opens on. Passed by a caller that has already
     * asked — buying a drive chooses before it touches the chain, and finding
     * the choice flipped back here would read as the answer not having landed.
     * Defaults to the widget wherever it is on offer. The card shop is not a
     * method this screen can run — it is a popup of its own, chosen before the
     * funding seam is reached — so it is excluded by type.
     */
    initialMethod?: FundingMethod
  }

  let { need, onPaid, onCancel, onUseWidget, onUseCard, initialMethod }: Props = $props()

  /** `opening`: the wallet app has drawn nothing yet. `wallet`: its screens are up. */
  type Screen = 'method' | 'opening' | 'wallet'

  let screen = $state<Screen>('method')
  let errorMessage = $state('')
  /** Which method the chooser is on. Which methods exist is fixed for the life
   * of one payment — the dialog is created fresh per pending request — so this
   * is read ONCE, as the user's starting selection, not tracked. */
  let method = $state<PaymentMethod>(
    untrack(() => initialMethod ?? (onUseWidget ? 'widget' : onUseCard ? 'card' : 'built-in')),
  )
  /** A popup method is on offer, so a built-in method that cannot price has a fallback. */
  const hasPopupMethod = $derived(onUseWidget !== undefined || onUseCard !== undefined)
  /** True while `quoteFunding` is pricing the built-in method. */
  let pricing = $state(false)
  /** The built-in method could be priced, so it can be offered. */
  let priced = $state(false)
  /** Why the built-in method cannot be used, in the quoter's own words. */
  let builtInRefusal = $state('')
  let payment: WalletPayment | undefined
  let gone = false
  const attempts = createAttemptTracker()

  /**
   * The methods on offer, widget first. A built-in method that failed to price
   * is listed but unchoosable. Where it is the only method there is nothing to
   * fall back to, so it stays choosable and the screen offers a retry.
   */
  const methodOptions = $derived([
    ...(onUseWidget ? [{ value: 'widget', label: WIDGET_LABEL }] : []),
    ...(onUseCard ? [{ value: 'card', label: CARD_LABEL }] : []),
    {
      value: 'built-in',
      label: BUILT_IN_LABEL,
      disabled: hasPopupMethod && builtInRefusal !== '',
    },
  ])

  /**
   * See whether the built-in method can be priced, when it is chosen (or, where
   * it is the only one, when the dialog opens). The wallet app prices again
   * before it asks for money.
   */
  async function priceBuiltIn() {
    const attempt = attempts.begin()
    builtInRefusal = ''
    errorMessage = ''
    pricing = true
    try {
      const quoted = await attempt.guard(
        postageChain().then((client) => quoteFunding(need, client)),
      )
      // Nothing left to collect: xDAI already at the owner address covers the
      // whole operation. Settle instead, and the swap spends what is there.
      if (quoted.xdaiWei === 0n) {
        onPaid('xdai')
        return
      }
      priced = true
    } catch (caught) {
      if (!attempt.current) {
        return
      }
      // Only this method is out. The popups (widget, card shop) price nothing
      // through us, so they are unaffected — fall back to one where it is
      // offered, rather than leaving the user on a method that cannot proceed.
      builtInRefusal = caught instanceof Error ? caught.message : 'Could not price this payment.'
      if (onUseWidget) {
        method = 'widget'
      } else if (onUseCard) {
        method = 'card'
      }
    } finally {
      if (attempt.current) {
        pricing = false
      }
    }
  }

  /** Price the built-in method the first time it is selected. */
  function chooseMethod() {
    if (method === 'built-in' && !priced && !pricing) {
      void priceBuiltIn()
    }
  }

  function payRequest(): PayRequest {
    const { destination, bzz, xdaiNeeded } = need
    const quoteUrl = relayQuoteUrl()
    return {
      type: 'pay',
      need: { destination: prefix0x(destination), bzz, xdaiNeeded },
      gnosisRpcUrl: networkSettingsStore.gnosisRpcUrl,
      theme: document.documentElement.classList.contains('dark') ? 'dark' : 'light',
      ...(quoteUrl ? { relayQuoteUrl: quoteUrl } : {}),
      ...(devSourceChain ? { devSourceRpcUrl: devSourceChain.rpcUrl() } : {}),
    }
  }

  /** Not async up to the open: a popup is blocked unless the click opens it. */
  function connect() {
    // Read now: the payment can outlive this dialog, and its props with it.
    const settled = onPaid
    const cancelled = onCancel
    let left = false
    errorMessage = ''
    try {
      payment = payInWalletApp(payRequest(), {
        onShown: () => (screen = 'wallet'),
        onLeft: () => {
          left = true
          cancelled({ reason: 'payment-in-flight' })
        },
      })
    } catch (caught) {
      errorMessage = caught instanceof Error ? caught.message : 'Could not open the wallet page.'
      return
    }
    screen = 'opening'
    // Outside any attempt guard, deliberately: once the wallet holds the payment
    // its outcome counts even when this dialog is gone.
    void payment.end.then((end) => {
      payment = undefined
      if (end.type === 'paid') {
        settled(end.input)
      } else if (end.type === 'unconfirmed') {
        cancelled({ reason: 'payment-unconfirmed', error: new Error(end.message) })
      } else if (left) {
        // Nobody is here to choose again, so anything but a payment ends it.
        cancelled({ reason: 'wallet-rejected' })
      } else if (gone) {
        return
      } else if (end.type === 'cancelled') {
        cancelled()
      } else {
        errorMessage = end.type === 'failed' ? end.message : ''
        screen = 'method'
      }
    })
  }

  function cancel() {
    attempts.supersede()
    if (payment) {
      payment.cancel()
    } else {
      onCancel()
    }
  }

  // The wallet app sits outside this component, so it has to be told.
  onDestroy(() => {
    gone = true
    attempts.supersede()
    payment?.cancel()
  })

  // Price whatever the dialog opens on. Read once, at setup: a later switch to
  // the built-in method prices through `chooseMethod`.
  if (untrack(() => method) === 'built-in') {
    void priceBuiltIn()
  }
</script>

{#if screen === 'wallet'}
  <!-- The wallet app's frame is above this and draws the dialog; a frame cannot
       blur the page under it, so the backdrop is drawn here. -->
  <div class="bg-background/60 fixed inset-0 z-50 backdrop-blur-sm"></div>
{:else if screen === 'opening'}
  <Dialog onclose={cancel} label="Payment" dismissable={false}>
    <div class="flex flex-col items-center gap-2 py-6 text-center">
      <LoaderCircle class="size-5 animate-spin" />
      <p class="text-base font-medium">Opening your wallet</p>
      <p class="text-muted-foreground text-sm">If a wallet window opened, continue there.</p>
    </div>
    <Button variant="outline" class="w-full" onclick={cancel}>Cancel</Button>
  </Dialog>
{:else}
  <Dialog onclose={cancel} title="Payment">
    {#snippet leading()}
      <Button
        variant="ghost"
        size="icon"
        class="-mt-1.5 -ml-1.5 size-6 rounded-md [&_svg]:size-3.5"
        aria-label="Back"
        onclick={cancel}
      >
        <ArrowLeft />
      </Button>
    {/snippet}

    <div class="flex w-full flex-col gap-2">
      <span class="text-sm font-medium">Method</span>
      <Select options={methodOptions} bind:value={method} onchange={chooseMethod} />
    </div>
    {#if method === 'widget'}
      <p class="bg-muted rounded-md px-3 py-2 text-sm">
        {builtInRefusal || WIDGET_EXPLAINER}
      </p>
      <Button class="w-full" onclick={() => onUseWidget?.()}>
        {WIDGET_CONTINUE_LABEL}
        <ArrowRight />
      </Button>
    {:else if method === 'card'}
      <p class="bg-muted rounded-md px-3 py-2 text-sm">
        {builtInRefusal || CARD_TOP_UP_EXPLAINER}
      </p>
      <Button class="w-full" onclick={() => onUseCard?.()}>
        {CARD_CONTINUE_LABEL}
        <ArrowRight />
      </Button>
    {:else if builtInRefusal}
      <!-- Reachable only where this is the sole method; with a popup beside
           it the chooser has already fallen back to that one. -->
      <p class="text-destructive w-full text-sm">{builtInRefusal}</p>
      <Button class="w-full" onclick={() => void priceBuiltIn()}>Try again</Button>
    {:else}
      <p class="bg-muted rounded-md px-3 py-2 text-sm">
        {errorMessage || (pricing ? 'Checking the price…' : 'Connect wallet to proceed')}
      </p>
      <Button class="w-full" disabled={pricing || !priced} onclick={connect}>
        Connect wallet
        <ArrowRight />
      </Button>
    {/if}
  </Dialog>
{/if}
