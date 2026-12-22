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
  type SignAccessRequest,
  type SignedAccess,
  WalletEventSchema,
  WalletReadySchema,
} from './protocol'

const READY_TIMEOUT_MS = 20_000
const CLOSED_POLL_MS = 300
const POPUP_FEATURES = 'popup,width=480,height=720'
/** Above the dialogs (`z-50`), which stay open while a wallet is picked. */
const FRAME_Z_INDEX = '60'

const UNAVAILABLE = 'Ethereum wallets are not available here.'
const UNREACHABLE = 'Could not load the wallet page. Check your connection and try again.'
const POPUP_BLOCKED = 'The wallet window was blocked. Allow popups for this site and try again.'
const NOTHING_CONNECTED = 'No Ethereum wallet connected. Select a wallet and try again.'
const SIGNING_FAILED = 'Wallet signing failed.'

interface WalletAppHost {
  window: Window | undefined
  setInteractive(interactive: boolean): void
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

/**
 * Ask the wallet app for a signature. What comes back is the app's word: check
 * it before using it.
 *
 * Call it from the click itself, before any `await`: browsers block a popup
 * opened later. Aborting `signal` takes the app down and rejects with the
 * signal's reason.
 */
export async function signAccessInWalletApp(
  request: SignAccessRequest,
  signal?: AbortSignal,
): Promise<SignedAccess> {
  signal?.throwIfAborted()
  const url = walletAppUrl()
  if (!url) {
    throw new Error(UNAVAILABLE)
  }
  const { origin } = new URL(url)
  const host = needsPopup() ? openPopup(url) : openFrame(url)
  const { port1: port, port2: appPort } = new MessageChannel()
  const ended = new AbortController()

  try {
    return await new Promise<SignedAccess>((resolve, reject) => {
      const unreachable = setTimeout(() => reject(new Error(UNREACHABLE)), READY_TIMEOUT_MS)
      const closedPoll = setInterval(() => {
        if (host.closed()) {
          reject(new Error(NOTHING_CONNECTED))
        }
      }, CLOSED_POLL_MS)
      ended.signal.addEventListener('abort', () => {
        clearTimeout(unreachable)
        clearInterval(closedPoll)
      })
      signal?.addEventListener('abort', () => reject(signal.reason), { signal: ended.signal })

      port.onmessage = ({ data }: MessageEvent<unknown>) => {
        const parsed = WalletEventSchema.safeParse(data)
        if (!parsed.success) {
          return
        }
        const event = parsed.data
        if (event.type === 'signed') {
          resolve({ walletAddress: event.walletAddress, signature: event.signature })
        } else if (event.type === 'failed') {
          reject(new Error(event.message ?? SIGNING_FAILED))
        } else if (event.type === 'interactive') {
          host.setInteractive(event.interactive)
        } else {
          window.open(event.url, '_self', 'noreferrer noopener')
        }
      }

      let connected = false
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
    })
  } finally {
    ended.abort()
    port.close()
    host.remove()
  }
}
