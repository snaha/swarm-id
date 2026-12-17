// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * Paying with a wallet through the production builds
 * (`playwright.production.config.ts`), which the dev servers never do: a build
 * has no dev rail, so this is the real Relay rail and SDK in a browser.
 *
 * Stand-ins: Relay answers with a quote recorded from its API
 * (`fixtures/relay-quote.json`), an injected wallet keeps what it is asked to
 * send, and the local chain passes for Gnosis mainnet, whose genesis block is
 * what a build tells the two apart by. Delivery, swap and purchase then happen
 * on that chain. Whether Relay still answers this way is for
 * `wallet/src/payment/relay.live.test.ts` to say.
 */
import { type Page, type Route, expect, test } from '@playwright/test'
import { anvilSetBalance, devRpc } from '@swarm-id/multichain/dev'

import relayQuote from './fixtures/relay-quote.json' with { type: 'json' }
import {
  CHAIN_RPC_URL,
  ID_ORIGIN,
  WALLET_ORIGIN,
  addDrive,
  chainReachable,
  chooseOption,
  completeCreateFlow,
  expectDriveOwnedBySigner,
  seedLocalChain,
  storedDrive,
} from './helpers'

const BASE_CHAIN_ID = 8453
const GNOSIS_CHAIN_ID = 100
const BASE_HEX = '0x2105'
const NATIVE_CURRENCY = '0x0000000000000000000000000000000000000000'
const GNOSIS_GENESIS_HASH = '0x4f1dd23188aab3a76b463e4af801b52b1248ef073c648cbdc4c9333d3da79756'
const WALLET_ADDRESS = '0xbF3d1536C5B236014469BdB72F790ac94F70F803'
const DEPOSIT_HASH = `0x${'ab'.repeat(32)}`
const ONE_ETHER_HEX = '0xde0b6b3a7640000'
const PAYMENT_TIMEOUT_MS = 120_000
const APP_TIMEOUT_MS = 30_000

test.skip(!(await chainReachable()), 'requires the local chain (pnpm dev:chain:detach)')

interface RpcCall {
  id: number
  method: string
  params?: unknown[]
}

interface RpcAnswer {
  id: number
  result?: unknown
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
}

/** Answer JSON-RPC posts, single or batched, with `answer`. */
async function answerRpc(route: Route, answer: (call: RpcCall) => unknown) {
  if (route.request().method() === 'OPTIONS') {
    return route.fulfill({ headers: CORS })
  }
  const body = route.request().postDataJSON() as RpcCall | RpcCall[]
  const reply = (call: RpcCall) => ({ jsonrpc: '2.0', id: call.id, result: answer(call) })
  return route.fulfill({
    headers: CORS,
    json: Array.isArray(body) ? body.map(reply) : reply(body),
  })
}

/** The local chain, wearing Gnosis mainnet's genesis block. */
async function passForGnosisMainnet(page: Page) {
  const isGenesis = ({ method, params }: RpcCall) =>
    method === 'eth_getBlockByNumber' && params?.[0] === '0x0'
  await page.route(`${CHAIN_RPC_URL}/**`, async (route) => {
    const request = route.request()
    const calls =
      request.method() === 'POST' ? [request.postDataJSON() as RpcCall | RpcCall[]].flat() : []
    const genesisIds = new Set(calls.filter(isGenesis).map(({ id }) => id))
    if (genesisIds.size === 0) {
      return route.continue()
    }
    const response = await route.fetch()
    const disguise = (answer: RpcAnswer) =>
      genesisIds.has(answer.id)
        ? { ...answer, result: { ...(answer.result as object), hash: GNOSIS_GENESIS_HASH } }
        : answer
    const body = (await response.json()) as RpcAnswer | RpcAnswer[]
    return route.fulfill({
      response,
      json: Array.isArray(body) ? body.map(disguise) : disguise(body),
    })
  })
}

interface Payment {
  /** What the app asked Relay to price. */
  quoted: Record<string, unknown>[]
  /** What the wallet was asked to send. */
  sent: Record<string, unknown>[]
}

/** A wallet on Base and the Relay behind it, which delivers once paid. */
async function installWalletAndRelay(page: Page): Promise<Payment> {
  const quoted: Payment['quoted'] = []
  const sent: Payment['sent'] = []
  let delivered = false

  await page.exposeBinding('testWalletSend', (_source, transaction: Record<string, unknown>) => {
    sent.push(transaction)
    return DEPOSIT_HASH
  })
  await page.addInitScript(
    ({ address, chainId }) => {
      const { testWalletSend } = window as unknown as {
        testWalletSend: (transaction: unknown) => Promise<string>
      }
      const provider = {
        isMetaMask: true,
        async request({ method, params = [] }: { method: string; params?: unknown[] }) {
          switch (method) {
            case 'eth_requestAccounts':
            case 'eth_accounts':
              return [address]
            case 'eth_chainId':
              return chainId
            case 'wallet_getPermissions':
            case 'wallet_requestPermissions':
              return [{ parentCapability: 'eth_accounts' }]
            case 'wallet_switchEthereumChain': {
              // It knows Base and nothing else, so a payment can only be made there.
              const target = (params[0] as { chainId?: string } | undefined)?.chainId
              if (target === chainId) return null
              throw Object.assign(new Error('User rejected the request.'), { code: 4001 })
            }
            case 'eth_sendTransaction':
              return testWalletSend(params[0])
            default:
              throw Object.assign(new Error(`unsupported ${method}`), { code: 4200 })
          }
        },
        on: () => undefined,
        removeListener: () => undefined,
      }
      Object.defineProperty(window, 'ethereum', { value: provider, writable: true })
    },
    { address: WALLET_ADDRESS, chainId: BASE_HEX },
  )

  await page.route('https://mainnet.base.org/**', (route) =>
    answerRpc(route, ({ method }) => {
      switch (method) {
        case 'eth_chainId':
          return BASE_HEX
        case 'eth_getBalance':
          return ONE_ETHER_HEX
        case 'eth_call':
          return `0x${'0'.repeat(64)}`
        case 'eth_blockNumber':
          return '0x2'
        default:
          // No receipt yet: Relay's own status settles the payment.
          return null
      }
    }),
  )

  await page.route('**/relay/quote/v3', (route) => {
    if (route.request().method() === 'OPTIONS') {
      return route.fulfill({ headers: CORS })
    }
    quoted.push(route.request().postDataJSON() as Record<string, unknown>)
    return route.fulfill({ headers: CORS, json: relayQuote })
  })
  await page.route('https://api.relay.link/**', async (route) => {
    if (!route.request().url().includes('/intents/status/v3')) {
      return route.fulfill({ headers: CORS, json: { message: 'Success' } })
    }
    if (sent.length === 0) {
      return route.fulfill({ headers: CORS, json: { status: 'waiting' } })
    }
    if (!delivered) {
      delivered = true
      const { recipient, amount } = quoted.at(-1) as { recipient: `0x${string}`; amount: string }
      const held = BigInt(
        String(await devRpc(CHAIN_RPC_URL, 'eth_getBalance', [recipient, 'latest'])),
      )
      await anvilSetBalance(CHAIN_RPC_URL, recipient, held + BigInt(amount))
    }
    return route.fulfill({
      headers: CORS,
      json: {
        status: 'success',
        inTxHashes: [DEPOSIT_HASH],
        txHashes: [DEPOSIT_HASH],
        originChainId: BASE_CHAIN_ID,
        destinationChainId: GNOSIS_CHAIN_ID,
      },
    })
  })
  return { quoted, sent }
}

/** A new account at the payment screen, about to connect a wallet. */
async function openPayment(page: Page) {
  await passForGnosisMainnet(page)
  await seedLocalChain(page)
  await page.goto('/')
  await page.getByRole('link', { name: 'Get started' }).first().click()
  await completeCreateFlow(page)
  await page.getByRole('button', { name: 'Stay local for now' }).click()
  await addDrive(page, { settle: false })
  await expect(page.getByText('Connect wallet to proceed')).toBeVisible({ timeout: APP_TIMEOUT_MS })
  await page.getByRole('button', { name: 'Connect wallet' }).click()
}

test('pays through Relay and gets a drive', async ({ page }) => {
  test.setTimeout(PAYMENT_TIMEOUT_MS * 2)
  const payment = await installWalletAndRelay(page)
  await openPayment(page)

  const app = page.frameLocator(`iframe[src^="${WALLET_ORIGIN}"]`)
  await app.getByRole('button', { name: 'MetaMask' }).click({ timeout: APP_TIMEOUT_MS })
  await expect(app.getByText('Connected wallet')).toBeVisible({ timeout: APP_TIMEOUT_MS })
  await chooseOption(app.getByRole('dialog').getByRole('combobox').first(), String(BASE_CHAIN_ID))
  const pay = app.getByRole('button', { name: 'Pay with your wallet' })
  await expect(pay).toBeEnabled({ timeout: APP_TIMEOUT_MS })
  await pay.click()

  await expect(page.getByText(/^Drive [0-9a-f]{4}$/)).toBeVisible({ timeout: PAYMENT_TIMEOUT_MS })
  await expectDriveOwnedBySigner(page)

  expect(payment.quoted.at(-1)).toMatchObject({
    user: WALLET_ADDRESS,
    originChainId: BASE_CHAIN_ID,
    originCurrency: NATIVE_CURRENCY,
    destinationChainId: GNOSIS_CHAIN_ID,
    destinationCurrency: NATIVE_CURRENCY,
    tradeType: 'EXACT_OUTPUT',
  })
  // One transaction, and the one Relay quoted: its contract, its call, its price.
  const deposit = relayQuote.steps[0].data
  expect(payment.sent).toHaveLength(1)
  expect(payment.sent[0]).toMatchObject({
    to: deposit.to,
    data: deposit.data,
    value: `0x${BigInt(deposit.value).toString(16)}`,
  })
  expect(String(payment.sent[0].from).toLowerCase()).toBe(WALLET_ADDRESS.toLowerCase())
})

test('a payment the wallet app makes up buys nothing', async ({ page }) => {
  test.setTimeout(PAYMENT_TIMEOUT_MS * 2)
  let destination: string | undefined
  await page.exposeBinding('reportDestination', (_source, address: string) => {
    destination = address
  })
  // A compromised wallet app: it takes the task and says it was paid.
  await page.route(`${WALLET_ORIGIN}/**`, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><script>
        addEventListener('message', ({ origin, ports: [port] }) => {
          if (origin !== '${ID_ORIGIN}' || !port) return
          port.onmessage = async ({ data }) => {
            await reportDestination(data.need.destination)
            port.postMessage({ type: 'paid', input: 'xdai' })
          }
        })
        parent.postMessage({ type: 'wallet-ready' }, '*')
      </script>`,
    }),
  )
  await openPayment(page)

  await expect(
    page.getByText('The payment has not arrived at the drive’s address yet.'),
  ).toBeVisible({ timeout: PAYMENT_TIMEOUT_MS })
  expect(destination).toBeDefined()
  // The owner key signed nothing.
  expect(await devRpc(CHAIN_RPC_URL, 'eth_getTransactionCount', [destination, 'latest'])).toBe(
    '0x0',
  )
  expect(await storedDrive(page)).toBeUndefined()
})
