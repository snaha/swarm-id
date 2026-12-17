// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'

import { WalletEventSchema, isWalletAppLink } from './protocol'

describe('isWalletAppLink', () => {
  it.each([
    'metamask://wc?uri=wc%3A0123%402',
    'trust://wc?requestId=1&sessionTopic=abc',
    'cryptowallet://app/wc?uri=wc%3A0123',
  ])('takes a link into a wallet app: %s', (url) => {
    expect(isWalletAppLink(url)).toBe(true)
  })

  // The identity UI opens these from its own page, so a link that runs there is
  // the wallet app's way back to the vault.
  it.each([
    'javascript://wc?%0aalert(1)',
    'JavaScript://wc?%0aalert(1)',
    ' javascript://wc?%0aalert(1)',
    'java\nscript://wc?%0aalert(1)',
    'data://wc?text',
    'https://phishing.example/wc?uri=1',
    'intent://wc?uri=1#Intent;package=some.app;end',
    'metamask://dapp/phishing.example',
    'tel:112',
    '',
  ])('refuses anything else: %j', (url) => {
    expect(isWalletAppLink(url)).toBe(false)
    expect(WalletEventSchema.safeParse({ type: 'open-app', url }).success).toBe(false)
  })
})
