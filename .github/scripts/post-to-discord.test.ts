// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, it } from 'node:test'
// Node's type stripping resolves no extensionless import.
import { postToDiscord } from './post-to-discord.ts'

const NO_CONTENT = 204
const NOT_FOUND = 404
const SECRET_PATH = '/webhook-secret'

/** Runs `use` against a server answering `status`, and returns the bodies it received. */
async function withWebhook(status: number, use: (url: string) => Promise<void>): Promise<string[]> {
  const bodies: string[] = []
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    bodies.push(body)
    response.writeHead(status).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address() as AddressInfo
    await use(`http://127.0.0.1:${port}${SECRET_PATH}`)
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
  return bodies
}

function withoutSecret(message: RegExp): (error: unknown) => boolean {
  return (error) =>
    error instanceof Error && message.test(error.message) && !error.message.includes(SECRET_PATH)
}

describe('postToDiscord', () => {
  it('posts the content with every mention disabled', async () => {
    const bodies = await withWebhook(NO_CONTENT, (url) => postToDiscord(url, 'hello @everyone'))
    assert.deepEqual(
      bodies.map((body): unknown => JSON.parse(body)),
      [{ content: 'hello @everyone', allowed_mentions: { parse: [] } }],
    )
  })
  it('throws on a refusal without naming the webhook', async () => {
    await withWebhook(NOT_FOUND, (url) =>
      assert.rejects(postToDiscord(url, 'hello'), withoutSecret(/HTTP 404/)),
    )
  })
  it('throws on a malformed webhook URL without naming it', async () => {
    await assert.rejects(postToDiscord(SECRET_PATH, 'hello'), withoutSecret(/Could not reach/))
  })
})
