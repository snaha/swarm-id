// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * Cross-chain payment leg via Relay Protocol — the same rail the Swarm
 * multichain widget uses, driven from our own UI instead of a popup.
 *
 * The user's wallet signs ONE transaction on the source chain; Relay delivers
 * native xDAI to the batch-owner address on Gnosis. Everything after that
 * (swap to BZZ, approve, topUp, increaseDepth) is signed locally by the owner
 * key — see drive-operation.ts.
 *
 * This is the production rail. It cannot run against a local chain: the quote
 * comes from Relay's hosted API, which resolves chains against its own
 * registry, and the delivery is an off-chain solver paying out of its own
 * inventory on real Gnosis. See `payment-rail.ts` for what stands in locally.
 */
import {
  MAINNET_RELAY_API,
  type Quote,
  convertViemChainToRelayChain,
  createClient,
  getClient,
} from '@relayprotocol/relay-sdk'
import { withTimeout } from '@snaha/swarm-id'
import { withIdleTimeout } from '@snaha/swarm-id/internal'
import { createWalletClient, custom } from 'viem'
import { arbitrum, base, gnosis, mainnet, optimism, polygon } from 'viem/chains'

import { busSignalingUrl } from '$lib/bus-signaling-url'
import { isGnosisMainnetGenesis } from '$lib/payment/chain'
import {
  type EthereumProvider,
  type ExecutePaymentOptions,
  NATIVE_CURRENCY,
  type PaymentQuote,
  type PaymentRail,
  type PaymentToken,
  type QuoteRequest,
  WALLET_CHAINS,
  displayAmount,
  displayUsd,
  walletGenesisHash,
} from '$lib/payment/payment-rail'

const GNOSIS_CHAIN_ID = 100

/**
 * Ceiling on the SDK's silence, restarted on every progress report — so it
 * bounds one step, not the whole payment. Wallet time still counts, but each
 * prompt gets its own budget rather than sharing one across the route.
 *
 * A timeout is not proof the money stayed put: the retry re-prices against the
 * owner address before asking again (`payment-dialog.svelte`).
 */
const EXECUTE_STALL_TIMEOUT_MS = 600_000

/**
 * Ceiling on pricing one route. Nothing is signed and nothing moves yet, so a
 * quote that has not come back in half a minute is not slow, it is gone — and
 * the pay screen is sitting on a spinner with no price and no way out.
 */
const QUOTE_TIMEOUT_MS = 30_000

/** Whole base units, as Relay states `currencyIn.amount`; anything else is no figure. */
const BASE_UNITS = /^\d+$/

/** Source chains offered in the payment screen (mirrors the widget's set).
 * The same list `onboard.ts` declares to the wallet — one list, so a chain
 * cannot be offered here and be unknown there. */
const PAYMENT_CHAINS = WALLET_CHAINS

let initialized = false

/**
 * Our own server's path for a quote, under the account-bus server's address.
 * Relay prices nothing without an API key, and a key in this bundle would be a
 * published one, so the server holds it (`signaling/src/relay-quote.ts`, which
 * has the other copy of this path and the exact request it accepts).
 */
const RELAY_QUOTE_PATH = '/relay/quote/v3'

/**
 * The shared Relay client, which executes a quote and does not ask for one.
 * Everything execution calls (status polling, transaction indexing) is open to
 * a browser without a key, so it talks to Relay itself.
 *
 * **The chains are ours because the SDK's own list is Ethereum alone.** That is
 * not a slow path, it is a wall: `executeSteps` looks the source chain up there
 * and throws `Unable to find chain` before anything is signed, so every source
 * chain but Ethereum — Base, Arbitrum, Optimism, Polygon, and the Gnosis assets
 * this rail carries — failed at Pay outright.
 */
function relayClient() {
  if (!initialized) {
    createClient({
      baseApiUrl: MAINNET_RELAY_API,
      source: 'swarm-id',
      chains: PAYMENT_CHAINS.map(convertViemChainToRelayChain),
    })
    initialized = true
  }
  return getClient()
}

/** Every chain offers its native token; stablecoins are listed where they are
 * the obvious alternative (matching the designs' Base/USDC example).
 *
 * Exported so the live contract suite derives its pairs from this table rather
 * than keeping a second copy: a token added to the picker is then contract-
 * tested against Relay by that alone. */
export const PAYMENT_TOKENS: Record<number, PaymentToken[]> = {
  [mainnet.id]: [
    { address: NATIVE_CURRENCY, symbol: 'ETH', name: 'Ether', decimals: 18 },
    {
      address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
      symbol: 'USDC',
      name: 'USD Coin',
      decimals: 6,
    },
  ],
  [base.id]: [
    { address: NATIVE_CURRENCY, symbol: 'ETH', name: 'Ether', decimals: 18 },
    {
      address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
      symbol: 'USDC',
      name: 'USD Coin',
      decimals: 6,
    },
  ],
  [arbitrum.id]: [
    { address: NATIVE_CURRENCY, symbol: 'ETH', name: 'Ether', decimals: 18 },
    {
      address: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
      symbol: 'USDC',
      name: 'USD Coin',
      decimals: 6,
    },
  ],
  [optimism.id]: [
    { address: NATIVE_CURRENCY, symbol: 'ETH', name: 'Ether', decimals: 18 },
    {
      address: '0x0b2c639c533813f4aa9d7837caf62653d097ff85',
      symbol: 'USDC',
      name: 'USD Coin',
      decimals: 6,
    },
  ],
  [polygon.id]: [
    { address: NATIVE_CURRENCY, symbol: 'POL', name: 'Polygon Ecosystem Token', decimals: 18 },
    {
      address: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359',
      symbol: 'USDC',
      name: 'USD Coin',
      decimals: 6,
    },
  ],
  // Two dollar tokens on Gnosis, and `combineRails` dedups by address, so both
  // reach the picker: `0x2a22…` is USDC.e (Relay only), `0xDDAf…` the Omnibridge
  // USDC the direct rail transacts in (`gnosis-direct.ts`). Named apart so a
  // holder cannot pick the rail that shows them no balance.
  [gnosis.id]: [
    { address: NATIVE_CURRENCY, symbol: 'xDAI', name: 'xDAI', decimals: 18 },
    {
      address: '0x2a22f9c3b484c3629090feed35f17ff8f88f76f0',
      symbol: 'USDC.e',
      name: 'Bridged USD Coin',
      decimals: 6,
    },
  ],
}

/** Where to ask for a quote, or undefined in a build with no server of ours. */
function relayQuoteUrl(): string | undefined {
  // `ws` to `http` and `wss` to `https`: the same server, asked over HTTP.
  return busSignalingUrl()?.replace(/^ws/, 'http').replace(/\/$/, '').concat(RELAY_QUOTE_PATH)
}

/** What a refusal says for itself, from Relay or from our server. */
async function refusalMessage(response: Response): Promise<string> {
  const body: unknown = await response.json().catch(() => undefined)
  if (typeof body === 'object' && body !== null && 'message' in body) {
    return String(body.message)
  }
  return `Relay did not answer with a price (HTTP ${response.status}).`
}

async function fetchQuote(request: QuoteRequest): Promise<Quote> {
  const url = relayQuoteUrl()
  if (!url) {
    throw new Error('Payments from other networks are not set up on this site.')
  }
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      user: request.user,
      recipient: request.recipient,
      originChainId: request.chainId,
      originCurrency: request.currency,
      destinationChainId: GNOSIS_CHAIN_ID,
      destinationCurrency: NATIVE_CURRENCY,
      tradeType: 'EXACT_OUTPUT',
      amount: request.xdaiWei.toString(),
    }),
  })
  if (!response.ok) {
    throw new Error(await refusalMessage(response))
  }
  return (await response.json()) as Quote
}

/**
 * Quote a payment that delivers exactly `xdaiWei` to `recipient` on Gnosis.
 * EXACT_OUTPUT so the delivered amount is the one the operation needs — any
 * source-side price movement is absorbed by the amount the user pays.
 */
async function quotePayment(request: QuoteRequest): Promise<PaymentQuote> {
  const quote = await withTimeout(
    fetchQuote(request),
    QUOTE_TIMEOUT_MS,
    'Relay did not answer with a price. Check your connection and try again.',
  )
  const currencyIn = quote.details?.currencyIn
  const amountIn = currencyIn?.amount ?? ''
  // Relay's own figures are raw, not display-ready: `amountFormatted` is the
  // full wei expansion and `amountUsd` carries six decimals. Rendered as-is
  // they sat above breakdown rows rounded to four digits.
  return {
    handle: quote,
    amountFormatted: displayAmount(currencyIn?.amountFormatted ?? ''),
    // Null when Relay has no dollar price for the token, which is not a price of zero.
    amountUsd: displayUsd(currencyIn?.amountUsd ?? ''),
    // A bridged rail delivers native xDAI and nothing else — carrying the
    // user's own token across would mean holding inventory in it. The gas
    // share arrives as xDAI too but is not swapped, so only the rest is.
    delivers: { input: 'xdai', amount: request.xdaiWei - request.gasXdaiWei },
    // `amount` is optional in Relay's schema; without it Pay is not checked.
    charges: BASE_UNITS.test(amountIn)
      ? [{ currency: request.currency, amount: BigInt(amountIn) }]
      : [],
  }
}

/**
 * Wrap an EIP-1193 provider as the viem wallet client the SDK executes with.
 *
 * Unknown ids are refused rather than described. `chainId` reaches here from
 * the picker, which is built from these same chains, so this cannot fire today
 * — it is here so that a chain added to one list and not the other says so.
 * The alternative is worse than a throw: the fallback this replaces invented
 * `nativeCurrency: Ether` and no RPCs for whatever id it was handed, which is a
 * guess the wallet would then sign a real payment against.
 */
function walletClientFor(provider: EthereumProvider, chainId: number, address: string) {
  const chain = PAYMENT_CHAINS.find((candidate) => candidate.id === chainId)
  if (!chain) {
    throw new Error(`No payment route available for chain ${chainId}.`)
  }
  return createWalletClient({
    account: address as `0x${string}`,
    chain,
    transport: custom(provider as Parameters<typeof custom>[0]),
  })
}

/**
 * What the progress card says, keyed on the step id. Relay's `currentStep.action`
 * is its own widget copy and is not passed through.
 *
 * One phrase per transaction step: the SDK marks those `confirming` before the
 * wallet is prompted, so there is no "now it is signed" moment to split on.
 * Signature steps have one (`signing`).
 */
const STEP_STATUS: Record<string, string> = {
  approve: 'Confirming the approval',
  deposit: 'Confirming your payment',
}
const DELIVERY_STATUS = 'Cross-swap xDAI on Relay'
const SIGNING_STATUS = 'Confirm the payment in your wallet'
/**
 * An EIP-5792 wallet signs approve + terminal as one step, which the SDK renames
 * `approve-and-deposit`. That signature is the payment, so it takes the wording
 * of the step it ends in.
 */
const BATCHED_PREFIX = 'approve-and-'
/** The signature-step state in which the wallet is holding the request. */
const SIGNING_STATE = 'signing'
/** Item states that mean the source side is done and Relay is delivering. */
const DELIVERING_STATES = new Set(['validating', 'posting'])

function wordingFor(stepId: string | undefined): string | undefined {
  if (stepId === undefined) {
    return undefined
  }
  return STEP_STATUS[
    stepId.startsWith(BATCHED_PREFIX) ? stepId.slice(BATCHED_PREFIX.length) : stepId
  ]
}

function stepStatus(stepId: string | undefined, progressState: string | undefined): string {
  if (progressState === SIGNING_STATE) {
    return SIGNING_STATUS
  }
  if (progressState !== undefined && DELIVERING_STATES.has(progressState)) {
    return DELIVERY_STATUS
  }
  return wordingFor(stepId) ?? DELIVERY_STATUS
}

/**
 * Before signing on Gnosis: the wallet must be on the REAL one. Relay serves
 * no other network by that id, and a local chain wearing it on purpose is told
 * apart by nothing but its genesis block — viem's wallet client asserts the
 * chain id, and 100 == 100 is exactly the comparison that cannot tell the two
 * apart. The direct rail makes the same check on its own path
 * (`executeDirectPayment`); this rail's other sources have no lookalike.
 *
 * Here rather than left to the dialog's switch, which probes genesis too: that
 * switch is skipped when the wallet is recorded as already there, and a record
 * is not proof (`wallet-chain-record.ts`). The rail that signs is what proves.
 *
 * A wallet that will not say is let through, as `walletChainRefusal` lets one
 * through on mainnet: what silence risks is a deposit on a chain Relay never
 * watches, and no real money moves on one.
 */
async function assertWalletOnGnosis(provider: EthereumProvider): Promise<void> {
  const reported = await walletGenesisHash(provider)
  if (reported === undefined || isGnosisMainnetGenesis(reported)) {
    return
  }
  throw new Error(
    'Your wallet is on a network that answers as Gnosis but is not the real Gnosis Chain, which is the only one Relay serves. Nothing was sent — switch your wallet to Gnosis Chain and try again.',
  )
}

/** Execute a quoted payment, reporting what it is doing in our own words. */
async function executePayment(options: ExecutePaymentOptions): Promise<void> {
  if (options.chainId === GNOSIS_CHAIN_ID) {
    await assertWalletOnGnosis(options.provider)
  }
  await withIdleTimeout(
    (keepAlive) =>
      relayClient().actions.execute({
        quote: options.quote.handle as Quote,
        wallet: walletClientFor(options.provider, options.chainId, options.address),
        onProgress: ({ currentStep, currentStepItem }) => {
          // Every report, whether or not it changes what the card says: the
          // deadline measures silence, and a repeated step is not silence.
          keepAlive()
          options.onStatus?.(stepStatus(currentStep?.id, currentStepItem?.progressState))
        },
      }),
    EXECUTE_STALL_TIMEOUT_MS,
    'The payment is taking longer than Relay usually needs. It may still land — reopen the drive to check.',
  )
}

export const relayRail: PaymentRail = {
  chains: PAYMENT_CHAINS,
  tokens: (chainId) => PAYMENT_TOKENS[chainId] ?? [],
  quote: quotePayment,
  execute: executePayment,
}
