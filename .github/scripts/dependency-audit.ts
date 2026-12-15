// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

// What the dependency audit compares: the advisories `pnpm audit` reports against the
// ones `auditConfig.ignoreGhsas` in pnpm-workspace.yaml accepts, and the tracking issue
// that reports the difference on `main`. Pure: the git, pnpm and gh calls live in the
// CLIs. Zero dependencies, run by Node's own type stripping.

export type Advisory = {
  id: string
  severity: string
  packageName: string
  title: string
  url: string
  patchedVersions: string
}

/** Reported and not accepted; accepted and not reported. */
export type AuditState = { unaccepted: Advisory[]; stale: string[] }

export type IssueUpdate =
  | { action: 'none' }
  | { action: 'create'; body: string }
  | { action: 'update'; body: string; comment: string }
  // The same advisories with other details, such as a fix now released: no comment.
  | { action: 'refresh'; body: string }
  | { action: 'close'; comment: string }

export const TRACKING_ISSUE_TITLE = 'Dependency audit: advisories to review'

const GHSA_ID = /^GHSA(?:-[a-z0-9]{4}){3}$/
const BLOCK_START = /^auditConfig:\s*$/
// The block runs to the next line that is neither indented nor a comment; blank lines stay in.
const TOP_LEVEL = /^[^ #\r\n]/
const BLANK = /^\s*$/
const COMMENT = /^\s*#/
const LIST_KEY = /^ {2}ignoreGhsas:\s*(?:#.*)?$/
const ENTRY = /^ {4}- (GHSA(?:-[a-z0-9]{4}){3})\s*(?:\s#.*)?$/
const MARKER = /^<!-- dependency-audit unaccepted=(\S*) stale=(\S*) -->$/m
const MARKER_SEPARATOR = ','
// How much of unreadable `pnpm audit` output an error quotes.
const OUTPUT_EXCERPT_LENGTH = 200
// Discord refuses a message with longer content.
const DISCORD_CONTENT_LIMIT = 2000

/** Each line with its own terminator, so joining them gives back the text byte for byte. */
function linesOf(text: string): string[] {
  return text.split(/(?<=\n)/)
}

function withoutTerminator(line: string): string {
  return line.replace(/\r?\n$/, '')
}

/** The `auditConfig:` line and the lines of its block, as indices into `lines`. */
function blockRange(lines: string[]): { start: number; end: number } | undefined {
  const start = lines.findIndex((line) => /^auditConfig:/.test(withoutTerminator(line)))
  if (start === -1) return undefined
  let end = start + 1
  while (end < lines.length && !TOP_LEVEL.test(withoutTerminator(lines[end]))) end++
  return { start, end }
}

/**
 * The GHSA ids listed under `ignoreGhsas` in the top-level `auditConfig:` block, sorted and
 * unique. A line in the block that is not blank, a comment, the `ignoreGhsas:` key or one
 * `- GHSA-…` entry throws, so an entry is never skipped unseen.
 */
export function acceptedAdvisories(workspaceYaml: string, file: string): string[] {
  const lines = linesOf(workspaceYaml)
  const range = blockRange(lines)
  if (range === undefined) return []
  const fail = (index: number): never => {
    throw new Error(
      `${file}:${index + 1}: cannot read auditConfig line "${withoutTerminator(lines[index])}"`,
    )
  }
  if (!BLOCK_START.test(withoutTerminator(lines[range.start]))) fail(range.start)
  const accepted = new Set<string>()
  let inList = false
  for (let index = range.start + 1; index < range.end; index++) {
    const line = withoutTerminator(lines[index])
    if (BLANK.test(line) || COMMENT.test(line)) continue
    if (LIST_KEY.test(line) && !inList) {
      inList = true
      continue
    }
    const entry = ENTRY.exec(line)
    if (!entry || !inList) fail(index)
    else accepted.add(entry[1])
  }
  return [...accepted].sort()
}

/** The same text without the `auditConfig:` block; everything around it byte for byte. */
export function withoutAuditConfig(workspaceYaml: string): string {
  const lines = linesOf(workspaceYaml)
  const range = blockRange(lines)
  if (range === undefined) return workspaceYaml
  return [...lines.slice(0, range.start), ...lines.slice(range.end)].join('')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function byId(left: Advisory, right: Advisory): number {
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

/**
 * The advisories in `pnpm audit --json` output, one per GHSA id, sorted by id. Output that
 * carries no `advisories` object throws: a registry error never reads as "nothing reported".
 */
export function reportedAdvisories(auditJson: string): Advisory[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(auditJson)
  } catch {
    throw new Error(`pnpm audit output is not JSON: ${auditJson.slice(0, OUTPUT_EXCERPT_LENGTH)}`)
  }
  if (!isRecord(parsed) || !isRecord(parsed.advisories)) {
    throw new Error(
      `pnpm audit output has no advisories object: ${auditJson.slice(0, OUTPUT_EXCERPT_LENGTH)}`,
    )
  }
  const advisories = new Map<string, Advisory>()
  for (const [key, entry] of Object.entries(parsed.advisories)) {
    const id = isRecord(entry) ? entry.github_advisory_id : undefined
    if (!isRecord(entry) || typeof id !== 'string' || !GHSA_ID.test(id)) {
      throw new Error(`pnpm audit advisory ${key} has no well-formed GHSA id`)
    }
    if (advisories.has(id)) continue
    advisories.set(id, {
      id,
      severity: text(entry.severity),
      packageName: text(entry.module_name),
      title: text(entry.title),
      url: text(entry.url),
      patchedVersions: text(entry.patched_versions),
    })
  }
  return [...advisories.values()].sort(byId)
}

export function auditState(reported: Advisory[], accepted: string[]): AuditState {
  const acceptedIds = new Set(accepted)
  const reportedIds = new Set(reported.map((entry) => entry.id))
  return {
    unaccepted: reported.filter((entry) => !acceptedIds.has(entry.id)).sort(byId),
    stale: [...acceptedIds].filter((id) => !reportedIds.has(id)).sort(),
  }
}

/**
 * What the head has and the base does not. An advisory published upstream is unaccepted on
 * both sides, and an entry whose advisory upstream withdrew is stale on both: neither counts.
 */
export function introduced(base: AuditState, head: AuditState): AuditState {
  const baseUnaccepted = new Set(base.unaccepted.map((entry) => entry.id))
  const baseStale = new Set(base.stale)
  return {
    unaccepted: head.unaccepted.filter((entry) => !baseUnaccepted.has(entry.id)),
    stale: head.stale.filter((id) => !baseStale.has(id)),
  }
}

function isClean(state: AuditState): boolean {
  return state.unaccepted.length === 0 && state.stale.length === 0
}

function cell(value: string): string {
  return value.replaceAll('|', '\\|')
}

function marker(state: AuditState): string {
  const unaccepted = state.unaccepted.map((entry) => entry.id).join(MARKER_SEPARATOR)
  return `<!-- dependency-audit unaccepted=${unaccepted} stale=${state.stale.join(MARKER_SEPARATOR)} -->`
}

/** The tracking issue's body: a pure function of the state, so an unchanged state keeps it. */
export function trackingIssueBody(state: AuditState): string {
  const sections = [
    marker(state),
    '`pnpm audit` on `main` differs from `auditConfig.ignoreGhsas` in `pnpm-workspace.yaml`. Nothing waits on this except the next release (`audit.yml`).',
  ]
  if (state.unaccepted.length > 0) {
    sections.push(
      '## Reported and not accepted',
      [
        '| Advisory | Severity | Package | Patched in |',
        '| --- | --- | --- | --- |',
        ...state.unaccepted.map(
          (entry) =>
            `| [${entry.id}](${entry.url}) ${cell(entry.title)} | ${cell(entry.severity)} | ${cell(entry.packageName)} | ${cell(entry.patchedVersions)} |`,
        ),
      ].join('\n'),
      'Override each to a fixed release under `overrides`, or accept it under `auditConfig.ignoreGhsas` with the reason it does not reach what ships.',
    )
  }
  if (state.stale.length > 0) {
    sections.push(
      '## Accepted and not reported',
      state.stale.map((id) => `- \`${id}\``).join('\n'),
      'Delete each from `auditConfig.ignoreGhsas`.',
    )
  }
  sections.push(
    '`audit-drift.yml` rewrites this text and closes the issue. Put notes in a comment.',
  )
  return `${sections.join('\n\n')}\n`
}

/** The two id sets an issue body's marker carries; none without a readable marker. */
function markedIds(body: string): { unaccepted: string[]; stale: string[] } {
  const found = MARKER.exec(body)
  const ids = (list: string | undefined) =>
    (list ?? '').split(MARKER_SEPARATOR).filter((id) => id !== '')
  return found ? { unaccepted: ids(found[1]), stale: ids(found[2]) } : { unaccepted: [], stale: [] }
}

function sameIds(left: string[], right: string[]): boolean {
  const sorted = (ids: string[]) => [...new Set(ids)].sort().join(MARKER_SEPARATOR)
  return sorted(left) === sorted(right)
}

/** GitHub may hand a body back with other line endings and no final newline. */
function sameText(left: string, right: string): boolean {
  const normalized = (body: string) => body.replaceAll('\r\n', '\n').trim()
  return normalized(left) === normalized(right)
}

function changeComment(state: AuditState, marked: { unaccepted: string[]; stale: string[] }) {
  const reportedIds = state.unaccepted.map((entry) => entry.id)
  const newlyReported = state.unaccepted
    .filter((entry) => !marked.unaccepted.includes(entry.id))
    .map((entry) => `\`${entry.id}\` (${entry.severity}, ${entry.packageName})`)
  const goneReported = marked.unaccepted
    .filter((id) => !reportedIds.includes(id))
    .map((id) => `\`${id}\``)
  const newlyStale = state.stale.filter((id) => !marked.stale.includes(id)).map((id) => `\`${id}\``)
  const goneStale = marked.stale.filter((id) => !state.stale.includes(id)).map((id) => `\`${id}\``)
  const lines = [
    ['Newly reported', newlyReported],
    ['Gone from the report', goneReported],
    ['Newly stale', newlyStale],
    ['Gone from the stale list', goneStale],
  ] as const
  return [
    '`pnpm audit` on `main` changed against `auditConfig.ignoreGhsas`:',
    '',
    ...lines
      .filter(([, ids]) => ids.length > 0)
      .map(([label, ids]) => `- ${label}: ${ids.join(', ')}`),
  ].join('\n')
}

/** What to do with the tracking issue, given the open one's body (`undefined` when none is). */
export function trackingIssueUpdate(
  state: AuditState,
  existingBody: string | undefined,
): IssueUpdate {
  if (isClean(state)) {
    return existingBody === undefined
      ? { action: 'none' }
      : {
          action: 'close',
          comment: '`pnpm audit` on `main` matches `auditConfig.ignoreGhsas` again.',
        }
  }
  const body = trackingIssueBody(state)
  if (existingBody === undefined) return { action: 'create', body }
  const marked = markedIds(existingBody)
  const sameAdvisories =
    sameIds(
      marked.unaccepted,
      state.unaccepted.map((entry) => entry.id),
    ) && sameIds(marked.stale, state.stale)
  if (!sameAdvisories) return { action: 'update', body, comment: changeComment(state, marked) }
  return sameText(existingBody, body) ? { action: 'none' } : { action: 'refresh', body }
}

/** The Discord message for a change to what the tracking issue lists; none without one. */
export function discordMessage(
  state: AuditState,
  update: IssueUpdate,
  issueUrl: string,
): string | undefined {
  if (update.action === 'none' || update.action === 'refresh') return undefined
  const summary =
    update.action === 'create'
      ? changeComment(state, { unaccepted: [], stale: [] })
      : update.comment
  // The link comes first, so a cut summary still leads to the whole list.
  const message = `**${TRACKING_ISSUE_TITLE}** ${issueUrl}\n${summary}`
  return message.length <= DISCORD_CONTENT_LIMIT
    ? message
    : `${message.slice(0, DISCORD_CONTENT_LIMIT - 1)}…`
}
