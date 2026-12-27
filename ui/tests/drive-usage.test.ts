// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * What an app uploads shows in Swarm ID as used share, on the drive it went to
 * and while Swarm ID is open: one device, two drives, and an upload to the one
 * that is not the default.
 *
 * Runs under `playwright.devices.config.ts`, with the same rig.
 */
import { type Page, expect, test } from '@playwright/test'

import { Device, UPLOAD_TIMEOUT_MS, createAccountWithDrives, drivesOf, rigUp } from './devices-rig'
import { ID_ORIGIN } from './helpers'

/** About a hundred chunks. */
const UPLOAD_BYTES = 400_000
/** From the upload's answer to the figure: an event and a local read, or, where
 *  the browser keeps the app's storage apart, a read from the node. */
const SHOWN_WITHIN_MS = 15_000
/** On a page opened after the upload, where the browser keeps the app's storage
 *  apart: the node may report the entry absent until the second look
 *  (`SECOND_LOOK_MS`). */
const FOUND_WITHIN_MS = 100_000

test.skip(
  !rigUp,
  'requires the chain, the Bee cluster, the demo and the signaling server (pnpm dev:local)',
)

/** The "% used" an open drive on the Storage tab shows. */
async function usedPercent(identity: Page, batchHex: string): Promise<number> {
  const text = await identity
    .locator(`#drive-${batchHex}`)
    .getByText(/% used/)
    .innerText()
  return Number(/(\d+)% used/.exec(text)![1])
}

/** The Storage tab with one drive open. */
async function openDrive(identity: Page, batchHex: string): Promise<void> {
  await identity.goto(`${ID_ORIGIN}/#storage/${batchHex}`)
  await expect(identity.locator(`#drive-${batchHex}`).getByText(/% used/)).toBeVisible()
}

test("an app's upload raises the used share of a drive that is not the default", async ({
  browser,
}, testInfo) => {
  test.setTimeout(UPLOAD_TIMEOUT_MS * 6)
  const device = await Device.open(browser, 'U', undefined, 'all')
  try {
    const [, second] = drivesOf(await createAccountWithDrives(device.page, 2))
    await device.connect()
    const identity = await device.context.newPage()
    await openDrive(identity, second)
    expect(await usedPercent(identity, second)).toBe(0)

    await device.upload(device.page, second, UPLOAD_BYTES)

    await expect
      .poll(() => usedPercent(identity, second), { timeout: SHOWN_WITHIN_MS })
      .toBeGreaterThan(0)
    const shown = await usedPercent(identity, second)

    // The same from a page that saw no upload.
    const later = await device.context.newPage()
    await openDrive(later, second)
    const timeout =
      testInfo.project.name === 'webkit-partitioned' ? FOUND_WITHIN_MS : SHOWN_WITHIN_MS
    await expect.poll(() => usedPercent(later, second), { timeout }).toBe(shown)
  } finally {
    await device.close()
  }
})
