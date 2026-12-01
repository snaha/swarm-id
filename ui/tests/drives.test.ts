// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * Drive (postage stamp) management on the Storage tab: add, rename, set
 * default, remove, the failed-purchase outcome, and an expired drive's reduced
 * set of actions.
 *
 * The bookkeeping cases buy for real against the local chain. What keeps them
 * about drives rather than about paying is that the postage signer is funded
 * out of band first (`fundPostageSigner`), so the operation is never short and
 * the payment screens never open. `payment-rail.test.ts` is where paying is the
 * subject.
 *
 * The exceptions are the cases about the route itself: the two failures, one per
 * method — an unreachable chain for the built-in engine, and the /dev mock's
 * error outcome for the widget, which settles on mainnet and can be reached
 * here no other way — and the two about choosing, which check that the question
 * is put whatever the owner address holds (#619) and that the seam's own screen
 * opens on the answer.
 */
import { expect, test } from '@playwright/test'

import {
  CHAIN_TEST_TIMEOUT_MS,
  DRIVE_SETTLE_TIMEOUT_MS,
  addDrive,
  chainReachable,
  chooseOption,
  completeCreateFlow,
  fundPostageSigner,
  seedLocalChain,
  seedNoChain,
} from './helpers'

// Buying through the built-in engine is a real on-chain purchase, and even the
// mocked one needs the chain to reach the payment screen, so this suite needs a
// chain either way.
const chainUp = await chainReachable()
test.skip(!chainUp, 'requires a local chain (pnpm dev:local)')

/**
 * Create an account, against whichever chain the caller seeds.
 *
 * The seeding is a parameter rather than a fixed `seedLocalChain` because
 * `addInitScript` calls stack: a hardcoded working endpoint would overwrite the
 * dead one seeded by the test that checks the "cannot reach the chain" case, so
 * that case would never be exercised.
 */
async function createLocalAccount(
  page: import('@playwright/test').Page,
  seedChain: (page: import('@playwright/test').Page) => Promise<void> = seedLocalChain,
) {
  await seedChain(page)
  await page.goto('/')
  await page.getByRole('link', { name: 'Get started' }).first().click()
  await completeCreateFlow(page)
  await page.getByRole('button', { name: 'Stay local for now' }).click()
  await expect(page).toHaveURL(/\/$/)
}

/** The stored drive state, read back through localStorage. */
function storedDrives(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const doc = JSON.parse(localStorage.getItem('swarm-id-accounts') ?? '{}') as {
      data?: {
        defaultPostageStampBatchID?: string
        postageStamps?: { batchID: string; name?: string; deletedAt?: number }[]
      }[]
    }
    const record = doc.data?.[0]
    return {
      default: record?.defaultPostageStampBatchID,
      live: (record?.postageStamps ?? [])
        .filter((stamp) => stamp.deletedAt === undefined)
        .map((stamp) => ({ batchID: stamp.batchID, name: stamp.name })),
    }
  })
}

/** Every stored drive's TTL snapshot, read back through localStorage. */
function storedTTLs(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const doc = JSON.parse(localStorage.getItem('swarm-id-accounts') ?? '{}') as {
      data?: { postageStamps?: { batchTTL?: number }[] }[]
    }
    return (doc.data?.[0]?.postageStamps ?? []).map((stamp) => stamp.batchTTL ?? 0)
  })
}

/** Ages every stored drive past its expiry (a TTL snapshot of zero seconds). */
async function expireStoredDrives(page: import('@playwright/test').Page) {
  await page.evaluate(() => {
    const doc = JSON.parse(localStorage.getItem('swarm-id-accounts') ?? '{}') as {
      data?: { postageStamps?: { batchTTL?: number }[] }[]
    }
    for (const stamp of doc.data?.[0]?.postageStamps ?? []) {
      stamp.batchTTL = 0
    }
    localStorage.setItem('swarm-id-accounts', JSON.stringify(doc))
  })
}

/** Re-keys every stored drive to one random signer, as a pasted key would; returns it. */
async function giveStoredDrivesTheirOwnSigner(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const key = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
      b.toString(16).padStart(2, '0'),
    ).join('')
    const doc = JSON.parse(localStorage.getItem('swarm-id-accounts') ?? '{}') as {
      data?: { postageStamps?: { signerKey?: string }[] }[]
    }
    for (const stamp of doc.data?.[0]?.postageStamps ?? []) {
      stamp.signerKey = key
    }
    localStorage.setItem('swarm-id-accounts', JSON.stringify(doc))
    return key
  })
}

test('drive management: add, rename, set default, remove', async ({ page }) => {
  test.setTimeout(CHAIN_TEST_TIMEOUT_MS)
  await createLocalAccount(page)

  // The first drive settles and becomes the account default.
  await fundPostageSigner(page)
  await addDrive(page)
  await expect(page.getByText(/^Drive [0-9a-f]{4}$/)).toBeVisible({
    timeout: DRIVE_SETTLE_TIMEOUT_MS,
  })
  await expect(page.getByRole('img', { name: 'Default drive' })).toBeVisible()
  // The kind icon says what the kind is for, on hover as on a screen reader (#902).
  const kindIcon = page.getByRole('img', { name: /^Regular drive/ })
  await expect(kindIcon).toHaveAccessibleName(
    'Regular drive: Stores data permanently, no overwrites',
  )
  await expect(kindIcon).toHaveAttribute(
    'title',
    'Regular drive: Stores data permanently, no overwrites',
  )

  // Rename it (the name input renders in the expanded card).
  await page.getByRole('button', { name: 'Expand drive' }).click()
  const nameInput = page.getByRole('textbox', { name: 'Drive name' })
  await nameInput.fill('Photos')
  await nameInput.press('Enter')
  await expect(page.getByText('Drive renamed')).toBeVisible()
  await page.getByRole('button', { name: 'Collapse drive' }).click()
  await expect(page.getByText('Photos', { exact: true })).toBeVisible()

  // A second drive; make IT the default via its actions menu. An EXPANDED
  // card renders its name as an input (hasText can't see input values), so
  // interactions anchor on the one card showing "Collapse drive".
  const expandedCard = page
    .locator('div.overflow-hidden.rounded-lg')
    .filter({ has: page.getByRole('button', { name: 'Collapse drive' }) })
  await fundPostageSigner(page)
  await addDrive(page)
  const newCard = page.locator('div.overflow-hidden.rounded-lg', {
    hasText: /Drive [0-9a-f]{4}/,
  })
  await expect(newCard).toBeVisible({ timeout: DRIVE_SETTLE_TIMEOUT_MS })
  await newCard.getByRole('button', { name: 'Expand drive' }).click()
  await expandedCard.getByRole('button', { name: 'Drive actions' }).click()
  // #837: the batch ID is one click away, and the explorer link carries it bare.
  const explorer = page.getByRole('menuitem', { name: 'View in batch explorer' })
  await expect(explorer).toHaveAttribute(
    'href',
    /^https:\/\/batch-explorer\.github\.io\/batch\/[0-9a-f]{64}$/,
  )
  await expect(explorer).toHaveAttribute('target', '_blank')
  await page.getByRole('menuitem', { name: 'Copy batch ID' }).click()
  await expect(page.getByText('Batch ID copied to clipboard')).toBeVisible()
  await expandedCard.getByRole('button', { name: 'Drive actions' }).click()
  // A default change copies nothing, so it waits for a typed confirmation (#958)
  const before = await storedDrives(page)
  await page.getByRole('menuitem', { name: 'Set as default' }).click()
  const confirmDialog = page.getByRole('dialog')
  await expect(confirmDialog.getByText('Nothing is copied to the new drive.')).toBeVisible()
  const confirmButton = confirmDialog.getByRole('button', { name: 'Set as default' })
  await expect(confirmButton).toBeDisabled()
  const phrase = confirmDialog.getByRole('textbox', { name: /to confirm/ })
  await phrase.fill('change defaul')
  await expect(confirmButton).toBeDisabled()
  expect((await storedDrives(page)).default).toBe(before.default)
  await phrase.fill('change default')
  await confirmButton.click()
  await expect(confirmDialog).not.toBeVisible()

  const afterDefault = await storedDrives(page)
  expect(afterDefault.live).toHaveLength(2)
  const photos = afterDefault.live.find((drive) => drive.name === 'Photos')
  expect(photos).toBeDefined()
  expect(afterDefault.default).not.toBe(photos?.batchID)

  // Remove the renamed (now non-default) drive — collapse the other card
  // first so the expanded-card anchor stays unique.
  await expandedCard.getByRole('button', { name: 'Collapse drive' }).click()
  const photosCard = page.locator('div.overflow-hidden.rounded-lg', { hasText: 'Photos' })
  await photosCard.getByRole('button', { name: 'Expand drive' }).click()
  await expandedCard.getByRole('button', { name: 'Drive actions' }).click()
  await page.getByRole('menuitem', { name: 'Remove' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Remove drive' }).click()

  await expect(page.getByText('Photos', { exact: true })).not.toBeVisible()
  const afterRemove = await storedDrives(page)
  expect(afterRemove.live).toHaveLength(1)
  expect(afterRemove.default).toBe(afterRemove.live[0].batchID)
})

// The funding seam is raised only when the owner address is short (#619), so the
// method chooser precedes the balance read: an account holding funds from an
// earlier attempt is still asked.
test('a funded account is still asked which payment method to use', async ({ page }) => {
  test.setTimeout(CHAIN_TEST_TIMEOUT_MS)
  await createLocalAccount(page)
  // Enough that `quoteFunding` comes back needing zero: the exact state that
  // used to skip the question.
  await fundPostageSigner(page)

  await page.getByRole('tab', { name: 'Storage' }).click()
  await page.getByRole('button', { name: 'Add drive' }).click()
  const dialog = page.getByRole('dialog')
  // Each drive type shows its icon on its option and, once chosen, in the trigger (#902).
  const kind = dialog.getByRole('combobox').first()
  await expect(kind.locator('svg.lucide-archive')).toBeVisible()
  await kind.click()
  await expect(
    page.getByRole('option', { name: 'Regular' }).locator('svg.lucide-archive'),
  ).toBeVisible()
  await expect(
    page.getByRole('option', { name: 'Scratch' }).locator('svg.lucide-refresh-cw'),
  ).toBeVisible()
  await page.keyboard.press('Escape')
  // Drive type, Storage, Size up to, lifespan unit.
  await chooseOption(dialog.getByRole('combobox').nth(2), { index: 1 })
  await dialog.getByRole('spinbutton').fill('30')
  await chooseOption(dialog.getByRole('combobox').nth(3), 'days')
  await page.getByRole('button', { name: 'Proceed' }).click()

  // Both routes on offer, and the purchase not yet started.
  await expect(dialog.getByRole('button', { name: /^Continue to / })).toBeVisible()
  // Escape closes the open list, not the dialog around it.
  await dialog.getByRole('combobox').first().click()
  await expect(page.getByRole('option').filter({ hasText: 'built in' })).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('option')).toHaveCount(0)
  await expect(dialog).toBeVisible()
  expect((await storedDrives(page)).live).toHaveLength(0)

  // And the engine still settles from the parked funds, with no pay screen.
  await chooseOption(dialog.getByRole('combobox').first(), 'built-in')
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await dialog.getByRole('button', { name: 'Done' }).click({ timeout: DRIVE_SETTLE_TIMEOUT_MS })
  expect((await storedDrives(page)).live).toHaveLength(1)
})

test('a purchase that cannot reach the chain surfaces the error and adds nothing', async ({
  page,
}) => {
  test.setTimeout(CHAIN_TEST_TIMEOUT_MS)
  // Point the app at a dead RPC: a real purchase has nothing to buy against,
  // and must say so rather than inventing a drive.
  await createLocalAccount(page, seedNoChain)

  await addDrive(page, { settle: false })

  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible({
    timeout: DRIVE_SETTLE_TIMEOUT_MS,
  })
  // The REASON has to reach the screen, not just a retry button — a bare
  // "Try again" tells the user nothing about which setting is wrong.
  await expect(page.getByText(/Gnosis RPC could not be reached/)).toBeVisible()
  // And no "View details" here: `jsonRpcCall` throws a plain Error whose
  // message is the whole story, so there is nothing behind the button. It used
  // to offer one and reveal a minified stack frame.
  await expect(page.getByRole('button', { name: 'View details' })).toHaveCount(0)
  const drives = await storedDrives(page)
  expect(drives.live).toHaveLength(0)
})

test('a failed mock purchase surfaces the error and adds nothing', async ({ page }) => {
  test.setTimeout(CHAIN_TEST_TIMEOUT_MS)
  // The dev-settings store reads the mock settings at app init (same-tab
  // localStorage writes fire no storage event) — plant them before any load.
  // Popup off, so the simulation settles in-page and needs no window.
  await page.addInitScript(() => {
    localStorage.setItem('dev-mock-stamp-enabled', 'true')
    localStorage.setItem('dev-mock-stamp-popup', 'false')
    localStorage.setItem('dev-mock-stamp-result', 'error')
  })
  await createLocalAccount(page)

  await addDrive(page, { settle: false, method: 'widget' })

  await expect(page.getByText('Mock error: Purchase failed')).toBeVisible({
    timeout: DRIVE_SETTLE_TIMEOUT_MS,
  })
  const drives = await storedDrives(page)
  expect(drives.live).toHaveLength(0)
})

// The chooser answering up front (#619) took the payment screens out of the buy
// flow's only e2e path, leaving the seam, `initialMethod` and the in-dialog
// widget fallback uncovered. This walks the whole built-in leg an unfunded
// account takes.
test('an unfunded built-in purchase opens the payment screens on the method already chosen', async ({
  page,
}) => {
  test.setTimeout(CHAIN_TEST_TIMEOUT_MS)
  // The /dev mock is what the widget fallback lands on at the end — mainnet is
  // reachable here no other way. Planted before any load: the dev-settings
  // store reads these at app init.
  await page.addInitScript(() => {
    localStorage.setItem('dev-mock-stamp-enabled', 'true')
    localStorage.setItem('dev-mock-stamp-popup', 'false')
    localStorage.setItem('dev-mock-stamp-result', 'error')
  })
  // Deliberately NOT funded: the owner address is short, so `runPurchase`
  // raises the funding seam and the payment screens open.
  await createLocalAccount(page)

  await addDrive(page, { settle: false })

  // The seam's own screen, opened on the engine the chooser was left on. It
  // used to flip back to the widget here, reading as the answer not landing.
  const method = page.getByRole('dialog').getByRole('combobox').first()
  await expect(method).toHaveAttribute('data-value', 'built-in', {
    timeout: DRIVE_SETTLE_TIMEOUT_MS,
  })

  // And the way out of a built-in leg that cannot price or pay: switch here,
  // and the purchase carries on through the widget rather than ending.
  await chooseOption(method, 'widget')
  await page.getByRole('button', { name: /^Continue to / }).click()

  await expect(page.getByText('Mock error: Purchase failed')).toBeVisible({
    timeout: DRIVE_SETTLE_TIMEOUT_MS,
  })
  expect((await storedDrives(page)).live).toHaveLength(0)
})

test('an expired drive offers no extend or resize, only removal', async ({ page }) => {
  test.setTimeout(CHAIN_TEST_TIMEOUT_MS)
  await createLocalAccount(page)
  await fundPostageSigner(page)
  await addDrive(page)
  await expect(page.getByText(/^Drive [0-9a-f]{4}$/)).toBeVisible({
    timeout: DRIVE_SETTLE_TIMEOUT_MS,
  })

  // While the drive lives, the expanded card offers both edits.
  await page.getByRole('button', { name: 'Expand drive' }).click()
  await expect(page.getByRole('button', { name: 'Increase size' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Extend lifespan' })).toBeVisible()

  // The site re-reads its drives from the chain once the load fold settles
  // (#903): a record aged to zero comes back with the chain's lifetime. CI runs
  // no Bee, so its 404 stands in for an account that has published nothing yet.
  await page.route('http://localhost:1633/**', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({ status: 404, json: { code: 404, message: 'Not Found' } })
      : route.abort('connectionrefused'),
  )
  await expireStoredDrives(page)
  await page.reload()
  await expect
    .poll(async () => (await storedTTLs(page))[0], { timeout: DRIVE_SETTLE_TIMEOUT_MS })
    .toBeGreaterThan(0)
  await page.getByRole('tab', { name: 'Storage' }).click()
  await expect(page.getByText('Drive expired')).toHaveCount(0)

  // Age it past expiry (#545): an expired batch can be neither topped up nor
  // diluted, so both edits go away and removal is all that is left. The batch
  // is still funded on the chain, so the chain is cut off first or the re-read
  // would put the lifetime back.
  await expireStoredDrives(page)
  await seedNoChain(page)
  await page.reload()
  await page.getByRole('tab', { name: 'Storage' }).click()
  await expect(page.getByText('Drive expired')).toBeVisible()

  await page.getByRole('button', { name: 'Expand drive' }).click()
  await expect(page.getByRole('textbox', { name: 'Drive name' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Increase size' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Extend lifespan' })).toHaveCount(0)

  await page.getByRole('button', { name: 'Drive actions' }).click()
  await expect(page.getByRole('menuitem', { name: 'Remove' })).toBeVisible()
  await page.keyboard.press('Escape')

  // A drive bought with the account shows no signer of its own; one attached
  // with a pasted signer key (stored per stamp) shows that key's card.
  await expect(page.getByText('Drive management')).toHaveCount(0)
  const foreignKey = await giveStoredDrivesTheirOwnSigner(page)
  await page.reload()
  await page.getByRole('tab', { name: 'Storage' }).click()
  await page.getByRole('button', { name: 'Expand drive' }).click()
  await expect(page.getByText('Drive management')).toBeVisible()
  await page.getByRole('button', { name: 'Show drive management keys' }).click()
  await expect(page.getByText('This drive was attached with its own signer key.')).toBeVisible()
  await page.getByRole('button', { name: 'Reveal postage batch signer private key' }).click()
  await expect(page.getByText(`0x${foreignKey}`)).toBeVisible()
})
