// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
// Node's type stripping resolves no extensionless import.
import { isDeclaredCompatible, isMarkedBreaking, removedApi } from './api-breaks.ts'

const HEADER = '--- a/lib/api/swarm-id.api.md\n+++ b/lib/api/swarm-id.api.md\n'

describe('removedApi', () => {
  it('reports a removed and a changed line', () => {
    const diff = `${HEADER}@@ -3 +2,0 @@\n-    timeout?: number;\n@@ -9 +8 @@\n-export type A = string;\n+export type A = number;\n`
    assert.deepEqual(removedApi(diff), ['timeout?: number;', 'export type A = string;'])
  })

  it('passes added lines', () => {
    assert.deepEqual(removedApi(`${HEADER}@@ -2,0 +3 @@\n+    extra?: string;\n`), [])
  })

  it('passes comments, imports and blank lines', () => {
    const diff = `${HEADER}@@ -3,3 +2,0 @@\n-// @public (undocumented)\n-\n-import { Topic } from 'x';\n`
    assert.deepEqual(removedApi(diff), [])
  })

  it('reads a report with Windows line endings', () => {
    assert.deepEqual(removedApi(`${HEADER}@@ -3 +2,0 @@\n-    timeout?: number;\r\n`), [
      'timeout?: number;',
    ])
  })

  it('passes an empty diff', () => assert.deepEqual(removedApi(''), []))
})

describe('isMarkedBreaking', () => {
  for (const title of ['feat!: x', 'fix(lib)!: x']) {
    it(`accepts ${title}`, () => assert.equal(isMarkedBreaking(title), true))
  }
  for (const title of ['feat: x', 'fix(lib): x!', 'wow! feat: x', '']) {
    it(`refuses "${title}"`, () => assert.equal(isMarkedBreaking(title), false))
  }
})

describe('isDeclaredCompatible', () => {
  it('accepts a line with a reason', () => {
    assert.equal(isDeclaredCompatible('## Why\r\n\r\nAPI-compatible: optional parameter\r\n'), true)
  })
  for (const body of [
    '',
    'API-compatible:',
    'API-compatible:  \nnext',
    'is it API-compatible: no',
  ]) {
    it(`refuses ${JSON.stringify(body)}`, () => assert.equal(isDeclaredCompatible(body), false))
  }
})
