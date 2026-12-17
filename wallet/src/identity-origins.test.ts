// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest'

import { identityOrigins } from './identity-origins'

it('reads a list separated by spaces', () => {
  expect(identityOrigins('https://a.example https://b.example', false)).toEqual([
    'https://a.example',
    'https://b.example',
  ])
})

it('serves nobody from a build with none configured', () => {
  expect(identityOrigins(undefined, false)).toEqual([])
  expect(identityOrigins('', false)).toEqual([])
})

it('falls back to the local identity UI in dev only', () => {
  expect(identityOrigins(undefined, true)).toEqual(['http://localhost:5500'])
  expect(identityOrigins('https://a.example', true)).toEqual(['https://a.example'])
})
