// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { type Page, expect, test } from '@playwright/test'

import {
  CHAIN_TEST_TIMEOUT_MS,
  CONNECTED_TIMEOUT_MS,
  DRIVE_FUNDING,
  DRIVE_SETTLE_TIMEOUT_MS,
  PASSWORD,
  addDrive,
  buyDriveInDialog,
  chainReachable,
  chooseOption,
  completeCreateFlow,
  fundPostageSigner,
  goToApp,
  openConnectPopup,
  requestFromDemo,
  seedLocalChain,
} from './helpers'

// This suite buys through the built-in engine, which is a real on-chain
// purchase — the /dev mock stands in for the widget method alone, and
// nothing here chooses it — so it needs a chain.
const chainUp = await chainReachable()
test.skip(!chainUp, 'requires a local chain (pnpm dev:local)')

const DEMO_URL = 'http://localhost:3500'
const APP_NAME = 'Swarm ID Demo'

/** The drives the demo's app entry holds, read from the identity UI's store. */
function grantOf(page: Page) {
  return page.evaluate((appUrl) => {
    const doc = JSON.parse(localStorage.getItem('swarm-id-accounts') ?? '{}') as {
      data?: { connectedApps?: { appUrl: string; drives?: string[] | 'all' }[] }[]
    }
    return doc.data
      ?.flatMap((account) => account.connectedApps ?? [])
      .find((app) => app.appUrl === appUrl)?.drives
  }, DEMO_URL)
}

/** The demo's app entry's choice on the app's own storage. */
function appStorageOf(page: Page) {
  return page.evaluate((appUrl) => {
    const doc = JSON.parse(localStorage.getItem('swarm-id-accounts') ?? '{}') as {
      data?: { connectedApps?: { appUrl: string; appStorage?: boolean }[] }[]
    }
    return doc.data
      ?.flatMap((account) => account.connectedApps ?? [])
      .find((app) => app.appUrl === appUrl)?.appStorage
  }, DEMO_URL)
}

/** Asserts the shared done view's drive pitch (the no-drive branch). */
async function expectDrivePitch(page: Page) {
  await expect(page.getByText('Your Swarm ID is ready!')).toBeVisible()
  await expect(page.getByText('Want the full experience?')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Set up a drive' })).toBeVisible()
}

test('create flow ends on the done page with the drive pitch', async ({ page }) => {
  await seedLocalChain(page)
  await page.goto('/')
  // A first visit lands on the product page; "Get started" opts into the
  // account chooser (/?signin).
  await page.getByRole('link', { name: 'Get started' }).first().click()
  await completeCreateFlow(page)

  await expect(page).toHaveURL(/\/account\/new\/done$/)
  await expect(page.getByText('Account created successfully!')).toBeVisible()
  await expectDrivePitch(page)
  await expect(page.getByRole('button', { name: 'Stay local for now' })).toBeVisible()

  await page.getByRole('button', { name: 'Stay local for now' }).click()
  await expect(page).toHaveURL(/\/$/)
})

test('a connect that asks for nothing confirms, with no picker', async ({ page }) => {
  test.setTimeout(CHAIN_TEST_TIMEOUT_MS)
  // Account created standalone with exactly one drive, never connected.
  await seedLocalChain(page)
  await page.goto('/')
  await page.getByRole('link', { name: 'Get started' }).first().click()
  await completeCreateFlow(page)
  await page.getByRole('button', { name: 'Stay local for now' }).click()
  await expect(page).toHaveURL(/\/$/)
  await fundPostageSigner(page)
  await addDrive(page)
  await expect(page.getByText(/^Drive [0-9a-f]{4}$/)).toBeVisible({
    timeout: DRIVE_SETTLE_TIMEOUT_MS,
  })

  // The demo asks for no drive: the plain confirmation, after the unlock's
  // verification toast (#1009).
  await page.goto(DEMO_URL)
  const popup = await openConnectPopup(page)
  await expect(popup.getByText('Previously used with this app')).not.toBeVisible()
  await popup.getByRole('button', { name: /0x[0-9a-fA-F]{4}/ }).click()
  await popup.getByRole('textbox', { name: 'Account password' }).fill(PASSWORD)
  await popup.getByRole('button', { name: 'Confirm' }).click()

  await expect(popup.getByText('Security verification successful')).toBeVisible()
  await expect(popup.getByText(`Your Swarm ID is now connected to ${APP_NAME}!`)).toBeVisible()
  await expect(popup.getByRole('combobox')).toHaveCount(0)
  await goToApp(popup)
})

test('connect flow shows the done screen variants and closes the popup', async ({ page }) => {
  test.setTimeout(CHAIN_TEST_TIMEOUT_MS)
  await page.goto(DEMO_URL)

  // Fresh profile: create the account inside the connect popup. No drives yet,
  // and the demo asks for none: the plain confirmation, with no drive pitch
  // (#1009).
  let popup = await openConnectPopup(page)
  await completeCreateFlow(popup)

  await expect(popup).toHaveURL(/\/connect\/done$/)
  await expect(popup.getByText(`Your Swarm ID is now connected to ${APP_NAME}!`)).toBeVisible()
  await expect(popup.getByText('Want the full experience?')).not.toBeVisible()

  await goToApp(popup)

  // The demo picked up the session — the sidebar shows the account.
  const accountButton = page.getByRole('button', { name: /0x|[0-9a-f]{6}\.\.\./ }).first()
  await expect(accountButton).toBeVisible({ timeout: CONNECTED_TIMEOUT_MS })

  // Give the account a drive. Funded out of band first, so the purchase finds
  // the owner address already stocked and no payment screen opens.
  await seedLocalChain(page)
  await page.goto('/')
  await fundPostageSigner(page)
  await addDrive(page)
  // Drive cards are labelled "Drive <4 hex chars>" (batch-ID-derived name).
  await expect(page.getByText(/^Drive [0-9a-f]{4}$/)).toBeVisible({
    timeout: DRIVE_SETTLE_TIMEOUT_MS,
  })

  // Disconnect and reconnect: the lapsed connection lists the account under
  // "Previously used with this app" — with NO "Signed out" badge, since the
  // account is still signed in (#445). The demo asks for no drive, so the done
  // screen is the plain confirmation.
  await page.goto(DEMO_URL)
  await accountButton.click()
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click()

  popup = await openConnectPopup(page)
  await expect(popup.getByText('Previously used with this app')).toBeVisible()
  await expect(popup.getByText('Signed out')).not.toBeVisible()
  await popup.getByRole('button', { name: /0x[0-9a-fA-F]{4}/ }).click()
  await popup.getByRole('textbox', { name: 'Account password' }).fill(PASSWORD)
  await popup.getByRole('button', { name: 'Confirm' }).click()

  await expect(popup.getByText(`Your Swarm ID is now connected to ${APP_NAME}!`)).toBeVisible()
  await expect(popup.getByRole('combobox')).toHaveCount(0)
  await goToApp(popup)

  // REMOVING the app from the account (Apps tab → Remove) revokes the
  // association entirely — unlike a disconnect, the account must no longer
  // list under "Previously used with this app" (the removal leaves a revoked
  // tombstone in the record for sync, which must not resurrect it).
  await seedLocalChain(page)
  await page.goto('/')
  await page.getByRole('tab', { name: 'Apps' }).click()
  await page.getByRole('button', { name: APP_NAME }).click()
  await page.getByRole('button', { name: 'Revoke access' }).click()

  // A second drive: a first connect again, and still no question about which
  // drive, since the app asks for none (#1009).
  await fundPostageSigner(page)
  await addDrive(page)
  await expect(page.getByText(/^Drive [0-9a-f]{4}$/)).toHaveCount(2, {
    timeout: DRIVE_SETTLE_TIMEOUT_MS,
  })

  await page.goto(DEMO_URL)
  popup = await openConnectPopup(page)
  await expect(popup.getByRole('button', { name: /0x[0-9a-fA-F]{4}/ })).toBeVisible()
  await expect(popup.getByText('Previously used with this app')).not.toBeVisible()
  await popup.getByRole('button', { name: /0x[0-9a-fA-F]{4}/ }).click()
  await popup.getByRole('textbox', { name: 'Account password' }).fill(PASSWORD)
  await popup.getByRole('button', { name: 'Confirm' }).click()

  await expect(popup.getByText(`Your Swarm ID is now connected to ${APP_NAME}!`)).toBeVisible()
  await expect(popup.getByRole('combobox')).toHaveCount(0)
  await goToApp(popup)

  await seedLocalChain(page)
  await page.goto('/')
  // No grant of its own: the app tracks the account default.
  expect(await grantOf(page)).toBeUndefined()

  // Storage warnings (#437): mark one drive full → the home page shows the
  // attention alert (any tab), and its link jumps to Storage.
  await page.evaluate(() => {
    const doc = JSON.parse(localStorage.getItem('swarm-id-accounts') ?? '{}') as {
      data?: { postageStamps?: { utilization: number }[] }[]
    }
    const stamps = doc.data?.[0]?.postageStamps
    if (stamps?.[0]) stamps[0].utilization = 1
    localStorage.setItem('swarm-id-accounts', JSON.stringify(doc))
  })
  await page.reload()
  await expect(page.getByText('1 drive needs attention.')).toBeVisible()
  await page.getByRole('button', { name: 'Check your storage' }).click()
  await expect(page.getByText('Your drives')).toBeVisible()

  // The connect chooser shows the destructive drive action on the account row
  // instead of any badge, labelled with the drive's state — never "storage",
  // which reads as a browser-storage permission step here (#768). The drive
  // was filled, not aged, so it is the "full" wording.
  // (Disconnect first — with a live session the demo has no Connect button.)
  await page.goto(DEMO_URL)
  await accountButton.click()
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click()
  popup = await openConnectPopup(page)
  const checkDrive = popup.getByRole('button', { name: 'Drive full' })
  await expect(checkDrive).toBeVisible()
  // Press near the top edge: a pressed-state transform that shifts the button
  // out from under the pointer would swallow this click (regression guard).
  // Storage opens in a NEW window; the connect popup keeps its request.
  const storagePagePromise = popup.waitForEvent('popup')
  await checkDrive.click({ position: { x: 20, y: 4 } })
  const storagePage = await storagePagePromise
  await expect(storagePage.getByText('Your drives')).toBeVisible()
  await expect(storagePage.getByText('1 drive needs attention.')).toBeVisible()
  await expect(popup.getByText(`Connect to ${APP_NAME}`)).toBeVisible()
})

// Step 5 of #862: the app asks for drives, the done page shows a row per
// requested drive, and "Go to app" commits the grant with the handshake.
test('a drive request renders a row per drive and grants what was picked', async ({ page }) => {
  test.setTimeout(CHAIN_TEST_TIMEOUT_MS * 2)
  // Account with one regular drive, never connected.
  await seedLocalChain(page)
  await page.goto('/')
  await page.getByRole('link', { name: 'Get started' }).first().click()
  await completeCreateFlow(page)
  await page.getByRole('button', { name: 'Stay local for now' }).click()
  await expect(page).toHaveURL(/\/$/)
  await fundPostageSigner(page)
  await addDrive(page)
  await expect(page.getByText(/^Drive [0-9a-f]{4}$/)).toBeVisible({
    timeout: DRIVE_SETTLE_TIMEOUT_MS,
  })

  // The demo asks for a drive and a scratch drive.
  await page.goto(DEMO_URL)
  await page.evaluate(() => localStorage.setItem('swarm-id-demo-drive-request', 'regular-scratch'))
  await page.reload()
  let popup = await openConnectPopup(page)
  await popup.getByRole('button', { name: /0x[0-9a-fA-F]{4}/ }).click()
  await popup.getByRole('textbox', { name: 'Account password' }).fill(PASSWORD)
  await popup.getByRole('button', { name: 'Confirm' }).click()
  // The regular row starts on the account default. The account has no
  // scratch drive, so that row offers to set one up — and, like every row,
  // does not hold the button (#1009).
  await expect(popup.getByText(`Almost there! ${APP_NAME} needs the following`)).toBeVisible()
  await expect(popup.getByText('Used to store your contact list')).toBeVisible()
  await expect(popup.getByRole('combobox')).toHaveAttribute('data-value', /^[0-9a-f]{64}$/)
  await expect(popup.getByRole('button', { name: 'Set up a drive' })).toBeVisible()
  await expect(popup.getByRole('button', { name: 'Go to app' })).toBeEnabled()
  await goToApp(popup)
  const accountButton = page.getByRole('button', { name: /0x|[0-9a-f]{6}\.\.\./ }).first()
  await expect(accountButton).toBeVisible({ timeout: CONNECTED_TIMEOUT_MS })
  await page.goto('/')
  expect(await grantOf(page)).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)])

  // "All drives" is one checkbox. A reconnect only adds to what the app holds
  // (#1092): left unticked, the box keeps the drive it has rather than
  // granting nothing.
  const reconnect = async () => {
    await page.goto(DEMO_URL)
    await accountButton.click()
    await page.getByRole('button', { name: 'Disconnect', exact: true }).click()
    await page.evaluate(() => localStorage.setItem('swarm-id-demo-drive-request', 'all'))
    await page.reload()
    const reopened = await openConnectPopup(page)
    await reopened.getByRole('button', { name: /0x[0-9a-fA-F]{4}/ }).click()
    await reopened.getByRole('textbox', { name: 'Account password' }).fill(PASSWORD)
    await reopened.getByRole('button', { name: 'Confirm' }).click()
    await expect(reopened.getByText('Grant this app full drive access')).toBeVisible()
    await expect(reopened.getByText(`${APP_NAME} keeps the drives it has.`)).toBeVisible()
    await expect(reopened.getByRole('button', { name: 'Go to app' })).toBeEnabled()
    return reopened
  }
  const granted = await grantOf(page)
  popup = await reconnect()
  await expect(popup.getByRole('checkbox')).not.toBeChecked()
  await goToApp(popup)
  await expect(accountButton).toBeVisible({ timeout: CONNECTED_TIMEOUT_MS })
  await page.goto('/')
  expect(await grantOf(page)).toEqual(granted)

  // Ticked, it widens the grant to every drive.
  popup = await reconnect()
  await popup.getByRole('checkbox').check()
  await goToApp(popup)
  await expect(accountButton).toBeVisible({ timeout: CONNECTED_TIMEOUT_MS })
  await page.goto('/')
  expect(await grantOf(page)).toBe('all')

  // Held, it shows ticked and cannot be unticked here: that is the app page's.
  popup = await reconnect()
  await expect(popup.getByRole('checkbox')).toBeChecked()
  await expect(popup.getByRole('checkbox')).toBeDisabled()
  await goToApp(popup)
  await expect(accountButton).toBeVisible({ timeout: CONNECTED_TIMEOUT_MS })
  await page.goto('/')
  expect(await grantOf(page)).toBe('all')
})

// #1009, "Subsidised storage": an app with storage of its own offers it in place
// of the regular drive, on by default for an account with no drive to use instead.
test("the app's own storage stands in for the regular drive", async ({ page }) => {
  await page.goto(DEMO_URL)
  await page.evaluate(() => {
    localStorage.setItem('swarm-id-demo-drive-request', 'regular-scratch')
    localStorage.setItem('swarm-id-demo-subsidised-gateway', 'true')
  })
  await page.reload()
  const popup = await openConnectPopup(page)
  await completeCreateFlow(popup)

  // No drive of the user's: the app's storage is on, the regular row is not
  // shown, and the user is told who pays and offered a drive of their own.
  const appStorage = popup.getByRole('switch', { name: 'Use storage provided by this app' })
  await expect(appStorage).toHaveAttribute('aria-checked', 'true')
  await expect(popup.getByText(`${APP_NAME} pays for your storage.`)).toBeVisible()
  await expect(popup.getByText('Use your own drive')).toHaveCount(0)
  // The scratch row is not the app's to stand in for.
  await expect(popup.getByText('Scratch drive', { exact: true })).toBeVisible()

  // Off: the regular row is back, as the alternative.
  await appStorage.click()
  await expect(popup.getByText('Use your own drive')).toBeVisible()
  await expect(popup.getByText(`${APP_NAME} pays for your storage.`)).toHaveCount(0)
  await appStorage.click()

  await goToApp(popup)
  await expect(page.getByRole('button', { name: /0x|[0-9a-f]{6}\.\.\./ }).first()).toBeVisible({
    timeout: CONNECTED_TIMEOUT_MS,
  })
  // On the app's storage, no drive of the user's is granted, and the choice
  // is recorded.
  await page.goto('/')
  expect(await grantOf(page)).toEqual([])
  expect(await appStorageOf(page)).toBe(true)

  // Turned off, "off" is recorded too, so the proxy does not fall back to
  // the app's gateway for want of a stamp (#1108).
  const accountButton = page.getByRole('button', { name: /0x|[0-9a-f]{6}\.\.\./ }).first()
  const reconnect = async () => {
    await page.goto(DEMO_URL)
    await accountButton.click()
    await page.getByRole('button', { name: 'Disconnect', exact: true }).click()
    const reopened = await openConnectPopup(page)
    await reopened.getByRole('button', { name: /0x[0-9a-fA-F]{4}/ }).click()
    await reopened.getByRole('textbox', { name: 'Account password' }).fill(PASSWORD)
    await reopened.getByRole('button', { name: 'Confirm' }).click()
    return reopened
  }
  let again = await reconnect()
  const switchAgain = again.getByRole('switch', { name: 'Use storage provided by this app' })
  await expect(switchAgain).toHaveAttribute('aria-checked', 'true')
  await switchAgain.click()
  await goToApp(again)
  await expect(accountButton).toBeVisible({ timeout: CONNECTED_TIMEOUT_MS })
  await page.goto('/')
  expect(await appStorageOf(page)).toBe(false)

  // A reconnect keeps that choice, though the account still has no drive.
  again = await reconnect()
  await expect(
    again.getByRole('switch', { name: 'Use storage provided by this app' }),
  ).toHaveAttribute('aria-checked', 'false')
})

// The switch stands in for every regular row, though the app listed a scratch
// drive first, and each row keeps its own description when there are several.
test("the app's storage switch covers several regular rows after a scratch row", async ({
  page,
}) => {
  await page.goto(DEMO_URL)
  await page.evaluate(() => {
    localStorage.setItem('swarm-id-demo-drive-request', 'scratch-two-regular')
    localStorage.setItem('swarm-id-demo-subsidised-gateway', 'true')
  })
  await page.reload()
  const popup = await openConnectPopup(page)
  await completeCreateFlow(popup)

  const appStorage = popup.getByRole('switch', { name: 'Use storage provided by this app' })
  await expect(appStorage).toHaveAttribute('aria-checked', 'true')
  await expect(popup.getByText('Drives', { exact: true })).toBeVisible()
  await expect(popup.getByText('Used to store your notes')).toHaveCount(0)
  await expect(popup.getByText('Scratch drive', { exact: true })).toBeVisible()

  // The box's "Set up a drive" sets up a regular drive, not the scratch drive
  // the app listed first.
  await popup
    .getByText(`${APP_NAME} pays for your storage.`)
    .locator('..')
    .locator('..')
    .getByRole('button', { name: 'Set up a drive' })
    .click()
  await expect(popup.getByRole('dialog', { name: 'Add drive', exact: true })).toBeVisible()
  await popup.keyboard.press('Escape')
  await expect(popup.getByRole('dialog')).toHaveCount(0)
  await expect(appStorage).toHaveAttribute('aria-checked', 'true')

  await appStorage.click()
  await expect(popup.getByText('Used to store your notes')).toBeVisible()
  await expect(popup.getByText('Used to store your photos')).toBeVisible()
  await expect(popup.getByText('Use your own drive')).toHaveCount(0)
})

// #879: a row waits on a drive, and the drive is created in another tab of the
// identity UI rather than through the popup's own dialog.
test('a drive created in another tab fills the row waiting for it', async ({ page }) => {
  test.setTimeout(CHAIN_TEST_TIMEOUT_MS * 2)
  await seedLocalChain(page.context())
  await page.goto('/')
  await page.getByRole('link', { name: 'Get started' }).first().click()
  await completeCreateFlow(page)
  await page.getByRole('button', { name: 'Stay local for now' }).click()
  await expect(page).toHaveURL(/\/$/)
  // Two purchases: the regular drive now, the scratch drive from the other tab.
  await fundPostageSigner(page, { bzzPlur: 2n * DRIVE_FUNDING.bzzPlur })
  await addDrive(page)
  await expect(page.getByText(/^Drive [0-9a-f]{4}$/)).toBeVisible({
    timeout: DRIVE_SETTLE_TIMEOUT_MS,
  })

  // The demo asks for a drive and a scratch drive; the account has no scratch
  // drive, so the popup offers to set one up.
  await page.goto(DEMO_URL)
  await page.evaluate(() => localStorage.setItem('swarm-id-demo-drive-request', 'regular-scratch'))
  await page.reload()
  const popup = await openConnectPopup(page)
  await popup.getByRole('button', { name: /0x[0-9a-fA-F]{4}/ }).click()
  await popup.getByRole('textbox', { name: 'Account password' }).fill(PASSWORD)
  await popup.getByRole('button', { name: 'Confirm' }).click()
  await expect(popup.getByRole('button', { name: 'Set up a drive' })).toBeVisible()

  // Meanwhile the Storage tab, in a tab of its own, adds the scratch drive.
  const storageTab = await page.context().newPage()
  await storageTab.goto('/')
  await addDrive(storageTab, { kind: 'scratch' })
  await expect(storageTab.getByText(/^Drive [0-9a-f]{4}$/)).toHaveCount(2, {
    timeout: DRIVE_SETTLE_TIMEOUT_MS,
  })

  // The waiting row took it, with nothing clicked in the popup.
  await expect(popup.getByRole('combobox').nth(1)).toHaveAttribute('data-value', /^[0-9a-f]{64}$/)
  await goToApp(popup)
  await expect(page.getByRole('button', { name: /0x|[0-9a-f]{6}\.\.\./ }).first()).toBeVisible({
    timeout: CONNECTED_TIMEOUT_MS,
  })
  await storageTab.reload()
  const grant = await grantOf(storageTab)
  expect(grant).toEqual([
    expect.stringMatching(/^[0-9a-f]{64}$/),
    expect.stringMatching(/^[0-9a-f]{64}$/),
  ])
})

// The Add drive dialog's drive belongs to the row it was opened for: the
// refill that picks up another tab's drive must not hand it to a different
// row first, granting one batch twice (#893).
test("a drive added from a row's dialog fills that row only", async ({ page }) => {
  test.setTimeout(CHAIN_TEST_TIMEOUT_MS * 2)
  await seedLocalChain(page.context())
  await page.goto('/')
  await page.getByRole('link', { name: 'Get started' }).first().click()
  await completeCreateFlow(page)
  await page.getByRole('button', { name: 'Stay local for now' }).click()
  await expect(page).toHaveURL(/\/$/)
  await fundPostageSigner(page)

  // The demo asks for two drives of one kind; the account has none.
  await page.goto(DEMO_URL)
  await page.evaluate(() => localStorage.setItem('swarm-id-demo-drive-request', 'two-regular'))
  await page.reload()
  const popup = await openConnectPopup(page)
  await popup.getByRole('button', { name: /0x[0-9a-fA-F]{4}/ }).click()
  await popup.getByRole('textbox', { name: 'Account password' }).fill(PASSWORD)
  await popup.getByRole('button', { name: 'Confirm' }).click()
  const addButtons = popup.getByRole('button', { name: 'Set up a drive' })
  await expect(addButtons).toHaveCount(2)

  // Buy from the second row.
  await addButtons.nth(1).click()
  await buyDriveInDialog(popup.getByRole('dialog'))

  // The second row holds it; the first still waits on a drive of its own.
  await expect(addButtons).toHaveCount(1)
  await expect(popup.getByRole('combobox')).toHaveCount(1)
  await expect(popup.getByRole('combobox')).toHaveAttribute('data-value', /^[0-9a-f]{64}$/)
})

// Step 6 (#711): an app asks for more drives after connecting, and the user
// edits what an app holds from the Apps tab.
test('an app asks for a scratch drive later, and the Apps tab edits what it holds', async ({
  page,
}) => {
  test.setTimeout(CHAIN_TEST_TIMEOUT_MS * 3)
  await seedLocalChain(page)
  await page.goto('/')
  await page.getByRole('link', { name: 'Get started' }).first().click()
  await completeCreateFlow(page)
  await page.getByRole('button', { name: 'Stay local for now' }).click()
  await expect(page).toHaveURL(/\/$/)
  // Two drives: a regular one the app tracks as the default, and a scratch
  // one for it to ask for — two purchases out of this slot's 3 BZZ float.
  await fundPostageSigner(page, { bzzPlur: 2n * DRIVE_FUNDING.bzzPlur })
  await addDrive(page)
  await expect(page.getByText(/^Drive [0-9a-f]{4}$/)).toBeVisible({
    timeout: DRIVE_SETTLE_TIMEOUT_MS,
  })
  await addDrive(page, { kind: 'scratch' })
  await expect(page.getByText(/^Drive [0-9a-f]{4}$/)).toHaveCount(2, {
    timeout: DRIVE_SETTLE_TIMEOUT_MS,
  })

  // Connect with no request: the app tracks the account default.
  await page.goto(DEMO_URL)
  let popup = await openConnectPopup(page)
  await popup.getByRole('button', { name: /0x[0-9a-fA-F]{4}/ }).click()
  await popup.getByRole('textbox', { name: 'Account password' }).fill(PASSWORD)
  await popup.getByRole('button', { name: 'Confirm' }).click()
  await goToApp(popup)
  const accountButton = page.getByRole('button', { name: /0x|[0-9a-f]{6}\.\.\./ }).first()
  await expect(accountButton).toBeVisible({ timeout: CONNECTED_TIMEOUT_MS })

  // The app asks for a scratch drive. The page shows only that, empty, and
  // saving with nothing chosen grants nothing — no unlock on the way.
  const request = async () => {
    const popup = await requestFromDemo(page, DEMO_URL, ['A scratch drive'])
    await expect(popup.getByText(`Permissions for ${APP_NAME}`)).toBeVisible()
    await expect(popup.getByText('Scratch drive', { exact: true })).toBeVisible()
    await expect(popup.getByRole('combobox')).toHaveAttribute('data-value', '')
    return popup
  }
  const save = async (popup: Page) => {
    await popup
      .getByRole('button', { name: 'Save and continue' })
      .click()
      .catch(() => undefined)
    await expect.poll(() => popup.isClosed()).toBe(true)
  }
  await save(await request())
  await page.goto('/')
  expect(await grantOf(page)).toBeUndefined()

  // Asked again, the user picks the scratch drive: it is added to the grant,
  // behind the default the app was tracking, which becomes explicit.
  await page.goto(DEMO_URL)
  popup = await request()
  await chooseOption(popup.getByRole('combobox'), { index: 1 })
  await expect(popup.getByRole('combobox')).toHaveAttribute('data-value', /^[0-9a-f]{64}$/)
  await save(popup)
  await page.goto('/')
  const granted = await grantOf(page)
  expect(granted).toEqual([
    expect.stringMatching(/^[0-9a-f]{64}$/),
    expect.stringMatching(/^[0-9a-f]{64}$/),
  ])

  // The app's own page under Apps shows everything the app holds: a row
  // per granted drive, applied as changed. The scratch drive set to None is
  // taken away.
  await page.getByRole('tab', { name: 'Apps' }).click()
  await page.getByRole('button', { name: APP_NAME }).click()
  // Two drive rows; the third combobox is "Keep app connected for".
  await expect(page.getByRole('combobox')).toHaveCount(3)
  await expect(page.getByText('Scratch drive', { exact: true })).toBeVisible()
  // Taking a drive away is confirmed by typing a phrase (#925); until then
  // the grant stands. Cancel puts the row back on the drive it had.
  const scratchRow = page.getByRole('combobox').nth(1)
  const confirmDialog = page.getByRole('dialog')
  await chooseOption(scratchRow, '')
  await confirmDialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(confirmDialog).toBeHidden()
  await expect(scratchRow).toHaveAttribute('data-value', (granted as string[])[1])
  expect(await grantOf(page)).toEqual(granted)
  await chooseOption(scratchRow, '')
  await expect(confirmDialog.getByText('Nothing is copied or moved.')).toBeVisible()
  await expect(confirmDialog.getByText(/cannot give it back from here/)).toBeVisible()
  const confirmButton = confirmDialog.getByRole('button', { name: 'Change drives' })
  await expect(confirmButton).toBeDisabled()
  expect(await grantOf(page)).toEqual(granted)
  await confirmDialog.getByRole('textbox', { name: /to confirm/ }).fill('change drives')
  await confirmButton.click()
  await expect(page.getByText('Permissions saved')).toBeVisible()
  expect(await grantOf(page)).toEqual([(granted as string[])[0]])

  // Granted every drive, then unticked: that takes the scratch drive away
  // and leaves the default, so it is confirmed too. Cancel ticks it again.
  await page.goto(DEMO_URL)
  await accountButton.click()
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click()
  await page.evaluate(() => localStorage.setItem('swarm-id-demo-drive-request', 'all'))
  await page.reload()
  popup = await openConnectPopup(page)
  await popup.getByRole('button', { name: /0x[0-9a-fA-F]{4}/ }).click()
  await popup.getByRole('textbox', { name: 'Account password' }).fill(PASSWORD)
  await popup.getByRole('button', { name: 'Confirm' }).click()
  await popup.getByRole('checkbox').check()
  await goToApp(popup)
  await expect(accountButton).toBeVisible({ timeout: CONNECTED_TIMEOUT_MS })
  await page.goto('/')
  expect(await grantOf(page)).toBe('all')
  await page.getByRole('tab', { name: 'Apps' }).click()
  await page.getByRole('button', { name: APP_NAME }).click()
  const fullAccess = page.getByRole('checkbox', { name: /full drive access/ })
  await fullAccess.uncheck()
  await expect(confirmDialog.getByText('Nothing is copied or moved.')).toBeVisible()
  await confirmDialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(confirmDialog).toBeHidden()
  await expect(fullAccess).toBeChecked()
  expect(await grantOf(page)).toBe('all')
  await fullAccess.uncheck()
  await confirmDialog.getByRole('textbox', { name: /to confirm/ }).fill('change drives')
  await confirmDialog.getByRole('button', { name: 'Change drives' }).click()
  await expect(fullAccess).toBeHidden()
  expect(await grantOf(page)).toBeUndefined()
})
