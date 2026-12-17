// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * Run one task in the wallet app (docs/Wallet-Origin-Isolation.md): put the app
 * on screen, hand it a port, and take it down when the task ends.
 *
 * The app is a transparent frame over the page, so its wallet picker looks like
 * part of it. Brave gives its built-in wallet to no cross-origin frame, so there
 * the app is a popup, over the same messages.
 */
import { walletAppUrl } from '$lib/wallet-app/wallet-app-url'

import {
  type PayRequest,
  type SignAccessRequest,
  type SignedAccess,
  type WalletEvent,
  WalletEventSchema,
  WalletReadySchema,
  type WalletRequest,
} from './protocol'

const READY_TIMEOUT_MS = 20_000
const CLOSED_POLL_MS = 300
/** How long the app has to answer a `cancel` before it is taken down anyway. */
const CANCEL_TIMEOUT_MS = 2_000
const POPUP_FEATURES = 'popup,width=480,height=720'
/** Above the dialogs (`z-50`), which stay open while a wallet is picked. */
const FRAME_Z_INDEX = '60'

const UNAVAILABLE = 'Ethereum wallets are not available here.'
const UNREACHABLE = 'Could not load the wallet page. Check your connection and try again.'
const POPUP_BLOCKED = 'The wallet window was blocked. Allow popups for this site and try again.'
const NOTHING_CONNECTED = 'No Ethereum wallet connected. Select a wallet and try again.'
const SIGNING_FAILED = 'Wallet signing failed.'
const PAYMENT_FAILED = 'The payment failed.'
const CLOSED_WHILE_PAYING =
  'The wallet window was closed while the payment was with your wallet. It may still land — reopen the drive to check.'

interface WalletAppHost {
  window: Window | undefined
  setInteractive(interactive: boolean): void
  focus(): void
  /** True once the user closed it, which only a popup lets them do. */
  closed(): boolean
  remove(): void
}

function openFrame(url: string): WalletAppHost {
  const frame = document.createElement('iframe')
  frame.title = 'Ethereum wallet'
  // WalletConnect's "Copy link".
  frame.allow = 'clipboard-write'
  Object.assign(frame.style, {
    position: 'fixed',
    inset: '0',
    width: '100%',
    height: '100%',
    border: '0',
    background: 'transparent',
    pointerEvents: 'none',
    zIndex: FRAME_Z_INDEX,
  })
  frame.src = url
  document.body.append(frame)
  return {
    window: frame.contentWindow ?? undefined,
    setInteractive: (interactive) => {
      frame.style.pointerEvents = interactive ? 'auto' : 'none'
    },
    focus: () => frame.focus(),
    closed: () => false,
    remove: () => frame.remove(),
  }
}

function openPopup(url: string): WalletAppHost {
  const popup = window.open(url, '_blank', POPUP_FEATURES)
  if (!popup) {
    throw new Error(POPUP_BLOCKED)
  }
  return {
    window: popup,
    setInteractive: () => undefined,
    focus: () => undefined,
    closed: () => popup.closed,
    remove: () => popup.close(),
  }
}

/** Whether this page has a wallet that a frame on another origin would not. */
function needsPopup(): boolean {
  const { braveEthereum, ethereum } = window as {
    braveEthereum?: unknown
    ethereum?: { isBraveWallet?: boolean }
  }
  return braveEthereum !== undefined || ethereum?.isBraveWallet === true
}

/** Where a task's result goes. Only the first call counts. */
interface TaskEnd<T> {
  resolve(result: T): void
  reject(error: unknown): void
}

/** What a task does with the events that are its own. */
interface TaskHandlers<T> {
  receive(event: WalletEvent, end: TaskEnd<T>, host: WalletAppHost): void
  /** The user closed the window the app ran in. */
  closed(end: TaskEnd<T>): void
}

interface RunningTask<T> {
  result: Promise<T>
  end: TaskEnd<T>
  /** Send a further request. False while the app has not connected yet. */
  send(request: WalletRequest): boolean
}

/**
 * Open the app and hand it one task; it is taken down when the task ends.
 *
 * Call it from the click itself, before any `await`: browsers block a popup
 * opened later.
 *
 * @throws where there is no wallet app, or its popup was blocked.
 */
function runInWalletApp<T>(request: WalletRequest, handlers: TaskHandlers<T>): RunningTask<T> {
  const url = walletAppUrl()
  if (!url) {
    throw new Error(UNAVAILABLE)
  }
  const { origin } = new URL(url)
  const host = needsPopup() ? openPopup(url) : openFrame(url)
  const { port1: port, port2: appPort } = new MessageChannel()
  const ended = new AbortController()
  const { promise, resolve, reject } = Promise.withResolvers<T>()
  const end: TaskEnd<T> = { resolve, reject }
  let connected = false

  const unreachable = setTimeout(() => reject(new Error(UNREACHABLE)), READY_TIMEOUT_MS)
  const closedPoll = setInterval(() => {
    if (host.closed()) {
      handlers.closed(end)
    }
  }, CLOSED_POLL_MS)

  port.onmessage = ({ data }: MessageEvent<unknown>) => {
    const parsed = WalletEventSchema.safeParse(data)
    if (!parsed.success) {
      return
    }
    const event = parsed.data
    if (event.type === 'open-app') {
      window.open(event.url, '_self', 'noreferrer noopener')
      return
    }
    if (event.type === 'interactive') {
      host.setInteractive(event.interactive)
    }
    handlers.receive(event, end, host)
  }

  window.addEventListener(
    'message',
    (event: MessageEvent<unknown>) => {
      const fromApp = event.source === host.window && event.origin === origin
      if (connected || !fromApp || !WalletReadySchema.safeParse(event.data).success) {
        return
      }
      connected = true
      clearTimeout(unreachable)
      host.window?.postMessage({ type: 'wallet-port' }, origin, [appPort])
      port.postMessage(request)
    },
    { signal: ended.signal },
  )

  return {
    result: promise.finally(() => {
      ended.abort()
      clearTimeout(unreachable)
      clearInterval(closedPoll)
      port.close()
      host.remove()
    }),
    end,
    send(next) {
      if (connected) {
        port.postMessage(next)
      }
      return connected
    },
  }
}

/**
 * Ask the wallet app for a signature. What comes back is the app's word: check
 * it before using it.
 *
 * Call it from the click itself, as {@link runInWalletApp} says. Aborting
 * `signal` takes the app down and rejects with the signal's reason.
 */
export async function signAccessInWalletApp(
  request: SignAccessRequest,
  signal?: AbortSignal,
): Promise<SignedAccess> {
  signal?.throwIfAborted()
  const task = runInWalletApp<SignedAccess>(request, {
    receive(event, end) {
      if (event.type === 'signed') {
        end.resolve({ walletAddress: event.walletAddress, signature: event.signature })
      } else if (event.type === 'failed') {
        end.reject(new Error(event.message ?? SIGNING_FAILED))
      }
    },
    closed: (end) => end.reject(new Error(NOTHING_CONNECTED)),
  })
  const abort = () => task.end.reject(signal?.reason)
  signal?.addEventListener('abort', abort)
  try {
    return await task.result
  } finally {
    signal?.removeEventListener('abort', abort)
  }
}

/** How a payment in the wallet app ended. All of it is the app's word. */
export type PaymentEnd =
  | Extract<WalletEvent, { type: 'paid' }>
  | { type: 'cancelled' }
  | { type: 'back' }
  | { type: 'failed'; message: string }
  | { type: 'unconfirmed'; message: string }

export interface WalletPayment {
  /** Never rejects. Settles after the screens are gone when the user left midway. */
  end: Promise<PaymentEnd>
  /**
   * Take the payment screens away. A payment already with the wallet runs on and
   * still settles `end`; anything else ends as cancelled.
   */
  cancel(): void
}

interface PaymentListeners {
  /** The app has drawn its screens over the page. */
  onShown(): void
  /** The screens are gone and the payment is still with the wallet. */
  onLeft(): void
}

/**
 * Take a payment in the wallet app. Call it from the click itself, as
 * {@link runInWalletApp} says.
 *
 * @throws where there is no wallet app, or its popup was blocked.
 */
export function payInWalletApp(request: PayRequest, listeners: PaymentListeners): WalletPayment {
  let paying = false
  let left = false
  let over = false
  const task = runInWalletApp<PaymentEnd>(request, {
    receive(event, end, host) {
      switch (event.type) {
        case 'paid':
        case 'cancelled':
        case 'back':
        case 'unconfirmed':
          end.resolve(event)
          return
        case 'failed':
          end.resolve({ type: 'failed', message: event.message ?? PAYMENT_FAILED })
          return
        case 'paying':
          paying = event.paying
          return
        case 'left':
          if (!left) {
            left = true
            listeners.onLeft()
          }
          return
        case 'interactive':
          if (event.interactive) {
            host.focus()
            listeners.onShown()
          }
      }
    },
    closed: (end) =>
      end.resolve(
        paying ? { type: 'unconfirmed', message: CLOSED_WHILE_PAYING } : { type: 'cancelled' },
      ),
  })
  const end = task.result
    .catch(
      (caught: unknown): PaymentEnd => ({
        type: 'failed',
        message: caught instanceof Error ? caught.message : PAYMENT_FAILED,
      }),
    )
    .finally(() => (over = true))
  return {
    end,
    cancel() {
      if (left || over) {
        return
      }
      if (!task.send({ type: 'cancel' })) {
        task.end.resolve({ type: 'cancelled' })
        return
      }
      // The app answers, because only it knows whether the wallet already holds
      // the payment. One that does not answer is not holding anything we know of.
      setTimeout(() => {
        if (!left && !paying) {
          task.end.resolve({ type: 'cancelled' })
        }
      }, CANCEL_TIMEOUT_MS)
    },
  }
}
