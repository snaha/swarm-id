// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

// Fails a pull request only on what it adds to the dependency audit: an advisory reported
// and not on `auditConfig.ignoreGhsas` in pnpm-workspace.yaml, or an entry there that
// nothing reports, which its base does not have as well. A pull request is judged by what
// it adds because the advisory database changes without a commit here: an advisory
// published or withdrawn upstream shows on the base too, and is the daily audit's
// (`audit-drift.yml`). Run locally against the branch it merges into:
//
//   node .github/scripts/check-audit-diff.ts origin/main
//
// The head is the working tree, or the second argument when one is given.

// Node's type stripping resolves no extensionless import.
import { type AuditState, introduced } from './dependency-audit.ts'
import { auditFilesAt, auditFilesInWorkingTree, auditStateOf } from './read-audit-state.ts'

const USAGE_EXIT = 2
const [baseRef, headRef] = process.argv.slice(2)
if (baseRef === undefined) {
  console.error('Usage: node .github/scripts/check-audit-diff.ts <base-ref> [<head-ref>]')
  process.exit(USAGE_EXIT)
}

const base = auditStateOf(auditFilesAt(baseRef))
const head = auditStateOf(headRef === undefined ? auditFilesInWorkingTree() : auditFilesAt(headRef))
const added = introduced(base, head)
const headName = headRef ?? 'the working tree'

function isEmpty(state: AuditState): boolean {
  return state.unaccepted.length === 0 && state.stale.length === 0
}

if (isEmpty(added)) {
  console.log(`The dependency audit of ${headName} adds nothing to ${baseRef}.`)
  if (!isEmpty(head)) {
    console.log(
      `On ${baseRef} as well, tracked by the daily audit (audit-drift.yml), not by this change:`,
    )
    for (const entry of head.unaccepted) {
      console.log(`  ${entry.id} ${entry.severity} ${entry.packageName}, reported and not accepted`)
    }
    for (const id of head.stale) console.log(`  ${id}, accepted and not reported`)
  }
  process.exit(0)
}

if (added.unaccepted.length > 0) {
  console.error(`Introduced by this change and not accepted (${added.unaccepted.length}):`)
  for (const entry of added.unaccepted) {
    console.error(
      `  ${entry.id} ${entry.severity} ${entry.packageName} (patched in ${entry.patchedVersions})`,
    )
    console.error(`    ${entry.url}`)
  }
  console.error(
    '\nOverride each to a fixed release under `overrides` in pnpm-workspace.yaml, or accept it under `auditConfig.ignoreGhsas` with the reason it does not reach what ships.',
  )
}
if (added.stale.length > 0) {
  if (added.unaccepted.length > 0) console.error('')
  console.error(
    `On auditConfig.ignoreGhsas after this change and not reported (${added.stale.length}):`,
  )
  for (const id of added.stale) console.error(`  ${id}`)
  console.error(
    '\nDelete each from `auditConfig.ignoreGhsas`: an entry nothing reports is fixed, withdrawn or misspelled.',
  )
}
process.exit(1)
