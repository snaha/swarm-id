// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

// What the API break check reads from a diff of the API report and from a pull request.
// Zero dependencies, run by Node's own type stripping.

const REMOVED = /^-(?!--)\s*(.+)$/
// Comments and imports of the report change without the API changing.
const NOT_API = /^(?:\/\/|import )/
const BREAKING_TITLE = /^[a-z]+(?:\([^)]*\))?!:/
const COMPATIBLE_LINE = /^API-compatible:[ \t]*\S/m

/** The lines of the API a `git diff` of its report removes, a changed line included. */
export function removedApi(diff: string): string[] {
  return diff
    .split(/\r?\n/)
    .map((line) => REMOVED.exec(line)?.[1])
    .filter((line) => line !== undefined)
    .filter((line) => !NOT_API.test(line))
}

/** Whether the title marks a breaking change, as release-please reads it. */
export function isMarkedBreaking(title: string): boolean {
  return BREAKING_TITLE.test(title)
}

/** Whether the description says why the change breaks nothing. */
export function isDeclaredCompatible(body: string): boolean {
  return COMPATIBLE_LINE.test(body)
}
