// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * Securing and unlocking an account with an Ethereum wallet, through the wallet
 * app on its own origin (`wallet/`, docs/Wallet-Origin-Isolation.md) and its real
 * wallet picker. Only the wallet itself is a stand-in: an injected provider.
 *
 * Runs against the dev servers, and through `playwright.production.config.ts`
 * against the production builds in three browsers.
 */
import { type BrowserContext, type Page, expect, test } from '@playwright/test'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { type Hex, isHex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

import { ID_ORIGIN, WALLET_ORIGIN, gotoAccessStep } from './helpers'

/** `playwright.production.config.ts`: the wallet app as deployed, headers included. */
const PRODUCTION_BUILDS = process.env.PRODUCTION_BUILDS !== undefined
const SIGNING_MESSAGE =
  'Swarm ID\n\nSign this message to encrypt your recovery phrase on this device.\n\nv1'
const WALLET_NAME = 'Test Wallet'
const WALLET_APP_TIMEOUT_MS = 15_000
const HTTP_OK = 200
const QUIET_MS = 1_500
/** Long enough for the app to announce itself in a stranger's frame. */
const FRAME_LOAD_MS = 5_000

interface InjectedWallet {
  /** Origin of the page that asked, and the message, per signature. */
  signed: { origin: string; message: string }[]
  /** Hold signatures back until `release`, as an unanswered wallet prompt does. */
  hold(): void
  release(): void
}

/**
 * Install a wallet extension in every page and frame of the context, announced
 * over EIP-6963. With `brave`, it behaves as Brave's own: in no frame whose
 * origin is not the page's, and marked as `window.braveEthereum`.
 */
async function installWallet(
  context: BrowserContext,
  { brave = false } = {},
): Promise<InjectedWallet> {
  const account = privateKeyToAccount(generatePrivateKey())
  const signed: InjectedWallet['signed'] = []
  let held: Promise<void> = Promise.resolve()
  let release = () => {}

  await context.exposeBinding('testWalletSign', async ({ frame }, message: string) => {
    const text = isHex(message) ? Buffer.from(message.slice(2), 'hex').toString() : message
    signed.push({ origin: new URL(frame.url()).origin, message: text })
    await held
    return account.signMessage({ message: text })
  })
  await context.addInitScript(
    ({ address, name, braveOnly }) => {
      if (braveOnly && window.self !== window.top) return
      const { testWalletSign } = window as unknown as {
        testWalletSign: (message: string) => Promise<Hex>
      }
      const provider = {
        request: async ({ method, params }: { method: string; params?: unknown[] }) => {
          switch (method) {
            case 'eth_requestAccounts':
            case 'eth_accounts':
              return [address]
            case 'eth_chainId':
              return '0x1'
            case 'personal_sign':
              return testWalletSign(params?.[0] as string)
            default:
              throw Object.assign(new Error(`unsupported ${method}`), { code: 4200 })
          }
        },
        on: () => undefined,
        removeListener: () => undefined,
      }
      if (braveOnly) Object.assign(window, { braveEthereum: provider })
      const announce = () =>
        window.dispatchEvent(
          new CustomEvent('eip6963:announceProvider', {
            detail: Object.freeze({
              info: {
                uuid: '350670db-19fa-4704-a166-e52e178b59d2',
                name,
                icon: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>',
                rdns: 'example.test-wallet',
              },
              provider,
            }),
          }),
        )
      window.addEventListener('eip6963:requestProvider', announce)
      announce()
    },
    { address: account.address, name: WALLET_NAME, braveOnly: brave },
  )

  return {
    signed,
    hold: () => {
      held = new Promise((resolve) => (release = resolve))
    },
    release: () => release(),
  }
}

/**
 * A site the wallet app does not know. Really served, and from localhost: the
 * browser itself keeps any other page from framing a local one, which would pass
 * for the app's own refusal.
 */
async function serveStranger() {
  const server = createServer((_request, response) => {
    response.writeHead(HTTP_OK, { 'content-type': 'text/html' })
    response.end('<!doctype html><body></body>')
  })
  await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve))
  return {
    origin: `http://localhost:${(server.address() as AddressInfo).port}`,
    async [Symbol.asyncDispose]() {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

const walletFrame = (page: Page) => page.frameLocator(`iframe[src^="${WALLET_ORIGIN}"]`)
const pickWallet = (page: Page) =>
  walletFrame(page)
    .getByRole('button', { name: WALLET_NAME })
    .click({ timeout: WALLET_APP_TIMEOUT_MS })

async function chooseWalletAccess(page: Page) {
  await gotoAccessStep(page)
  await page.getByRole('tab', { name: 'ETH wallet' }).click()
  await page.getByRole('button', { name: 'Confirm with wallet' }).click()
}

async function expectAccountCreated(page: Page) {
  await expect(page).toHaveURL(/\/account\/(new\/done|ready)$/, { timeout: WALLET_APP_TIMEOUT_MS })
  await expect(page.locator(`iframe[src^="${WALLET_ORIGIN}"]`)).toHaveCount(0)
}

test('secures an account with a wallet and unlocks it again', async ({ page, context }) => {
  const wallet = await installWallet(context)

  await chooseWalletAccess(page)
  await pickWallet(page)
  await expectAccountCreated(page)

  // An unknown wallet signs twice on enrollment, and only ever the fixed
  // message, asked for by the wallet app's origin.
  const request = { origin: WALLET_ORIGIN, message: SIGNING_MESSAGE }
  expect(wallet.signed).toEqual([request, request])

  await page.getByRole('button', { name: 'Stay local for now' }).click()
  await page.getByRole('tab', { name: 'Account' }).click()
  await page.getByRole('button', { name: /^Secret recovery phrase/ }).click()
  await page.getByRole('button', { name: 'Reveal' }).click()
  await page.getByRole('button', { name: 'Confirm with wallet' }).click()
  await pickWallet(page)

  await expect(page.getByRole('button', { name: 'Hide secret recovery phrase' })).toBeVisible({
    timeout: WALLET_APP_TIMEOUT_MS,
  })
  expect(wallet.signed).toHaveLength(3)
})

test('closing the picker says that no wallet was connected', async ({ page, context }) => {
  await installWallet(context)
  await chooseWalletAccess(page)

  await walletFrame(page).locator('.close-button').first().click({ timeout: WALLET_APP_TIMEOUT_MS })

  await expect(page.getByText('No Ethereum wallet connected')).toBeVisible()
  await expect(page.locator(`iframe[src^="${WALLET_ORIGIN}"]`)).toHaveCount(0)
})

test('a signature can be cancelled while the wallet waits for an answer', async ({
  page,
  context,
}) => {
  const wallet = await installWallet(context)
  wallet.hold()
  await chooseWalletAccess(page)
  await pickWallet(page)
  await expect.poll(() => wallet.signed.length).toBe(1)

  // The picker is gone, so the page under the frame takes clicks again.
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.locator(`iframe[src^="${WALLET_ORIGIN}"]`)).toHaveCount(0)

  wallet.release()
  await expect(page.getByRole('button', { name: 'Confirm with wallet' })).toBeVisible()
  await expect(page).toHaveURL(/\/account\/new\/access$/)
})

test("uses a window for Brave's wallet, which no frame can reach", async ({ page, context }) => {
  const wallet = await installWallet(context, { brave: true })
  await gotoAccessStep(page)
  await page.getByRole('tab', { name: 'ETH wallet' }).click()

  const opened = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Confirm with wallet' }).click()
  const popup = await opened
  await popup.getByRole('button', { name: WALLET_NAME }).click({ timeout: WALLET_APP_TIMEOUT_MS })

  await expectAccountCreated(page)
  expect(popup.isClosed()).toBe(true)
  expect(wallet.signed.map(({ origin }) => origin)).toEqual([WALLET_ORIGIN, WALLET_ORIGIN])
})

test('closing the wallet window ends the attempt', async ({ page, context }) => {
  await installWallet(context, { brave: true })
  await gotoAccessStep(page)
  await page.getByRole('tab', { name: 'ETH wallet' }).click()

  const opened = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Confirm with wallet' }).click()
  await (await opened).close()

  await expect(page.getByText('No Ethereum wallet connected')).toBeVisible()
})

test('the wallet app does nothing for a site it does not know', async ({ page, context }) => {
  const wallet = await installWallet(context)
  await using stranger = await serveStranger()
  await page.goto(stranger.origin)

  const loaded = await page.evaluate(
    ([url, message, timeoutMs]) =>
      new Promise<boolean>((resolve) => {
        const frame = document.createElement('iframe')
        window.addEventListener('message', (event) => {
          if (event.source !== frame.contentWindow) return
          const { port1, port2 } = new MessageChannel()
          frame.contentWindow?.postMessage({ type: 'wallet-port' }, '*', [port2])
          port1.postMessage({ type: 'sign-access', mode: 'unlock', message })
          resolve(true)
        })
        setTimeout(() => resolve(false), timeoutMs)
        frame.src = url
        document.body.append(frame)
      }),
    [`${WALLET_ORIGIN}/`, SIGNING_MESSAGE, FRAME_LOAD_MS] as const,
  )
  // As deployed, its `frame-ancestors` header keeps it out of the frame altogether.
  expect(loaded).toBe(!PRODUCTION_BUILDS)

  // Nothing is the expected outcome, so give it the time to go wrong.
  await page.waitForTimeout(QUIET_MS)
  await expect(walletFrame(page).getByRole('button', { name: WALLET_NAME })).toHaveCount(0)
  expect(wallet.signed).toEqual([])
})

test('the wallet app cannot read what the identity UI stores', async ({ page, context }) => {
  await installWallet(context)
  await page.goto(ID_ORIGIN)
  await page.evaluate(() => localStorage.setItem('wallet-isolation-probe', 'vault'))
  await chooseWalletAccess(page)
  await expect(walletFrame(page).getByRole('button', { name: WALLET_NAME })).toBeVisible({
    timeout: WALLET_APP_TIMEOUT_MS,
  })

  const frame = page.frames().find((candidate) => candidate.url().startsWith(WALLET_ORIGIN))
  expect(await frame?.evaluate(() => localStorage.getItem('wallet-isolation-probe'))).toBeNull()
})
