<!--
  Copyright 2026 The Swarm Authors. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->

<!--
  The payment screens: connect a wallet, pick a source chain and token, review
  the quoted cost and sign. The rail then delivers the money to the drive's
  batch-owner address on Gnosis, where the identity UI swaps and spends it.

  The connected wallet only ever signs on the source chain — it never sees the
  owner key. Which rail carries the money is `resolve-rail.ts`'s choice, and the
  screens are the same on all of them.
-->
<script lang="ts">
  import { onMount } from 'svelte'

  import ArrowLeft from '@lucide/svelte/icons/arrow-left'
  import LoaderCircle from '@lucide/svelte/icons/loader-circle'
  import Wallet from '@lucide/svelte/icons/wallet'
  import { TimeoutError, jsonRpcCall } from '@snaha/swarm-id'
  import { encodeFunctionData, erc20Abi, formatUnits } from 'viem'

  import { createAttemptTracker } from '$ui/attempt'
  import { Button } from '$ui/components/ui/button'
  import { Dialog } from '$ui/components/ui/dialog'
  import { Select } from '$ui/components/ui/select'
  import { postageChain } from '$ui/payment/chain-client'
  import { displayAmount, displayBalance } from '$ui/payment/display-amount'
  import { type FundingQuote, priceImpactRefusal, quoteFunding } from '$ui/payment/funding-quote'
  import type { PayRequest, WalletEvent } from '$ui/wallet-app/protocol'

  import type { Onboard } from '../onboard'
  import { disconnectWallet } from '../wallet-disconnect'
  import {
    type EthereumProvider,
    NATIVE_CURRENCY,
    type PaymentQuote,
    type PaymentRail,
  } from './payment-rail'
  import { subscribeProviderEvent } from './provider-events'
  import { resolvePaymentRail } from './resolve-rail'
  import { createWalletChainRecord } from './wallet-chain-record'
  import { shortfallMessage } from './wallet-shortfall'

  interface Props {
    request: PayRequest
    onboard: Onboard
    /** False in a frame: the page under it draws the backdrop. */
    backdrop: boolean
    post: (event: WalletEvent) => void
  }

  // One request per page, so nothing here tracks a change of it.
  const { request, onboard, backdrop, post }: Props = $props()

  /** `left`: the user is gone while the wallet holds the payment; nothing is drawn. */
  type Screen =
    'connecting' | 'disconnecting' | 'configure' | 'switching' | 'approving' | 'relaying' | 'left'

  const GNOSIS_DECIMALS = 18
  const BZZ_DECIMALS = 16
  const NO_RAIL = 'No payment route is available for this operation.'

  let screen = $state<Screen>('connecting')
  let errorMessage = $state('')
  let provider = $state<EthereumProvider | undefined>(undefined)
  let walletAddress = $state('')
  let walletLabel = ''
  // Raw: its chain descriptors are handed to the wallet, which structured-clones
  // what it is given, and a `$state` proxy cannot be cloned.
  let rail = $state.raw<PaymentRail | undefined>(undefined)
  let chainId = $state('')
  let tokenAddress = $state('')
  // Raw, not deep-reactive: the rail-private `handle` inside must reach
  // `execute` as the object the rail produced. Wrapped in a `$state` proxy it
  // cannot be structured-cloned, and the Relay SDK clones its quote before
  // walking the steps — every real payment then dies with a DataCloneError.
  let paymentQuote = $state.raw<PaymentQuote | undefined>(undefined)
  let quoting = $state(false)
  let relayStatus = $state('Sending your payment')
  /**
   * The Gnosis-side quote in force, read live when the app opens and again after
   * a failed attempt.
   */
  let gnosisQuote = $state.raw<FundingQuote | undefined>(undefined)
  /**
   * True from the moment the source-chain transaction is handed to the wallet
   * until the rail reports it settled or failed. Cancelling in this window
   * cannot call the wallet back, so it is not a clean cancel.
   */
  let paying = $state(false)
  /**
   * What the connected wallet holds, keyed `chainId:tokenAddress`, so the
   * token selector can label every option on the selected chain. Keyed rather
   * than one figure per screen: a read landing late still lands in its own
   * slot, and switching back to a chain shows its last figures immediately.
   * A missing key means no figure yet — no label, never a zero that reads as
   * "you cannot pay".
   */
  let balances = $state<Record<string, bigint>>({})
  /** A Check again read in flight; the button waits for it. */
  let checkingBalances = $state(false)
  /**
   * Set once an attempt has been made. From then on the Gnosis side is
   * re-priced before every source-side quote: a failed attempt may still have
   * delivered, and only the owner address knows.
   */
  let attempted = false
  const attempts = createAttemptTracker()

  const chainOptions = $derived(
    (rail?.chains ?? []).map((chain) => ({
      value: String(chain.id),
      label: chain.name,
    })),
  )
  const selectedChain = $derived(rail?.chains.find((chain) => String(chain.id) === chainId))
  const selectedTokens = $derived(rail?.tokens(Number(chainId)) ?? [])
  const tokenOptions = $derived(
    selectedTokens.map((token) => {
      const held = balances[balanceKey(chainId, token.address)]
      return {
        value: token.address,
        label:
          held === undefined
            ? `${token.symbol} (${token.name})`
            : `${token.symbol} (${token.name}) — ${displayBalance(held, token.decimals)}`,
      }
    }),
  )
  const tokenSymbol = $derived(
    selectedTokens.find((token) => token.address === tokenAddress)?.symbol ?? '',
  )
  const shortAddress = $derived(
    walletAddress ? `${walletAddress.slice(0, 6)}…${walletAddress.slice(-4)}` : '',
  )

  function formatAmount(value: bigint, decimals: number): string {
    return displayAmount(formatUnits(value, decimals))
  }

  /**
   * Whether the gas is a transaction of its own, in xDAI, alongside the token
   * the user picked. A token cannot pay for its own swap, so anything but xDAI
   * is two legs — and the two are then priced separately rather than as shares
   * of one figure.
   */
  const separateGasLeg = $derived(
    paymentQuote !== undefined &&
      paymentQuote.delivers !== 'xdai' &&
      (gnosisQuote?.xdaiForGasWei ?? 0n) > 0n,
  )

  /** The gas leg as it is paid: native xDAI, whatever the other leg is in. */
  const gasLegAmount = $derived(
    `${formatAmount(gnosisQuote?.xdaiForGasWei ?? 0n, GNOSIS_DECIMALS)} xDAI`,
  )

  /**
   * The quoted cost as one line. Two legs are stated as two: the gas is a
   * separate xDAI transaction and does not come out of the token amount beside
   * it, so a headline naming only the token would be short of the bill — and
   * the breakdown rows beneath it would then add up to more than it says.
   */
  const headline = $derived.by(() => {
    if (!paymentQuote) {
      return ''
    }
    const paid = `${paymentQuote.amountFormatted} ${tokenSymbol}`
    return separateGasLeg ? `${paid} + ${gasLegAmount} gas` : paid
  })

  /** Why Pay is held, or '' — said before the wallet refuses at signing. */
  const fundsShortfall = $derived(
    paymentQuote
      ? shortfallMessage(
          paymentQuote.charges,
          selectedTokens,
          (currency) => balances[balanceKey(chainId, currency)],
          selectedChain?.name ?? '',
        )
      : '',
  )

  /**
   * What one leg of the funding costs in the token the user is paying with —
   * its share of the quoted total, as the designs show each breakdown row
   * priced in the source token. Only for a single-leg (xDAI) payment: with a
   * separate gas leg each row is paid in its own asset and there is nothing to
   * apportion.
   *
   * Shares are taken against the sum of the legs, not the amount delivered:
   * when xDAI stranded at the owner address covers part of the operation the
   * two differ, and dividing by the smaller figure would make the rows add up
   * to more than the user is actually paying.
   */
  function shareOfTotal(partWei: bigint): string {
    if (!gnosisQuote) {
      return ''
    }
    const total = gnosisQuote.xdaiForBzzWei + gnosisQuote.xdaiForGasWei
    const paid = Number(paymentQuote?.amountFormatted ?? '')
    if (total === 0n || !Number.isFinite(paid) || paid === 0) {
      return ''
    }
    const share = displayAmount((paid * Number(partWei)) / Number(total))
    return share ? `${share} ${tokenSymbol}` : ''
  }

  function message(caught: unknown, fallback: string): string {
    return caught instanceof Error ? caught.message : fallback
  }

  const priceNeed = async (): Promise<FundingQuote> =>
    quoteFunding(request.need, await postageChain(request.gnosisRpcUrl))

  /** What the payment is priced with, from live balances rather than what the
   * identity UI saw. */
  // svelte-ignore state_referenced_locally
  const prepared = Promise.all([resolvePaymentRail(request), priceNeed()])
  // Awaited only once a wallet is connected, and a rejection until then is not unhandled.
  prepared.catch(() => undefined)

  async function connect() {
    const attempt = attempts.begin()
    screen = 'connecting'
    try {
      const [wallet] = await attempt.guard(onboard.connectWallet())
      const address = wallet?.accounts[0]?.address
      if (!wallet || !address) {
        throw new Error('No wallet connected. Select a wallet and try again.')
      }
      const [resolved, quoted] = await attempt.guard(prepared)
      // xDAI already at the owner address covers the whole operation, so there
      // is nothing to ask the user for.
      if (quoted.xdaiWei === 0n) {
        post({ type: 'paid', input: 'xdai' })
        return
      }
      if (!resolved) {
        throw new Error(NO_RAIL)
      }
      if (!rail) {
        rail = resolved
        gnosisQuote = quoted
        chainId = String(resolved.chains[0].id)
        tokenAddress = resolved.tokens(resolved.chains[0].id)[0].address
      }
      provider = wallet.provider as unknown as EthereumProvider
      walletAddress = address
      walletLabel = wallet.label
      // A wallet that has just arrived has been put on nothing.
      walletChain.forget()

      // Adding a network is what makes the wallet show a balance for it at all,
      // so it is offered here rather than at Pay. A refusal is not fatal — they
      // may mean to pay from somewhere else, and `pay()` asks again for
      // whichever chain they land on.
      screen = 'switching'
      await attempt.guard(ensureWalletChain().catch(() => undefined))

      screen = 'configure'
      // After the guard, like everything else here: a connect cancelled at the
      // network prompt reads nothing.
      void readBalances()
      void refreshQuote()
    } catch (caught) {
      if (attempt.current) {
        post({ type: 'failed', message: message(caught, 'Could not connect the wallet.') })
      }
    }
  }

  /** Back to the picker, once the old wallet's session has ended. */
  async function changeWallet() {
    const attempt = attempts.begin()
    const label = walletLabel
    provider = undefined
    walletAddress = ''
    walletLabel = ''
    balances = {}
    paymentQuote = undefined
    quoting = false
    errorMessage = ''
    walletChain.forget()
    screen = 'disconnecting'
    // A failed or late disconnect is no reason to stop: another wallet is being
    // picked anyway.
    await disconnectWallet(onboard, label, DISCONNECT_TIMEOUT_MS).catch(() => undefined)
    if (attempt.current) {
      void connect()
    }
  }

  /**
   * How long to wait on the old wallet's disconnect. Ending a WalletConnect
   * session is a relay round-trip, and a connect started before it lands is
   * handed that session back.
   */
  const DISCONNECT_TIMEOUT_MS = 5_000
  /** Bounded like any other read; the figures are cosmetic, a hang would not be. */
  const BALANCE_TIMEOUT_MS = 10_000

  const balanceKey = (chain: number | string, token: string) => `${chain}:${token}`

  /**
   * Read what the wallet holds of every token on the selected chain, one slot
   * per token. Fire-and-forget from the events that move what it holds: the
   * switch (at connect, and on a chain change), a new account, the wallet's
   * own chain change, and a failed attempt that may still have spent. And on
   * Check again beside a shortfall: a top-up made elsewhere moves none of those.
   *
   * Through the chain's own endpoint, never the wallet's: the same chain state
   * either way, and one path instead of two.
   *
   * Not through the wallet, even when it is on the selected chain (reverses #534). Over WalletConnect
   * every read is a relay round-trip to the user's phone — one per token, fired
   * together, given up on at the deadline above — and a session left holding
   * responses nobody is waiting for redelivers them for the rest of its life.
   * (Seen on Safari paying from Gnosis. These are the only parallel wallet
   * reads this dialog makes, which is what points at them; that they were the
   * abandoned ones was not proven.)
   */
  async function readBalances() {
    const address = walletAddress
    const chain = selectedChain
    const currentRail = rail
    if (!address || !chain || !currentRail) {
      return
    }
    const rpcUrl = chain.rpcUrls.default.http[0]
    await Promise.all(
      currentRail.tokens(chain.id).map(async (token) => {
        const call =
          token.address === NATIVE_CURRENCY
            ? { method: 'eth_getBalance', params: [address, 'latest'] }
            : {
                method: 'eth_call',
                params: [
                  {
                    to: token.address,
                    data: encodeFunctionData({
                      abi: erc20Abi,
                      functionName: 'balanceOf',
                      args: [address as `0x${string}`],
                    }),
                  },
                  'latest',
                ],
              }
        try {
          const result = await jsonRpcCall<string>(rpcUrl, call.method, call.params, {
            timeoutMs: BALANCE_TIMEOUT_MS,
          })
          // The account can change while the read is in flight; a figure filed
          // under another account's key would be worse than none.
          if (typeof result === 'string' && result !== '0x' && walletAddress === address) {
            balances[balanceKey(chain.id, token.address)] = BigInt(result)
          }
        } catch {
          // No figure: no label, and no hold on Pay.
        }
      }),
    )
  }

  async function checkBalancesAgain() {
    checkingBalances = true
    try {
      await readBalances()
    } finally {
      checkingBalances = false
    }
  }

  /**
   * Where the wallet was last put, so connect and Pay do not each buy the same
   * genesis read. Not proof, and never what decides a payment — the rail that
   * signs proves the chain itself (`wallet-chain-record.ts`). Forgotten when a
   * new wallet arrives and when the wallet says it changed chain.
   */
  const walletChain = createWalletChainRecord()

  /**
   * Put the wallet on the selected chain unless it is recorded as already
   * there. Rejects the way `switchWalletChain` does: a refusal is the caller's
   * to interpret.
   */
  async function ensureWalletChain() {
    const walletProvider = provider
    if (!walletProvider || !rail) {
      return
    }
    await walletChain.ensure(walletProvider, Number(chainId), rail.chains)
  }

  /**
   * Walk the wallet to the newly selected chain right away rather than only at
   * Pay: the network prompt then happens while the user is still weighing the
   * choice rather than after they have committed to it. A refusal is not fatal
   * — `pay()` asks again — so the switch is offered, not enforced.
   *
   * The one balance read a chain change gets, deliberately this one: a second
   * read from `refreshQuote` would race it for the same figures with no rule
   * about which won.
   *
   * Outside any attempt guard, deliberately: it runs beside the re-price the
   * picker fires with it, which owns the attempt, and a figure landing after a
   * cancel goes into its own keyed slot of screens that are already gone.
   */
  async function followChain() {
    if (!provider) {
      return
    }
    await ensureWalletChain().catch(() => undefined)
    void readBalances()
  }

  // Follow the wallet itself: another account picked in MetaMask re-prices
  // (the quote names the payer) with the old figures dropped, and a chain
  // change re-reads so the numbers come from wherever the wallet now is.
  $effect(() => {
    const walletProvider = provider
    if (!walletProvider) {
      return
    }
    const onAccounts = (payload: unknown) => {
      const [first] = Array.isArray(payload) ? (payload as string[]) : []
      if (!first || first === walletAddress) {
        return
      }
      walletAddress = first
      balances = {}
      void readBalances()
      void refreshQuote()
    }
    const onChain = () => {
      // Where the wallet is, is no longer known: the next switch pays for the
      // proof again. For the switch we asked for this lands while it is still
      // pending, and the record written once it resolves stands
      // (`createWalletChainRecord`).
      walletChain.forget()
      void readBalances()
    }
    const unsubscribes = [
      subscribeProviderEvent(walletProvider, 'accountsChanged', onAccounts),
      subscribeProviderEvent(walletProvider, 'chainChanged', onChain),
    ]
    return () => {
      for (const unsubscribe of unsubscribes) {
        unsubscribe()
      }
    }
  })

  /**
   * Price the payment for the current selection — on connect, whenever the
   * chain or token changes, and after a failed attempt.
   *
   * Once anything has been signed the Gnosis side is re-priced first, because a
   * failure is not proof that nothing was delivered: a transfer whose
   * confirmation wait timed out is the ordinary case, and `quoteFunding`
   * subtracts what is now at the owner address. So the retry asks only for what
   * is genuinely still missing — and when the failed attempt covered the
   * operation in full, there is nothing left to charge for and the payment is
   * settled rather than taken again.
   *
   * Reads no balances of its own. They move when the wallet moves — a new
   * account, a new chain, a payment that spent some — not when a price is asked
   * for again, and `readBalances` covers every token on the chain at once, so a
   * token change already has its figures.
   *
   * @param failure - message from the attempt that led here, kept visible under
   *   the re-priced cost.
   */
  async function refreshQuote(failure = '') {
    // The Gnosis side in force, kept as a local: it is replaced mid-flight by
    // the re-price below, and every figure handed to the rail must come from
    // the same one.
    let priced = gnosisQuote
    const currentRail = rail
    if (!walletAddress || !priced || !currentRail) {
      return
    }
    const attempt = attempts.begin()
    quoting = true
    paymentQuote = undefined
    errorMessage = failure
    try {
      if (attempted) {
        const repriced = await attempt.guard(priceNeed())
        if (repriced.xdaiWei === 0n) {
          post({ type: 'paid', input: 'xdai' })
          return
        }
        gnosisQuote = repriced
        priced = repriced
      }
      const quote = await attempt.guard(
        currentRail.quote({
          chainId: Number(chainId),
          currency: tokenAddress,
          user: walletAddress,
          recipient: request.need.destination,
          xdaiWei: priced.xdaiWei,
          bzzPlur: priced.bzzPlur,
          gasXdaiWei: priced.xdaiForGasWei,
          xdaiNeeded: request.need.xdaiNeeded,
        }),
      )
      // The pool's price impact is the SWAP's problem, so it is judged here,
      // where the token is known, rather than at quoting time: a payment made
      // in BZZ touches no pool and must stay available at any size. Leaving
      // `paymentQuote` unset is what keeps Pay disabled.
      const refusal =
        quote.delivers === 'bzz' ? undefined : priceImpactRefusal(priced.priceImpactPercent)
      if (refusal) {
        errorMessage = refusal
        return
      }
      paymentQuote = quote
    } catch (caught) {
      if (!attempt.current) {
        return
      }
      // Pay stays disabled without a quote, which is what a failed re-price
      // needs too: the old price cannot be offered again while it is unknown
      // whether the last attempt delivered.
      errorMessage = message(caught, 'No payment route available for this token.')
    } finally {
      if (attempt.current) {
        quoting = false
      }
    }
  }

  function setPaying(next: boolean) {
    paying = next
    post({ type: 'paying', paying: next })
  }

  async function pay() {
    const quote = paymentQuote
    const currentRail = rail
    if (!provider || !quote || !currentRail) {
      return
    }
    const attempt = attempts.begin()
    errorMessage = ''
    try {
      screen = 'switching'
      await attempt.guard(ensureWalletChain())
      screen = 'approving'
      attempted = true
      setPaying(true)
      // Deliberately unguarded: once the user signs, the payment is in flight
      // and must be seen through — a cancel takes the screens away but leaves
      // this running.
      await currentRail.execute({
        quote,
        provider,
        chainId: Number(chainId),
        currency: tokenAddress,
        address: walletAddress,
        onStatus: (status) => {
          if (attempt.current) {
            relayStatus = status
            screen = 'relaying'
          }
        },
      })
      // Not attempt-gated: the money has moved, so it is reported even when the
      // user left while the wallet held the request.
      post({ type: 'paid', input: quote.delivers })
    } catch (caught) {
      if (paying) {
        setPaying(false)
      }
      const failure = message(caught, 'The payment failed.')
      if (!attempt.current) {
        // Left while this was in flight, and it came back a failure. A timeout
        // means the transfer was BROADCAST, so it may still land. Anything else
        // is the user's own "no" in the wallet: nothing was sent.
        post(
          caught instanceof TimeoutError
            ? { type: 'unconfirmed', message: failure }
            : { type: 'cancelled' },
        )
        return
      }
      screen = 'configure'
      // A failed attempt can still have moved money — a broadcast whose
      // confirmation timed out is the ordinary case — so the figures are stale.
      void readBalances()
      await refreshQuote(failure)
    }
  }

  /** Take the screens away. The identity UI asks for this too. */
  export function cancel() {
    if (screen === 'left') {
      return
    }
    attempts.supersede()
    if (paying) {
      screen = 'left'
      post({ type: 'left' })
    } else {
      post({ type: 'cancelled' })
    }
  }

  function back() {
    attempts.supersede()
    post({ type: 'back' })
  }

  onMount(() => void connect())
</script>

{#if screen === 'configure' && gnosisQuote}
  <Dialog onclose={cancel} title="Pay with crypto" {backdrop}>
    {#snippet leading()}
      <Button
        variant="ghost"
        size="icon"
        class="-mt-1.5 -ml-1.5 size-6 rounded-md [&_svg]:size-3.5"
        aria-label="Back"
        onclick={back}
      >
        <ArrowLeft />
      </Button>
    {/snippet}

    <div
      class="bg-muted flex w-full items-center justify-between gap-2 rounded-md px-3 py-2 text-sm"
    >
      <span class="flex items-center gap-2">
        <Wallet class="size-4" />
        Connected wallet
      </span>
      <span class="font-medium">{shortAddress}</span>
    </div>
    <Button variant="link" size="xs" class="-mt-2 self-end" onclick={() => void changeWallet()}>
      Change wallet
    </Button>

    <div class="flex w-full flex-col gap-2">
      <span class="text-sm font-medium">Chain</span>
      <Select
        options={chainOptions}
        bind:value={chainId}
        onchange={() => {
          tokenAddress = selectedTokens[0]?.address ?? ''
          void followChain()
          void refreshQuote()
        }}
      />
    </div>

    <div class="flex w-full flex-col gap-2">
      <span class="text-sm font-medium">Token</span>
      <Select options={tokenOptions} bind:value={tokenAddress} onchange={() => refreshQuote()} />
    </div>

    <div class="bg-muted w-full rounded-md px-3 py-2 text-sm">
      <div class="flex items-center justify-between gap-2">
        <span>Estimated cost</span>
        <span class="font-medium">
          {#if quoting}
            …
          {:else if headline}
            {headline}
          {:else}
            —
          {/if}
        </span>
      </div>
      <div class="text-muted-foreground mt-2 flex flex-col gap-1 text-xs">
        {#if gnosisQuote.bzzPlur > 0n}
          <div class="flex items-center justify-between gap-2">
            <span>{formatAmount(gnosisQuote.bzzPlur, BZZ_DECIMALS)} xBZZ</span>
            <span>
              {#if separateGasLeg}
                {paymentQuote?.amountFormatted}
                {tokenSymbol}
              {:else}
                {shareOfTotal(gnosisQuote.xdaiForBzzWei)}
              {/if}
            </span>
          </div>
        {/if}
        {#if gnosisQuote.xdaiForGasWei > 0n}
          <div class="flex items-center justify-between gap-2">
            <span>{gasLegAmount}</span>
            <span>
              {#if separateGasLeg}
                {gasLegAmount}
              {:else}
                {shareOfTotal(gnosisQuote.xdaiForGasWei)}
              {/if}
            </span>
          </div>
        {/if}
      </div>
    </div>

    {#if paymentQuote?.amountUsd}
      <p class="text-muted-foreground w-full text-right text-xs">
        ~{paymentQuote.amountUsd} USD total
      </p>
    {/if}

    {#if fundsShortfall}
      <div class="flex w-full flex-col gap-1">
        <p class="text-destructive text-sm">{fundsShortfall}</p>
        <Button
          variant="link"
          size="xs"
          class="self-end"
          disabled={checkingBalances}
          onclick={() => void checkBalancesAgain()}
        >
          Check again
        </Button>
      </div>
    {/if}

    {#if errorMessage}
      <p class="text-destructive w-full text-sm">{errorMessage}</p>
    {/if}

    <Button
      class="w-full"
      disabled={!paymentQuote || quoting || fundsShortfall !== ''}
      onclick={pay}
    >
      Pay with your wallet
    </Button>
  </Dialog>
{:else if screen !== 'left'}
  <Dialog onclose={cancel} dismissable={false} label="Payment" {backdrop}>
    <div class="flex flex-col items-center gap-2 py-6 text-center">
      <LoaderCircle class="size-5 animate-spin" />
      {#if screen === 'relaying'}
        <p class="text-sm">{relayStatus}</p>
      {:else if screen === 'disconnecting'}
        <p class="text-sm">Disconnecting your wallet</p>
      {:else}
        <p class="text-base font-medium">Check your wallet</p>
        <p class="text-muted-foreground text-sm">
          {screen === 'connecting'
            ? 'Approve the connection in your wallet.'
            : screen === 'switching'
              ? 'Confirm the network change in your wallet.'
              : separateGasLeg
                ? 'This payment is two transactions: approve the gas in your wallet first, then the payment itself.'
                : 'Approve the payment in your wallet.'}
        </p>
      {/if}
    </div>
    <!-- On every wait, the relaying one included: a rail that stops reporting
         must not leave a reload as the only way out. -->
    <Button variant="outline" class="w-full" onclick={cancel}>Cancel</Button>
    {#if paying}
      <p class="text-muted-foreground w-full text-center text-xs">
        Cancelling cannot stop a payment you have already approved. If it goes through it still pays
        for this drive — you will not be charged for it twice.
      </p>
    {/if}
  </Dialog>
{/if}
