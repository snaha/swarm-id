// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

const POST_TIMEOUT_MS = 15_000

/**
 * Posts `content` through a Discord webhook, and throws unless Discord takes it. Nothing in
 * it can ping anyone: package names come from outside. The webhook URL is a credential, so
 * no error names it.
 */
export async function postToDiscord(webhookUrl: string, content: string): Promise<void> {
  let response: Response
  try {
    response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    })
  } catch (error) {
    throw new Error(
      `Could not reach the Discord webhook (${error instanceof Error ? error.name : 'unknown error'})`,
    )
  }
  if (!response.ok) throw new Error(`The Discord webhook answered HTTP ${response.status}`)
}
