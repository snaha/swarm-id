// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * Links that open a wallet app on a phone, from inside the identity UI's frame.
 *
 * WalletConnect opens one when a wallet is picked and again for every request it
 * sends. iOS follows a link out of a cross-origin frame only right after a tap
 * and silently drops the rest, while a top-level page gets to ask ("Open in
 * …?"). So a link with no tap behind it goes to the identity UI to open.
 */
import { isWalletAppLink } from '$ui/wallet-app/protocol'

/** How long after a tap iOS still lets the frame open an app itself. */
const TAP_WINDOW_MS = 500

type Open = typeof window.open

/** `window.open` for an embedded page; `openInParent` asks the page around it. */
export function openFromFrame(
  open: Open,
  openInParent: (url: string) => void,
  msSinceTap: () => number,
): Open {
  return (url, target, features) => {
    const href = String(url ?? '')
    if (isWalletAppLink(href) && msSinceTap() > TAP_WINDOW_MS) {
      openInParent(href)
      return null
    }
    // A web address must not replace the identity UI's page.
    return open(url, target === '_top' && /^https?:/i.test(href) ? '_blank' : target, features)
  }
}
