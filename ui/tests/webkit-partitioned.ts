// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * Safari's storage partitioning in Playwright's WebKit.
 *
 * Safari gives an iframe under another origin its own `localStorage`,
 * IndexedDB, BroadcastChannel and Web Locks (#584). Playwright's WebKit does
 * the same for all but `localStorage`, which it shares: a state no browser
 * has, in which the identity iframe reads the account from shared storage and
 * elects its leader alone. The build can partition `localStorage` too, with
 * `enableStoragePartitioning` on `Playwright.createContext`, and Playwright
 * never sends it (microsoft/playwright#38455).
 *
 * Importing this file adds it for a browser launched with
 * {@link PARTITIONED_ENV} in its environment. It reaches into
 * `playwright-core`, whose version is pinned: an upgrade that moves what it
 * patches fails here, at import, not as a suite that quietly runs shared.
 */
import { createRequire } from 'node:module'
import { dirname } from 'node:path'

/** Set in a browser's launch environment to have its contexts partitioned. */
export const PARTITIONED_ENV = 'SWARM_ID_PARTITIONED_STORAGE'

type Send = (method: string, params?: object) => Promise<unknown>
interface WebKitBrowser {
  options: { originalLaunchOptions?: { env?: { name: string; value: string }[] } }
  _browserSession: { send: Send }
}
type CreateContext = (this: WebKitBrowser, options: unknown) => Promise<unknown>

const require = createRequire(import.meta.url)
const core = dirname(require.resolve('playwright-core/package.json'))
const { WKBrowser } = require(`${core}/lib/server/webkit/wkBrowser.js`) as {
  WKBrowser?: { prototype: { doCreateNewContext?: CreateContext } }
}
const create = WKBrowser?.prototype.doCreateNewContext
if (!WKBrowser || !create) {
  throw new Error(
    'playwright-core no longer has WKBrowser.doCreateNewContext: see webkit-partitioned.ts',
  )
}

WKBrowser.prototype.doCreateNewContext = async function (options) {
  const asked = this.options.originalLaunchOptions?.env?.some(
    ({ name }) => name === PARTITIONED_ENV,
  )
  if (!asked) return create.call(this, options)
  const session = this._browserSession
  const send = session.send
  session.send = (method, params) =>
    send.call(
      session,
      method,
      method === 'Playwright.createContext'
        ? { ...params, enableStoragePartitioning: true }
        : params,
    )
  try {
    return await create.call(this, options)
  } finally {
    session.send = send
  }
}
