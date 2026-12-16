// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { PayRequest, WalletEvent, WalletRequest } from './protocol'
import { type PaymentEnd, payInWalletApp } from './wallet-task'

const APP_ORIGIN = 'https://wallet.example'
vi.mock('$lib/wallet-app/wallet-app-url', () => ({ walletAppUrl: () => `${APP_ORIGIN}/` }))

const PAST_CANCEL_TIMEOUT_MS = 2_500
const REQUEST: PayRequest = {
  type: 'pay',
  need: { destination: `0x${'1'.repeat(40)}`, bzz: 5n, xdaiNeeded: 0n },
  gnosisRpcUrl: 'https://rpc.example',
  theme: 'light',
}

/** The wallet app's half: a frame, or a popup in Brave, with the port it was handed. */
class FakeApp {
  port: MessagePort | undefined
  received: WalletRequest[] = []
  removed = false
  closed = false
  readonly window = {
    postMessage: (_message: unknown, origin: string, [port]: MessagePort[]) => {
      expect(origin).toBe(APP_ORIGIN)
      this.port = port
      port!.onmessage = ({ data }: MessageEvent<WalletRequest>) => void this.received.push(data)
    },
  }

  ready(origin = APP_ORIGIN) {
    const event = Object.assign(new Event('message'), {
      source: this.window,
      origin,
      data: { type: 'wallet-ready' },
    })
    window.dispatchEvent(event)
  }

  post(event: WalletEvent | { type: string }) {
    this.port?.postMessage(event)
  }
}

let app: FakeApp
const listeners = { onShown: vi.fn(), onLeft: vi.fn() }

beforeEach(() => {
  app = new FakeApp()
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('document', {
    createElement: () => ({
      style: {},
      contentWindow: app.window,
      focus: () => undefined,
      remove: () => (app.removed = true),
    }),
    body: { append: () => undefined },
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

/** Start a payment and let the app connect. */
async function start() {
  const payment = payInWalletApp(REQUEST, listeners)
  app.ready()
  await vi.waitFor(() => expect(app.received).toEqual([REQUEST]))
  return payment
}

describe('payInWalletApp', () => {
  it.each<[WalletEvent, PaymentEnd]>([
    [
      { type: 'paid', input: 'usdc' },
      { type: 'paid', input: 'usdc' },
    ],
    [{ type: 'cancelled' }, { type: 'cancelled' }],
    [{ type: 'back' }, { type: 'back' }],
    [
      { type: 'failed', message: 'No wallet.' },
      { type: 'failed', message: 'No wallet.' },
    ],
    [
      { type: 'unconfirmed', message: 'It may still land.' },
      { type: 'unconfirmed', message: 'It may still land.' },
    ],
  ])('ends with what the app says, and takes it down: %j', async (event, end) => {
    const payment = await start()
    app.post(event)
    expect(await payment.end).toEqual(end)
    expect(app.removed).toBe(true)
  })

  it('hands no port to another origin', async () => {
    payInWalletApp(REQUEST, listeners)
    app.ready('https://stranger.example')
    expect(app.port).toBeUndefined()
  })

  it('ignores what is not in the protocol', async () => {
    const payment = await start()
    app.post({ type: 'paid' })
    app.post({ type: 'cancelled' })
    expect(await payment.end).toEqual({ type: 'cancelled' })
  })

  it('keeps the app running when the user leaves a payment midway', async () => {
    const payment = await start()
    app.post({ type: 'paying', paying: true })
    app.post({ type: 'left' })
    await vi.waitFor(() => expect(listeners.onLeft).toHaveBeenCalledOnce())
    expect(app.removed).toBe(false)

    payment.cancel()
    app.post({ type: 'paid', input: 'xdai' })
    expect(await payment.end).toEqual({ type: 'paid', input: 'xdai' })
    expect(app.received).toEqual([REQUEST])
  })

  it('asks the app before it cancels', async () => {
    const payment = await start()
    payment.cancel()
    await vi.waitFor(() => expect(app.received).toEqual([REQUEST, { type: 'cancel' }]))
    expect(app.removed).toBe(false)
    app.post({ type: 'cancelled' })
    expect(await payment.end).toEqual({ type: 'cancelled' })
  })

  it('cancels at once while the app is still loading', async () => {
    const payment = payInWalletApp(REQUEST, listeners)
    payment.cancel()
    expect(await payment.end).toEqual({ type: 'cancelled' })
    expect(app.removed).toBe(true)
  })

  it('cancels without an answer, but never while the wallet holds the payment', async () => {
    const silent = await start()
    silent.cancel()
    expect(await silent.end).toEqual({ type: 'cancelled' })

    app = new FakeApp()
    const paying = await start()
    app.post({ type: 'paying', paying: true })
    app.post({ type: 'interactive', interactive: true })
    await vi.waitFor(() => expect(listeners.onShown).toHaveBeenCalled())
    paying.cancel()
    await new Promise((resolve) => setTimeout(resolve, PAST_CANCEL_TIMEOUT_MS))
    expect(app.removed).toBe(false)
    app.post({ type: 'paid', input: 'bzz' })
    expect(await paying.end).toEqual({ type: 'paid', input: 'bzz' })
  })

  /** Brave's wallet is in no cross-origin frame, so there the app is a popup. */
  it.each([
    [false, 'cancelled'],
    [true, 'unconfirmed'],
  ])('reads a closed popup by whether it was paying (%s): %s', async (isPaying, type) => {
    const popup = Object.assign(app.window, { closed: false, close: () => undefined })
    Object.assign(window, { braveEthereum: {}, open: () => popup })
    const payment = await start()
    app.post({ type: 'paying', paying: isPaying })
    app.post({ type: 'interactive', interactive: true })
    await vi.waitFor(() => expect(listeners.onShown).toHaveBeenCalled())
    popup.closed = true
    expect((await payment.end).type).toBe(type)
  })
})
