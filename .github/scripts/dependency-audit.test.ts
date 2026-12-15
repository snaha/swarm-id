// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
// Node's type stripping resolves no extensionless import.
import {
  type Advisory,
  type AuditState,
  acceptedAdvisories,
  auditState,
  discordMessage,
  introduced,
  reportedAdvisories,
  trackingIssueBody,
  trackingIssueUpdate,
  withoutAuditConfig,
} from './dependency-audit.ts'

const WORKSPACE = 'pnpm-workspace.yaml'
const ID_A = 'GHSA-aaaa-aaaa-aaaa'
const ID_B = 'GHSA-bbbb-bbbb-bbbb'
const ID_C = 'GHSA-cccc-cccc-cccc'
const ID_D = 'GHSA-dddd-dddd-dddd'

const BEFORE = ['packages:', '  - lib', '', 'overrides:', "  ws@^8: '8.22.1'", ''].join('\n')
const BLOCK = [
  'auditConfig:',
  '  ignoreGhsas:',
  `    # First group, mentions ${ID_D} in passing.`,
  `    - ${ID_B}`,
  `    - ${ID_A} # trailing comment`,
  '',
  '    # Second group.',
  `    - ${ID_C}`,
  '',
].join('\n')
const AFTER = ['minimumReleaseAge: 1440', ''].join('\n')

function workspaceWith(...lines: string[]): string {
  return ['auditConfig:', '  ignoreGhsas:', ...lines, ''].join('\n')
}

function advisory(id: string): Advisory {
  return {
    id,
    severity: 'high',
    packageName: 'some-package',
    title: `Title of ${id}`,
    url: `https://github.com/advisories/${id}`,
    patchedVersions: '>=1.0.1',
  }
}

function auditEntry(id: string, numericId: number): Record<string, unknown> {
  return {
    id: numericId,
    title: `Title of ${id}`,
    module_name: 'cross-spawn',
    vulnerable_versions: '>=7.0.0 <7.1.0',
    patched_versions: '>=7.1.0',
    severity: 'critical',
    cwe: 'CWE-78',
    github_advisory_id: id,
    url: `https://github.com/advisories/${id}`,
    findings: [{ version: '7.0.6', paths: ['. > cross-spawn@7.0.6'] }],
  }
}

function state(unaccepted: Advisory[], stale: string[]): AuditState {
  return { unaccepted, stale }
}

const CLEAN = state([], [])

describe('acceptedAdvisories', () => {
  it('lists the ids under ignoreGhsas across comment-separated groups', () => {
    assert.deepEqual(acceptedAdvisories(BEFORE + BLOCK + AFTER, WORKSPACE), [ID_A, ID_B, ID_C])
  })
  it('returns none without a block', () => {
    assert.deepEqual(acceptedAdvisories(BEFORE + AFTER, WORKSPACE), [])
  })
  it('does not count an id that appears only in a comment', () => {
    assert.equal(acceptedAdvisories(BLOCK, WORKSPACE).includes(ID_D), false)
  })
  it('stops at the next top-level key', () => {
    const text = BLOCK + ['catalog:', `  ${ID_D}: 1.0.0`, ''].join('\n')
    assert.deepEqual(acceptedAdvisories(text, WORKSPACE), [ID_A, ID_B, ID_C])
  })
  it('throws on a key other than ignoreGhsas, naming file and line', () => {
    const text = workspaceWith(`    - ${ID_A}`, '  ignoreCves:', '    - CVE-2026-0001')
    assert.throws(() => acceptedAdvisories(text, WORKSPACE), /pnpm-workspace\.yaml:4: .*ignoreCves/)
  })
  it('throws on a malformed entry', () => {
    assert.throws(
      () => acceptedAdvisories(workspaceWith('    - GHSA-aaaa-aaaa'), WORKSPACE),
      /pnpm-workspace\.yaml:3: .*GHSA-aaaa-aaaa/,
    )
  })
  it('throws on an inline list', () => {
    assert.throws(
      () => acceptedAdvisories(`auditConfig:\n  ignoreGhsas: [${ID_A}]\n`, WORKSPACE),
      /pnpm-workspace\.yaml:2: /,
    )
  })
})

describe('withoutAuditConfig', () => {
  it('removes the block and keeps the text before and after it unchanged', () => {
    assert.equal(withoutAuditConfig(BEFORE + BLOCK + AFTER), BEFORE + AFTER)
  })
  it('leaves a file without the block unchanged', () => {
    assert.equal(withoutAuditConfig(BEFORE + AFTER), BEFORE + AFTER)
  })
  it('returns a text with no accepted advisories', () => {
    assert.deepEqual(acceptedAdvisories(withoutAuditConfig(BEFORE + BLOCK + AFTER), WORKSPACE), [])
  })
})

describe('reportedAdvisories', () => {
  it('reads id, severity, package, title, url and patched versions', () => {
    const json = JSON.stringify({
      advisories: { '1250823': auditEntry(ID_A, 1250823) },
      metadata: {},
    })
    assert.deepEqual(reportedAdvisories(json), [
      {
        id: ID_A,
        severity: 'critical',
        packageName: 'cross-spawn',
        title: `Title of ${ID_A}`,
        url: `https://github.com/advisories/${ID_A}`,
        patchedVersions: '>=7.1.0',
      },
    ])
  })
  it('returns none for an empty advisories object', () => {
    assert.deepEqual(reportedAdvisories('{"advisories":{}}'), [])
  })
  it('counts two entries with one GHSA id once', () => {
    const json = JSON.stringify({
      advisories: { '2': auditEntry(ID_B, 2), '1': auditEntry(ID_A, 1), '3': auditEntry(ID_A, 3) },
    })
    assert.deepEqual(
      reportedAdvisories(json).map((entry) => entry.id),
      [ID_A, ID_B],
    )
  })
  it('throws on output that is not JSON', () => {
    assert.throws(() => reportedAdvisories('ERR_PNPM_AUDIT_BAD_RESPONSE'), /not JSON/)
  })
  it('throws when advisories is missing', () => {
    assert.throws(() => reportedAdvisories('{"error":{"code":"E500"}}'), /advisories/)
  })
  it('throws on an advisory without a GHSA id', () => {
    const entry = { ...auditEntry(ID_A, 1), github_advisory_id: undefined }
    assert.throws(() => reportedAdvisories(JSON.stringify({ advisories: { '1': entry } })), /GHSA/)
  })
})

describe('auditState', () => {
  it('splits unaccepted from stale', () => {
    const reported = [advisory(ID_B), advisory(ID_A)]
    assert.deepEqual(auditState(reported, [ID_C, ID_A]), state([advisory(ID_B)], [ID_C]))
  })
  it('is clean when the reported and the accepted ids are the same set', () => {
    assert.deepEqual(auditState([advisory(ID_A), advisory(ID_B)], [ID_B, ID_A]), CLEAN)
  })
})

describe('introduced', () => {
  it('does not count an advisory unaccepted on both sides', () => {
    assert.deepEqual(introduced(state([advisory(ID_A)], []), state([advisory(ID_A)], [])), CLEAN)
  })
  it('counts an advisory only the head reports', () => {
    const head = auditState([advisory(ID_A)], [])
    const base = auditState([], [])
    assert.deepEqual(introduced(base, head), state([advisory(ID_A)], []))
  })
  it('counts an advisory the base accepts and the head does not', () => {
    const base = auditState([advisory(ID_A)], [ID_A])
    const head = auditState([advisory(ID_A)], [])
    assert.deepEqual(introduced(base, head), state([advisory(ID_A)], []))
  })
  it('does not count a stale entry on both sides', () => {
    assert.deepEqual(introduced(state([], [ID_C]), state([], [ID_C])), CLEAN)
  })
  it('counts a stale entry only the head has', () => {
    assert.deepEqual(introduced(state([], [ID_C]), state([], [ID_C, ID_D])), state([], [ID_D]))
  })
})

describe('trackingIssueBody', () => {
  it('escapes a pipe in a table cell', () => {
    const body = trackingIssueBody(state([{ ...advisory(ID_A), title: 'a | b' }], []))
    assert.match(body, /a \\\| b/)
  })
  it('omits the section of an empty list', () => {
    const body = trackingIssueBody(state([], [ID_C]))
    assert.doesNotMatch(body, /Reported and not accepted/)
    assert.match(body, /Accepted and not reported/)
  })
})

describe('trackingIssueUpdate', () => {
  const dirty = state(
    [{ ...advisory(ID_A), severity: 'critical', packageName: 'cross-spawn' }],
    [ID_C],
  )

  it('does nothing when clean and no issue is open', () => {
    assert.deepEqual(trackingIssueUpdate(CLEAN, undefined), { action: 'none' })
  })
  it('closes the open issue when clean', () => {
    const update = trackingIssueUpdate(CLEAN, trackingIssueBody(dirty))
    assert.equal(update.action, 'close')
    if (update.action === 'close') assert.match(update.comment, /pnpm audit/)
  })
  it('creates an issue listing the advisory and the stale entry when none is open', () => {
    const update = trackingIssueUpdate(dirty, undefined)
    assert.equal(update.action, 'create')
    if (update.action !== 'create') return
    assert.equal(update.body, trackingIssueBody(dirty))
    assert.match(
      update.body,
      new RegExp(`\\[${ID_A}\\]\\(https://github.com/advisories/${ID_A}\\)`),
    )
    assert.match(update.body, /cross-spawn/)
    assert.match(update.body, new RegExp(ID_C))
    assert.ok(update.body.startsWith(`<!-- dependency-audit unaccepted=${ID_A} stale=${ID_C} -->`))
  })
  it('does nothing when the open issue says the same', () => {
    assert.deepEqual(trackingIssueUpdate(dirty, trackingIssueBody(dirty)), { action: 'none' })
  })
  it('does nothing when the open issue differs only in line endings', () => {
    const stored = trackingIssueBody(dirty).trimEnd().replaceAll('\n', '\r\n')
    assert.deepEqual(trackingIssueUpdate(dirty, stored), { action: 'none' })
  })
  it('rewrites the body without a comment when only the details of a listed advisory change', () => {
    const patched = state([{ ...dirty.unaccepted[0], patchedVersions: '>=7.0.7' }], dirty.stale)
    assert.deepEqual(trackingIssueUpdate(patched, trackingIssueBody(dirty)), {
      action: 'refresh',
      body: trackingIssueBody(patched),
    })
  })
  it('updates the open issue with a comment naming what is new and what is gone', () => {
    const before = state([advisory(ID_B)], [ID_D])
    const update = trackingIssueUpdate(dirty, trackingIssueBody(before))
    assert.equal(update.action, 'update')
    if (update.action !== 'update') return
    assert.equal(update.body, trackingIssueBody(dirty))
    assert.match(
      update.comment,
      new RegExp(`Newly reported: .*${ID_A}\`? \\(critical, cross-spawn\\)`),
    )
    assert.match(update.comment, new RegExp(`Gone from the report: .*${ID_B}`))
    assert.match(update.comment, new RegExp(`Newly stale: .*${ID_C}`))
    assert.match(update.comment, new RegExp(`Gone from the stale list: .*${ID_D}`))
  })
  it('counts everything as new against a body without a marker', () => {
    const update = trackingIssueUpdate(dirty, 'Written by hand.')
    assert.equal(update.action, 'update')
    if (update.action !== 'update') return
    assert.match(update.comment, new RegExp(`Newly reported: .*${ID_A}`))
    assert.match(update.comment, new RegExp(`Newly stale: .*${ID_C}`))
    assert.doesNotMatch(update.comment, /Gone from/)
  })
})

describe('discordMessage', () => {
  const ISSUE_URL = 'https://github.com/snaha/swarm-id/issues/1'
  const CONTENT_LIMIT = 2000
  const dirty = state([advisory(ID_A)], [ID_C])

  it('is none when the issue does not change', () => {
    assert.equal(discordMessage(CLEAN, { action: 'none' }, ISSUE_URL), undefined)
  })
  it('is none when only the details in the issue change', () => {
    const patched = state([{ ...advisory(ID_A), patchedVersions: '>=2.0.0' }], [ID_C])
    const update = trackingIssueUpdate(patched, trackingIssueBody(dirty))
    assert.equal(update.action, 'refresh')
    assert.equal(discordMessage(patched, update, ISSUE_URL), undefined)
  })
  it('links a new issue and names what it lists', () => {
    const message = discordMessage(dirty, trackingIssueUpdate(dirty, undefined), ISSUE_URL) ?? ''
    assert.ok(message.includes(ISSUE_URL))
    assert.match(message, new RegExp(`Newly reported: .*${ID_A}. \\(high, some-package\\)`))
    assert.match(message, new RegExp(`Newly stale: .*${ID_C}`))
  })
  it('carries the comment of an update and of a close', () => {
    for (const [next, before] of [
      [dirty, state([advisory(ID_B)], [])],
      [CLEAN, dirty],
    ]) {
      const update = trackingIssueUpdate(next, trackingIssueBody(before))
      assert.ok(update.action === 'update' || update.action === 'close')
      assert.ok(discordMessage(next, update, ISSUE_URL)?.endsWith(update.comment))
    }
  })
  it('cuts a long list to what Discord takes and keeps the link', () => {
    const many = state(
      Array.from({ length: 100 }, () => advisory(ID_A)),
      [],
    )
    const message = discordMessage(many, trackingIssueUpdate(many, undefined), ISSUE_URL) ?? ''
    assert.equal(message.length, CONTENT_LIMIT)
    assert.ok(message.includes(ISSUE_URL))
  })
})
