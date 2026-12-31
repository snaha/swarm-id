// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

// Fails a pull request that removes or changes a line of the API report of
// `@snaha/swarm-id` and does not say so: with a `!` in its title, from which
// release-please writes the changelog, or with a line `API-compatible: <reason>`
// in its description. PR_TITLE and PR_BODY carry the two. Run locally:
//
//   PR_TITLE='feat(lib): …' node .github/scripts/check-api-breaks.ts origin/main
//
// A new required option breaks an app too, and only adds a line: that one is
// left to the review of the report.

import { execFileSync } from 'node:child_process'
// Node's type stripping resolves no extensionless import.
import { isDeclaredCompatible, isMarkedBreaking, removedApi } from './api-breaks.ts'

const USAGE_EXIT = 2
const REPORT = 'lib/api/swarm-id.api.md'
const [baseRef] = process.argv.slice(2)
if (baseRef === undefined) {
  console.error('Usage: node .github/scripts/check-api-breaks.ts <base-ref>')
  process.exit(USAGE_EXIT)
}

const DIFF = ['diff', '--no-ext-diff', '--no-color', '--minimal', '--unified=0']
const removed = removedApi(
  execFileSync('git', [...DIFF, baseRef, '--', REPORT], { encoding: 'utf8' }),
)

if (removed.length === 0) {
  console.log(`Nothing is removed from or changed in ${REPORT}.`)
  process.exit(0)
}

const details = removed.map((line) => `  ${line}`).join('\n')
if (isMarkedBreaking(process.env.PR_TITLE ?? '')) {
  console.log(`Marked as a breaking change:\n${details}`)
} else if (isDeclaredCompatible(process.env.PR_BODY ?? '')) {
  console.log(`Declared compatible in the description:\n${details}`)
} else {
  console.error(`Removed from or changed in the public API (${removed.length}):\n${details}`)
  console.error(
    '\nIf this can break an app, put a `!` in the title: `feat(lib)!: …`. If it cannot, add a line `API-compatible: <reason>` to the description.',
  )
  process.exit(1)
}
