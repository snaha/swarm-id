// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The keyed half of the bridged payment rail (`wallet/src/payment/relay.ts`).
 *
 * Relay prices a payment only for a request that carries an API key, and a key
 * in the UI's bundle is a published key. So the UI asks here, and this adds the
 * key. Only the quote comes through: everything after it (status polling,
 * transaction indexing) needs no key and goes from the browser to Relay, so a
 * payment under way neither waits on this server nor spends its rate limit.
 *
 * The key answers for the one request the UI makes and no other. The schema
 * below is that request, not Relay's: a caller cannot price routes of their own
 * on our account, add fees, or ask for anything the key alone entitles us to.
 *
 * Temporary here: the goal is a payment service separate from Swarm ID, which
 * takes this endpoint and the key with it (docs/decisions.md, 2026-12-14).
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'

/** Where the wallet app posts. The other copy is in `ui/src/lib/payment/relay-quote-url.ts`. */
export const RELAY_QUOTE_PATH = '/relay/quote/v3'

const RELAY_API_URL = 'https://api.relay.link'
/** Inside the UI's own 30 s, so it hears this server's reason and not its own timeout. */
const UPSTREAM_TIMEOUT_MS = 25_000
/** The request is eight short fields, under 500 bytes. */
const MAX_BODY_BYTES = 4096
/** How long a browser may reuse a preflight. */
const PREFLIGHT_MAX_AGE_SECONDS = 600

const HTTP_NO_CONTENT = 204
const HTTP_BAD_REQUEST = 400
const HTTP_UNAUTHORIZED = 401
const HTTP_FORBIDDEN = 403
const HTTP_METHOD_NOT_ALLOWED = 405
const HTTP_PAYLOAD_TOO_LARGE = 413
const HTTP_BAD_GATEWAY = 502
const HTTP_SERVICE_UNAVAILABLE = 503

const GNOSIS_CHAIN_ID = 100
const NATIVE_CURRENCY = '0x0000000000000000000000000000000000000000'

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/)

const QuoteRequestSchema = z.strictObject({
  user: address,
  recipient: address,
  originChainId: z.int().positive(),
  originCurrency: address,
  destinationChainId: z.literal(GNOSIS_CHAIN_ID),
  destinationCurrency: z.literal(NATIVE_CURRENCY),
  tradeType: z.literal('EXACT_OUTPUT'),
  // A uint256 has at most 78 decimal digits.
  amount: z.string().regex(/^[1-9]\d{0,77}$/),
})

export interface RelayQuoteOptions {
  /** Absent where no key is configured: quotes are then refused by name. */
  apiKey?: string
  /** Origins allowed to ask; empty/absent allows all (dev). */
  allowedOrigins?: string[]
  /** Relay's API; the tests put a server of their own here. */
  apiUrl?: string
}

function reply(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ message }))
}

/** The body as text, or undefined once it is longer than any quote request. */
async function readBody(request: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of request as AsyncIterable<Buffer>) {
    length += chunk.length
    if (length > MAX_BODY_BYTES) return undefined
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function parseQuoteRequest(body: string): z.infer<typeof QuoteRequestSchema> | undefined {
  try {
    return QuoteRequestSchema.safeParse(JSON.parse(body)).data
  } catch {
    return undefined
  }
}

/** Answer one request for `RELAY_QUOTE_PATH`. Never rejects. */
export async function handleRelayQuote(
  request: IncomingMessage,
  response: ServerResponse,
  options: RelayQuoteOptions,
): Promise<void> {
  const { origin } = request.headers
  const allowed = options.allowedOrigins
  response.setHeader('vary', 'Origin')
  response.setHeader('cache-control', 'no-store')
  if (allowed && allowed.length > 0 && (origin === undefined || !allowed.includes(origin))) {
    reply(response, HTTP_FORBIDDEN, 'This site may not ask for quotes here.')
    return
  }
  if (origin !== undefined) {
    response.setHeader('access-control-allow-origin', origin)
  }

  if (request.method === 'OPTIONS') {
    response.writeHead(HTTP_NO_CONTENT, {
      'access-control-allow-methods': 'POST',
      'access-control-allow-headers': 'content-type',
      'access-control-max-age': String(PREFLIGHT_MAX_AGE_SECONDS),
    })
    response.end()
    return
  }
  if (request.method !== 'POST') {
    response.setHeader('allow', 'POST, OPTIONS')
    reply(response, HTTP_METHOD_NOT_ALLOWED, 'Ask for a quote with POST.')
    return
  }
  if (!options.apiKey) {
    reply(
      response,
      HTTP_SERVICE_UNAVAILABLE,
      'Payments through Relay are not set up on this server.',
    )
    return
  }

  let body: string | undefined
  try {
    body = await readBody(request)
  } catch {
    // The client went away mid-request; there is nobody to answer.
    response.destroy()
    return
  }
  if (body === undefined) {
    // The rest of the body is unread, so the connection cannot be reused.
    response.setHeader('connection', 'close')
    reply(response, HTTP_PAYLOAD_TOO_LARGE, 'That is too long for a quote request.')
    return
  }
  const quoteRequest = parseQuoteRequest(body)
  if (!quoteRequest) {
    reply(response, HTTP_BAD_REQUEST, 'That is not a quote request this server makes.')
    return
  }

  let upstream: Response
  let answer: string
  try {
    upstream = await fetch(`${options.apiUrl ?? RELAY_API_URL}/quote/v3`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': options.apiKey },
      body: JSON.stringify(quoteRequest),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    })
    answer = await upstream.text()
  } catch (error) {
    console.error('[relay-quote] Relay did not answer:', error)
    reply(response, HTTP_BAD_GATEWAY, 'Relay did not answer with a price. Try again.')
    return
  }

  // Our key refused, not the payer's request: Relay's "check API key" would
  // tell them to fix something only this server's operator can.
  if (upstream.status === HTTP_UNAUTHORIZED || upstream.status === HTTP_FORBIDDEN) {
    console.error(`[relay-quote] Relay refused the API key (${upstream.status}): ${answer}`)
    reply(
      response,
      HTTP_BAD_GATEWAY,
      'Payments through Relay are unavailable right now. Try again later.',
    )
    return
  }
  // Every other answer is Relay's to give, refusals included: which route has
  // no solver is what the payer needs to read.
  response.writeHead(upstream.status, {
    'content-type': upstream.headers.get('content-type') ?? 'application/json',
  })
  response.end(answer)
}
