// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest'

import { relayQuoteUrl } from './relay-quote-url'

const signalingUrl = vi.hoisted(() => ({ value: undefined as string | undefined }))
vi.mock('$lib/bus-signaling-url', () => ({ busSignalingUrl: () => signalingUrl.value }))

describe('relayQuoteUrl', () => {
  it.each([
    ['wss://id.example/bus', 'https://id.example/bus/relay/quote/v3'],
    ['ws://localhost:5520', 'http://localhost:5520/relay/quote/v3'],
    ['wss://bus.example/', 'https://bus.example/relay/quote/v3'],
  ])('is under the account-bus server at %s', (server, expected) => {
    signalingUrl.value = server
    expect(relayQuoteUrl()).toBe(expected)
  })

  it('is nowhere on a site without one', () => {
    signalingUrl.value = undefined
    expect(relayQuoteUrl()).toBeUndefined()
  })
})
