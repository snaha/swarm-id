// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { busSignalingUrl } from '$lib/bus-signaling-url'

/**
 * Our own server's path for a quote, under the account-bus server's address.
 * Relay prices nothing without an API key, and a key in a bundle would be a
 * published one, so the server holds it (`signaling/src/relay-quote.ts`, which
 * has the other copy of this path and the exact request it accepts).
 */
const RELAY_QUOTE_PATH = '/relay/quote/v3'

/** Where the wallet app asks for a quote, or undefined in a build with no server of ours. */
export function relayQuoteUrl(): string | undefined {
  // `ws` to `http` and `wss` to `https`: the same server, asked over HTTP.
  return busSignalingUrl()?.replace(/^ws/, 'http').replace(/\/$/, '').concat(RELAY_QUOTE_PATH)
}
