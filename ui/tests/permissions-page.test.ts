// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { expect, test } from '@playwright/test'

import {
  PASSWORD,
  chooseOption,
  completeCreateFlow,
  goToApp,
  openConnectPopup,
  requestFromDemo,
  seedNoChain,
} from './helpers'

// The permissions page grants with no unlock (#711), so it refuses to render
// inside another site's frame: a framed "Save permissions" is a clickjacking
// target. Chain-free: the refusal comes before any account is looked up.
const PERMISSIONS_URL =
  'http://localhost:5500/permissions#origin=https%3A%2F%2Fapp.example&permissions=%7B%7D'

test('the permissions page refuses to render inside a frame', async ({ page }) => {
  await page.setContent(`<iframe src="${PERMISSIONS_URL}" width="600" height="600"></iframe>`)

  const framed = page.frameLocator('iframe')
  await expect(framed.getByText('This page cannot be shown inside another site.')).toBeVisible()
  await expect(framed.getByRole('button', { name: 'Save permissions' })).toHaveCount(0)
})

// The Apps tab's app page grants on the spot too (#885), and is deep-linkable
// as `/#apps/<origin>`, so the home route refuses the same way.
test('the home page refuses to render inside a frame', async ({ page }) => {
  await page.setContent(
    '<iframe src="http://localhost:5500/#apps" width="600" height="600"></iframe>',
  )

  const framed = page.frameLocator('iframe')
  await expect(framed.getByText('This page cannot be shown inside another site.')).toBeVisible()
  await expect(framed.getByRole('tab', { name: 'Apps' })).toHaveCount(0)
})

// The connect popup grants drives on approval, so it refuses the same way
// (#896). Chain-free, like the one above.
test('the connect page refuses to render inside a frame', async ({ page }) => {
  await page.setContent(
    '<iframe src="http://localhost:5500/connect#origin=https%3A%2F%2Fapp.example" width="600" height="600"></iframe>',
  )

  const framed = page.frameLocator('iframe')
  await expect(framed.getByText('This page cannot be shown inside another site.')).toBeVisible()
  await expect(framed.getByText('Missing connection request')).toHaveCount(0)
})

// The done page commits the connection on "Go to app". Unguarded, a frame
// with nothing pending is sent to `/`, so the URL pins the refusal on this page.
test('the connect done page refuses to render inside a frame', async ({ page }) => {
  await page.setContent(
    '<iframe src="http://localhost:5500/connect/done" width="600" height="600"></iframe>',
  )

  const framed = page.frameLocator('iframe')
  await expect(framed.getByText('This page cannot be shown inside another site.')).toBeVisible()
  expect(new URL(page.frames()[1].url()).pathname).toBe('/connect/done')
})

test('the permissions page renders at top level', async ({ page }) => {
  await page.goto(PERMISSIONS_URL)

  await expect(page.getByText('Permissions for https://app.example')).toBeVisible()
  await expect(page.getByText('This account is not on this device.')).toBeVisible()
})

// #885: the sharing switches. Off until turned on for the app (#998), on the
// Permissions page or its page in Swarm ID, asked for with `requestPermissions()`.
// Chain-free: no drive is involved, and a local account connects without one.
const DEMO_URL = 'http://localhost:3500'
const APP_NAME = 'Swarm ID Demo'

test('the sharing switches gate the key, are asked for, and are pinned per app', async ({
  page,
}) => {
  test.setTimeout(120_000)
  await seedNoChain(page)
  await page.goto('/?signin')
  await expect(page.getByRole('link', { name: 'Create a new account' })).toBeVisible({
    timeout: 15000,
  })
  await completeCreateFlow(page)
  await page.getByRole('button', { name: 'Stay local for now' }).click()
  await expect(page).toHaveURL(/\/$/)

  // The Apps tab has the session length alone: no account-wide switches.
  await page.getByRole('tab', { name: 'Apps' }).click()
  await expect(page.getByRole('combobox', { name: /Keep apps connected for/ })).toHaveCount(1)
  await expect(page.getByRole('switch')).toHaveCount(0)

  // The app connects with every switch off: no sharing key, and a request offered.
  await page.goto(DEMO_URL)
  const popup = await openConnectPopup(page)
  await popup.getByRole('button', { name: /0x[0-9a-fA-F]{4}/ }).click()
  await popup.getByRole('textbox', { name: 'Account password' }).fill(PASSWORD)
  await popup.getByRole('button', { name: 'Confirm' }).click()
  await goToApp(popup)
  const accountButton = page.getByRole('button', { name: /0x|[0-9a-f]{6}\.\.\./ }).first()
  await expect(accountButton).toBeVisible({ timeout: 10000 })
  await page.goto(`${DEMO_URL}/account`)
  await expect(page.getByText('Sharing key withheld')).toBeVisible()
  await expect(page.getByText('Sharing Key', { exact: true })).toHaveCount(0)

  // The app asks, from the demo's Permissions page: the popup shows that one
  // switch, off; turning it on pins it.
  await page.goto(`${DEMO_URL}/permissions`)
  await expect(page.getByText('Read: off', { exact: true })).toBeVisible()
  await page.getByRole('checkbox', { name: 'Cross-app data: Read', exact: true }).last().click()
  const popupPromise = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Request permissions' }).click()
  const permissions = await popupPromise
  await expect(permissions.getByText(`Permissions for ${APP_NAME}`)).toBeVisible()
  await expect(permissions.getByRole('combobox')).toHaveCount(0)
  const asked = permissions.getByRole('switch', { name: 'Cross-app data: Read' })
  await expect(asked).toHaveAttribute('aria-checked', 'false')
  await expect(permissions.getByRole('switch', { name: 'Cross-app data: Write' })).toHaveCount(0)
  await asked.click()
  await permissions
    .getByRole('button', { name: 'Save permissions' })
    .click()
    .catch(() => undefined)
  await expect.poll(() => permissions.isClosed()).toBe(true)

  // The live session sees it: the key is back. Write access was not asked,
  // so it is not granted along, whatever the account default says.
  await expect(page.getByText('Read: on', { exact: true })).toBeVisible({ timeout: 15000 })
  await expect(page.getByText('Write: off', { exact: true })).toBeVisible()
  await page.goto(`${DEMO_URL}/account`)
  await expect(page.getByText('Sharing Key', { exact: true })).toBeVisible()

  // Pinned apart from the account default: badged on the Apps tab, and the
  // app's own page (#998) resets every pin at once, leaving the app following
  // the account again.
  await page.goto('/')
  await page.getByRole('tab', { name: 'Apps' }).click()
  await expect(page.getByText('Custom permissions')).toBeVisible()
  await page.getByRole('button', { name: APP_NAME }).click()
  await expect(page).toHaveURL(/#apps\/http%3A%2F%2Flocalhost%3A3500$/)
  const read = page.getByRole('switch', { name: 'Cross-app data: Read' })
  const write = page.getByRole('switch', { name: 'Cross-app data: Write' })
  const reset = page.getByRole('button', { name: 'Reset permissions' })
  await expect(read).toHaveAttribute('aria-checked', 'true')
  // Write access was pinned off along with it: the app holds what the popup
  // showed, not the account default underneath.
  await expect(write).toHaveAttribute('aria-checked', 'false')
  await reset.click()
  await expect(read).toHaveAttribute('aria-checked', 'false')
  await expect(write).toHaveCount(0)
  await expect(reset).toBeDisabled()
  // Turning data sharing on here grants it alone, as the popup does: write
  // access was hidden, so it is pinned off, not left to the account's "on".
  await read.click()
  await expect(write).toHaveAttribute('aria-checked', 'false')
  await expect(reset).toBeEnabled()
  await reset.click()
  await expect(read).toHaveAttribute('aria-checked', 'false')
  await page.getByRole('button', { name: 'Back to apps' }).click()
  await expect(page.getByText('Custom permissions')).toHaveCount(0)
  await expect(page).toHaveURL(/#apps$/)

  // The app's own session length counts as custom too, until reset. Its
  // first option follows the account default.
  await page.getByRole('button', { name: APP_NAME }).click()
  const duration = page.getByRole('combobox', { name: 'Keep app connected for' })
  await expect(duration).toHaveAttribute('data-value', 'default')
  await expect(duration).toHaveText('30 days (default)')
  await chooseOption(duration, '7')
  await page.getByRole('button', { name: 'Back to apps' }).click()
  await expect(page.getByText('Custom permissions')).toBeVisible()
  await page.getByRole('button', { name: APP_NAME }).click()
  await chooseOption(duration, 'default')
  await page.getByRole('button', { name: 'Back to apps' }).click()
  await expect(page.getByText('Custom permissions')).toHaveCount(0)

  // Disconnect from the app's page: the row says so, and the page offers
  // Revoke access alone.
  await page.getByRole('button', { name: APP_NAME }).click()
  await page.getByRole('button', { name: 'Disconnect' }).click()
  await expect(page.getByRole('button', { name: 'Disconnect' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Back to apps' }).click()
  await expect(page.getByText('Disconnected')).toBeVisible()
})

// A switch asked for at connect that is not already on is put on the connect
// screen beside the drives; turned on there, it is pinned with the connection.
test('a switch requested at connect is asked on the connect screen', async ({ page }) => {
  test.setTimeout(120_000)
  await seedNoChain(page)
  await page.addInitScript(() => {
    localStorage.setItem(
      'swarm-id-demo-sharing-request',
      JSON.stringify({ dataSharing: true, writeAccess: true }),
    )
  })
  await page.goto('/?signin')
  await expect(page.getByRole('link', { name: 'Create a new account' })).toBeVisible({
    timeout: 15000,
  })
  await completeCreateFlow(page)
  await page.getByRole('button', { name: 'Stay local for now' }).click()
  await expect(page).toHaveURL(/\/$/)

  await page.goto(DEMO_URL)
  const popup = await openConnectPopup(page)
  await popup.getByRole('button', { name: /0x[0-9a-fA-F]{4}/ }).click()
  await popup.getByRole('textbox', { name: 'Account password' }).fill(PASSWORD)
  await popup.getByRole('button', { name: 'Confirm' }).click()
  await expect(popup.getByText(`Almost there! ${APP_NAME} needs the following`)).toBeVisible()
  // Both switches start off for a new app, so both are asked; write access is
  // there from the start but only enabled once data sharing is on.
  const asked = popup.getByRole('switch', { name: 'Cross-app data: Read' })
  const write = popup.getByRole('switch', { name: 'Cross-app data: Write' })
  await expect(asked).toHaveAttribute('aria-checked', 'false')
  await expect(write).toBeDisabled()
  await asked.click()
  await expect(write).toBeEnabled()
  await write.click()
  await expect(write).toHaveAttribute('aria-checked', 'true')
  // Turning data sharing off takes write access with it; on again, it is asked afresh.
  await asked.click()
  await expect(write).toBeDisabled()
  await expect(write).toHaveAttribute('aria-checked', 'false')
  await asked.click()
  await write.click()
  await goToApp(popup)

  // Granted with the connection: the app has its key, nothing left to ask.
  const accountButton = page.getByRole('button', { name: /0x|[0-9a-f]{6}\.\.\./ }).first()
  await expect(accountButton).toBeVisible({ timeout: 10000 })
  await page.goto(`${DEMO_URL}/permissions`)
  await expect(page.getByText('Read: on', { exact: true })).toBeVisible()
  await expect(page.getByText('Write: on', { exact: true })).toBeVisible()
  await page.goto(`${DEMO_URL}/account`)
  await expect(page.getByText('Sharing Key', { exact: true })).toBeVisible()
})

// #889, #746: the two Privacy switches, asked for by the app, each on its own,
// and shown again on the app's page in Swarm ID.
test('the Privacy switches are asked for one by one and shown on the app page', async ({
  page,
}) => {
  test.setTimeout(120_000)
  await seedNoChain(page)
  await page.goto('/?signin')
  await expect(page.getByRole('link', { name: 'Create a new account' })).toBeVisible({
    timeout: 15000,
  })
  await completeCreateFlow(page)
  await page.getByRole('button', { name: 'Stay local for now' }).click()
  await expect(page).toHaveURL(/\/$/)

  await page.goto(DEMO_URL)
  const connect = await openConnectPopup(page)
  await connect.getByRole('button', { name: /0x[0-9a-fA-F]{4}/ }).click()
  await connect.getByRole('textbox', { name: 'Account password' }).fill(PASSWORD)
  await connect.getByRole('button', { name: 'Confirm' }).click()
  await goToApp(connect)
  await expect(page.getByRole('button', { name: /0x|[0-9a-f]{6}\.\.\./ }).first()).toBeVisible({
    timeout: 10000,
  })

  const VIEW = 'View public keys and batch IDs'
  const ACCESS = 'Access derived private keys'
  const popup = await requestFromDemo(page, DEMO_URL, [`Privacy: ${VIEW}`, `Privacy: ${ACCESS}`])
  await expect(popup.getByText('Privacy', { exact: true })).toBeVisible()
  const view = popup.getByRole('switch', { name: `Privacy: ${VIEW}` })
  const access = popup.getByRole('switch', { name: `Privacy: ${ACCESS}` })
  await expect(view).toHaveAttribute('aria-checked', 'false')
  await expect(access).toHaveAttribute('aria-checked', 'false')
  // Each stands alone: turning one on leaves the other as it is.
  await view.click()
  await expect(access).toBeEnabled()
  await expect(access).toHaveAttribute('aria-checked', 'false')
  await popup
    .getByRole('button', { name: 'Save permissions' })
    .click()
    .catch(() => undefined)
  await expect.poll(() => popup.isClosed()).toBe(true)
  await expect(page.getByText(`${VIEW}: on`, { exact: true })).toBeVisible({ timeout: 15000 })
  await expect(page.getByText(`${ACCESS}: off`, { exact: true })).toBeVisible()

  // The app's page shows both under Privacy, and Reset turns them off.
  await page.goto('/')
  await page.getByRole('tab', { name: 'Apps' }).click()
  await expect(page.getByText('Custom permissions')).toBeVisible()
  await page.getByRole('button', { name: APP_NAME }).click()
  const pageView = page.getByRole('switch', { name: `Privacy: ${VIEW}` })
  const pageAccess = page.getByRole('switch', { name: `Privacy: ${ACCESS}` })
  await expect(pageView).toHaveAttribute('aria-checked', 'true')
  await expect(pageAccess).toHaveAttribute('aria-checked', 'false')
  await page.getByRole('button', { name: 'Reset permissions' }).click()
  await expect(pageView).toHaveAttribute('aria-checked', 'false')
})
