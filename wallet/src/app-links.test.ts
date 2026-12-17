// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest'

import { openFromFrame } from './app-links'

const PAIRING_LINK = 'metamask://wc?uri=wc%3A1'
const JUST_TAPPED = 0
const LONG_AGO = 60_000

function setup(msSinceTap: number) {
  const open = vi.fn<typeof window.open>(() => null)
  const openInParent = vi.fn<(url: string) => void>()
  return { open, openInParent, opener: openFromFrame(open, openInParent, () => msSinceTap) }
}

describe('openFromFrame', () => {
  it('opens a wallet app itself right after a tap', () => {
    const { open, openInParent, opener } = setup(JUST_TAPPED)

    opener(PAIRING_LINK, '_top', 'noreferrer')

    expect(open).toHaveBeenCalledWith(PAIRING_LINK, '_top', 'noreferrer')
    expect(openInParent).not.toHaveBeenCalled()
  })

  it('hands a link with no tap behind it to the page around the frame', () => {
    const { open, openInParent, opener } = setup(LONG_AGO)

    opener('metamask://wc?requestId=1&sessionTopic=2', '_top')

    expect(openInParent).toHaveBeenCalledWith('metamask://wc?requestId=1&sessionTopic=2')
    expect(open).not.toHaveBeenCalled()
  })

  it('keeps a web address from replacing the page around the frame', () => {
    const { open, opener } = setup(JUST_TAPPED)

    opener('https://wallet.example/wc?uri=1', '_top')

    expect(open).toHaveBeenCalledWith('https://wallet.example/wc?uri=1', '_blank', undefined)
  })

  it('leaves every other popup alone', () => {
    const { open, openInParent, opener } = setup(LONG_AGO)

    opener('https://keys.coinbase.com/connect', 'wallet_1', 'width=420')

    expect(open).toHaveBeenCalledWith('https://keys.coinbase.com/connect', 'wallet_1', 'width=420')
    expect(openInParent).not.toHaveBeenCalled()
  })
})
