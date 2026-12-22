// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * That the `webkit-partitioned` project runs partitioned.
 *
 * `webkit-partitioned.ts` fails at import when what it patches has moved. It
 * does not notice when its look at the launch environment finds nothing, or
 * when WebKit stops honouring the option: the project then runs with the
 * `localStorage` every other WebKit project shares, and every suite in it
 * stays green.
 */
import { expect, test } from '@playwright/test'

import { DEMO_ORIGIN } from './devices-rig'
import { ID_ORIGIN } from './helpers'

const KEY = 'swarm-id-partition-check'

test('an identity iframe under the app reads nothing an identity page stored', async ({
  page,
  context,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== 'webkit-partitioned',
    'only the partitioned project keeps the two stores apart',
  )
  await page.goto(`${ID_ORIGIN}/`)
  await page.evaluate((key) => localStorage.setItem(key, 'stored'), KEY)

  const app = await context.newPage()
  await app.goto(`${DEMO_ORIGIN}/`)
  await app.evaluate(
    (src) =>
      new Promise<void>((resolve) => {
        const frame = document.createElement('iframe')
        frame.name = 'partition-check'
        frame.src = src
        frame.onload = () => resolve()
        document.body.append(frame)
      }),
    `${ID_ORIGIN}/proxy`,
  )
  const frame = app.frame({ name: 'partition-check' })

  expect(await frame?.evaluate((key) => localStorage.getItem(key), KEY)).toBeNull()
})
