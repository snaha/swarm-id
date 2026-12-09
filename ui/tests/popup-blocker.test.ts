// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * `client.connect()` under a real popup blocker (#751).
 *
 * On a partitioned session the client asks the PROXY to open the popup, so
 * `window.opener` points at the iframe and the session can be handed over. The
 * click that triggers it lands on the dApp page, not in the iframe, so whether
 * the iframe may open a window on the strength of that click is the browser's
 * call. Chrome lets it through; Firefox never does (#909). When it is refused,
 * the dApp page opens the popup with the proxy's challenge and the popup hands
 * over to the iframe among the page's frames (#1147). Both paths are run here.
 *
 * Every other project runs with `--disable-popup-blocking`, and Playwright's
 * bundled Chromium never blocks even without it, so this runs on Google Chrome
 * (`chrome-popup-blocked` in `playwright.config.ts`). The first test proves the
 * blocker is on; without it the others would pass on any rig and prove nothing.
 *
 * Cross-site the same way as `bus-propagation.test.ts`: the demo under a
 * loopback literal, the proxy at `http://localhost:5500`.
 */
import { type Page, expect, test } from '@playwright/test'

import {
  ID_ORIGIN,
  completeCreateFlow,
  expectProxyPartitioned,
  goToApp,
  openConnectPopup,
  partitionedDemoOrigin,
} from './helpers'

const demoOrigin = await partitionedDemoOrigin()
const NO_LOOPBACK_LITERAL =
  'the demo dev server answered on neither loopback literal — nothing to browse cross-site'
if (!demoOrigin && process.env.CI) {
  throw new Error(NO_LOOPBACK_LITERAL)
}
test.skip(!demoOrigin, NO_LOOPBACK_LITERAL)

/** Past the transient-activation window, so nothing `evaluate` grants is left. */
const AFTER_ACTIVATION_MS = 6000

test('the rig blocks a gesture-less popup from the proxy iframe', async ({ page }) => {
  await page.goto(`${demoOrigin}/account`)
  await expectProxyPartitioned(page)
  const proxy = page.frames().find((frame) => frame.url().startsWith(ID_ORIGIN))!
  const opened = await proxy.evaluate(
    (delay) =>
      new Promise<boolean>((resolve) =>
        setTimeout(() => resolve(window.open('about:blank') !== null), delay),
      ),
    AFTER_ACTIVATION_MS,
  )
  expect(opened, 'the popup blocker is off — this project proves nothing without it').toBe(false)
})

/** Whether the popup was opened by the app's page (the top frame), not the proxy iframe. */
async function openedByPage(popup: Page): Promise<boolean> {
  return popup.evaluate(() => window.opener !== null && window.opener.parent === window.opener)
}

async function expectConnects(page: Page, popup: Page) {
  // Either way the popup carries the proxy's challenge, so it can tell the
  // partitioned store and hand the session over.
  await expect(popup).toHaveURL(/challenge=/)
  await completeCreateFlow(popup)
  await expect(popup).toHaveURL(/\/connect\/done$/)
  await goToApp(popup)
  await expect(page.getByRole('heading', { name: 'Identity' })).toBeVisible({ timeout: 15000 })
}

test('client.connect() signs a partitioned app in through the blocker', async ({ page }) => {
  await page.goto(`${demoOrigin}/account`)
  await expectProxyPartitioned(page)
  const popup = await openConnectPopup(page)
  console.log(
    `[popup-blocker] opened by ${(await openedByPage(popup)) ? 'the page' : 'the iframe'}`,
  )
  await expectConnects(page, popup)
})

// #1147: the iframe's popup refused (Firefox always, Chrome when the click's
// activation does not reach it), the app's page opens it, and the session
// still reaches the partitioned iframe among the page's frames.
test("client.connect() hands over through the app page's popup", async ({ page }) => {
  await page.goto(`${demoOrigin}/account`)
  await expectProxyPartitioned(page)
  const proxy = page.frames().find((frame) => frame.url().startsWith(ID_ORIGIN))!
  await proxy.evaluate(() => {
    window.open = () => null
  })
  const popup = await openConnectPopup(page)
  expect(await openedByPage(popup)).toBe(true)
  await expectConnects(page, popup)
})
