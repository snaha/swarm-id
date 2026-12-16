// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * The wallet app (docs/Wallet-Origin-Isolation.md): runs one task for the
 * identity UI that embedded or opened it, over a port the identity UI sends.
 *
 * Nothing is drawn and no wallet is touched before that port arrives from an
 * origin in `PUBLIC_IDENTITY_ORIGINS`, so another site that frames this page has
 * nothing to trick anyone into clicking.
 */
import {
  MAX_TEXT_LENGTH,
  type WalletEvent,
  WalletConnectPortSchema,
  WalletRequestSchema,
} from '$ui/wallet-app/protocol'

import './app.css'

import { openFromFrame } from './app-links'
import { identityOrigins } from './identity-origins'
import { type PayTask, startPayment } from './pay'
import { signAccess } from './sign-access'

const INTERACTIVE_POLL_MS = 100
/** How far down the page a modal reaches: centred on a desktop, at the bottom on a phone. */
const MODAL_HEIGHTS = [0.5, 0.95]

const embedded = window.parent !== window
const host: Window | null = embedded ? window.parent : window.opener
const origins = identityOrigins(import.meta.env.PUBLIC_IDENTITY_ORIGINS, import.meta.env.DEV)

function showNotice(text: string): void {
  const notice = document.querySelector('#notice')
  if (notice) {
    notice.textContent = text
  }
}

/**
 * Whether the app has something on screen. The wallet libraries all cover the page
 * with a backdrop. Our own dialog is looked up instead: an open select in it takes
 * pointer events off the body, and with them the dialog out of `elementFromPoint`.
 */
function modalOpen(): boolean {
  if (document.querySelector('[aria-modal="true"]')) {
    return true
  }
  return MODAL_HEIGHTS.some((height) => {
    const element = document.elementFromPoint(window.innerWidth / 2, window.innerHeight * height)
    return element !== null && element !== document.documentElement && element !== document.body
  })
}

/** Tell the page around the frame when clicks should reach it, and when they should not. */
function reportInteractive(post: (event: WalletEvent) => void): void {
  let reported = false
  setInterval(() => {
    const interactive = modalOpen()
    if (interactive !== reported) {
      reported = interactive
      post({ type: 'interactive', interactive })
    }
  }, INTERACTIVE_POLL_MS)
}

function relayAppLinks(post: (event: WalletEvent) => void): void {
  let tappedAt = -Infinity
  window.addEventListener('click', () => (tappedAt = performance.now()), { capture: true })
  window.open = openFromFrame(
    window.open.bind(window),
    (url) => post({ type: 'open-app', url }),
    () => performance.now() - tappedAt,
  )
}

/** An error's message, short enough for the identity UI to accept. */
function clipped(message: string): string {
  return message.slice(0, MAX_TEXT_LENGTH)
}

function serve(port: MessagePort): void {
  const post = (event: WalletEvent) =>
    port.postMessage(
      (event.type === 'failed' || event.type === 'unconfirmed') && event.message !== undefined
        ? { ...event, message: clipped(event.message) }
        : event,
    )
  if (embedded) {
    reportInteractive(post)
    relayAppLinks(post)
  } else {
    showNotice('Continue in your Ethereum wallet.')
  }

  let busy = false
  let payment: PayTask | undefined
  port.onmessage = async ({ data }: MessageEvent<unknown>) => {
    const parsed = WalletRequestSchema.safeParse(data)
    if (!parsed.success) {
      return
    }
    const request = parsed.data
    if (request.type === 'cancel') {
      payment?.cancel()
      return
    }
    if (busy) {
      return
    }
    busy = true
    try {
      if (request.type === 'pay') {
        payment = startPayment(request, embedded, post)
      } else {
        post({ type: 'signed', ...(await signAccess(request)) })
      }
    } catch (caught) {
      post({ type: 'failed', message: caught instanceof Error ? caught.message : undefined })
    }
  }
}

if (host) {
  const connected = new AbortController()
  window.addEventListener(
    'message',
    (event: MessageEvent<unknown>) => {
      const [port] = event.ports
      if (
        event.source === host &&
        origins.includes(event.origin) &&
        port &&
        WalletConnectPortSchema.safeParse(event.data).success
      ) {
        connected.abort()
        serve(port)
      }
    },
    { signal: connected.signal },
  )
  host.postMessage({ type: 'wallet-ready' }, '*')
} else {
  // Where a phone's wallet app returns to when it opens a new tab.
  showNotice('You can close this page and go back to Swarm ID.')
}
