// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createServer } from 'node:http'
import type { IncomingHttpHeaders, Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { RELAY_QUOTE_PATH } from '../src/relay-quote'
import { createSignalingServer } from '../src/server'
import type { SignalingServer, SignalingServerOptions } from '../src/server'

const API_KEY = 'test-relay-key'
const ORIGIN = 'https://swarm-id.example'
const QUOTE_REQUEST = {
  user: '0xbF3d1536C5B236014469BdB72F790ac94F70F803',
  recipient: '0xDFcE2df0456C90ec8699e46518a3E4DE85282029',
  originChainId: 8453,
  originCurrency: '0x0000000000000000000000000000000000000000',
  destinationChainId: 100,
  destinationCurrency: '0x0000000000000000000000000000000000000000',
  tradeType: 'EXACT_OUTPUT',
  amount: '60000000000000000',
}
const QUOTE = { steps: [{ id: 'deposit' }] }

interface Received {
  url?: string
  headers: IncomingHttpHeaders
  body: unknown
}

/** Stands in for Relay: records what it was asked, answers what it is told to. */
let relay: Server
let relayUrl: string
let received: Received[]
let relayAnswer: { status: number; body: unknown }
let server: SignalingServer | undefined

beforeEach(async () => {
  received = []
  relayAnswer = { status: 200, body: QUOTE }
  relay = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += String(chunk)
    received.push({ url: request.url, headers: request.headers, body: JSON.parse(body) })
    response.writeHead(relayAnswer.status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(relayAnswer.body))
  })
  await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve))
  relayUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`
})

afterEach(async () => {
  vi.restoreAllMocks()
  await server?.close()
  server = undefined
  await new Promise((resolve) => relay.close(resolve))
})

/** Start the server and send it one request for a quote. */
async function ask(
  init: RequestInit = {},
  options: Partial<SignalingServerOptions> = {},
): Promise<Response> {
  server = await createSignalingServer({
    port: 0,
    allowedOrigins: [ORIGIN],
    relayApiKey: API_KEY,
    relayApiUrl: relayUrl,
    ...options,
  })
  return fetch(`http://127.0.0.1:${server.port}${RELAY_QUOTE_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify(QUOTE_REQUEST),
    ...init,
  })
}

describe('relay quote', () => {
  it('asks Relay with the key and hands its quote back', async () => {
    const response = await ask()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(QUOTE)
    expect(received).toHaveLength(1)
    expect(received[0]?.url).toBe('/quote/v3')
    expect(received[0]?.headers['x-api-key']).toBe(API_KEY)
    expect(received[0]?.body).toEqual(QUOTE_REQUEST)
  })

  it('lets an allowed origin read the answer, and no other origin ask', async () => {
    const response = await ask()
    expect(response.headers.get('access-control-allow-origin')).toBe(ORIGIN)

    await server?.close()
    const refused = await ask({ headers: { origin: 'https://elsewhere.example' } })
    expect(refused.status).toBe(403)
    expect(refused.headers.get('access-control-allow-origin')).toBeNull()
    expect(received).toHaveLength(1)
  })

  it('answers the preflight a JSON post from another origin needs', async () => {
    const response = await ask({ method: 'OPTIONS', body: undefined })
    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-origin')).toBe(ORIGIN)
    expect(response.headers.get('access-control-allow-methods')).toContain('POST')
    expect(response.headers.get('access-control-allow-headers')).toContain('content-type')
    expect(received).toHaveLength(0)
  })

  it.each([
    ['a route to another chain', { destinationChainId: 8453 }],
    ['another token on Gnosis', { destinationCurrency: QUOTE_REQUEST.user }],
    ['the other trade type', { tradeType: 'EXACT_INPUT' }],
    ['a fee of their own', { appFees: [{ recipient: QUOTE_REQUEST.user, fee: '100' }] }],
    ['our sponsorship', { subsidizeFees: true }],
    ['an amount that is not a number', { amount: '1e18' }],
  ])('does not lend the key to %s', async (_label, change) => {
    const response = await ask({ body: JSON.stringify({ ...QUOTE_REQUEST, ...change }) })
    expect(response.status).toBe(400)
    expect(received).toHaveLength(0)
  })

  it('refuses a body that is not JSON, or longer than any quote request', async () => {
    const garbled = await ask({ body: 'not json' })
    expect(garbled.status).toBe(400)
    await server?.close()
    const oversized = await ask({ body: 'x'.repeat(5000) })
    expect(oversized.status).toBe(413)
    expect(received).toHaveLength(0)
  })

  it('passes a refused route through in the words Relay gave', async () => {
    relayAnswer = {
      status: 400,
      body: { message: 'No routes found', errorCode: 'NO_SWAP_ROUTES_FOUND' },
    }
    const response = await ask()
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual(relayAnswer.body)
  })

  it('does not tell a payer to check our API key', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    relayAnswer = { status: 401, body: { message: 'Unauthorized: Check API Key or API session' } }
    const response = await ask()
    expect(response.status).toBe(502)
    expect(await response.text()).not.toMatch(/key/i)
    expect(logged).toHaveBeenCalledOnce()
  })

  it('says so when Relay cannot be reached', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    // Port 1 is never listening.
    const response = await ask({}, { relayApiUrl: 'http://127.0.0.1:1' })
    expect(response.status).toBe(502)
  })

  it('says so when it has no key, without asking Relay', async () => {
    const response = await ask({}, { relayApiKey: undefined })
    expect(response.status).toBe(503)
    expect(((await response.json()) as { message: string }).message).toMatch(/not set up/)
    expect(received).toHaveLength(0)
  })
})
