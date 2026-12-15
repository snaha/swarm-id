// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

// Keeps one GitHub issue in step with the dependency audit of `main` (`audit-drift.yml`):
// opens it when something is reported and not on `auditConfig.ignoreGhsas`, or listed
// there and not reported; rewrites it with a comment when that changes; closes it when
// the two match. Each of those is also posted to Discord when DISCORD_WEBHOOK_URL is set.
// A detail that changes for an advisory already listed, such as the release that patches
// it, rewrites the issue and says nothing.
// Run locally without touching GitHub beyond a read, or Discord at all:
//
//   node .github/scripts/report-audit-drift.ts --dry-run [--ref <git-ref>]
//
// The state is the working tree's, or that of `--ref`.

import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// Node's type stripping resolves no extensionless import.
import { TRACKING_ISSUE_TITLE, discordMessage, trackingIssueUpdate } from './dependency-audit.ts'
import { postToDiscord } from './post-to-discord.ts'
import { auditFilesAt, auditFilesInWorkingTree, auditStateOf } from './read-audit-state.ts'

const USAGE = 'Usage: node .github/scripts/report-audit-drift.ts [--dry-run] [--ref <git-ref>]'
const USAGE_EXIT = 2
const ISSUE_LABEL = 'security'
const ISSUE_TYPE = 'Task'
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024

type Options = { dryRun: boolean; ref: string | undefined }
type OpenIssue = { number: number; body: string }

function parseOptions(args: string[]): Options {
  const options: Options = { dryRun: false, ref: undefined }
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--dry-run') options.dryRun = true
    else if (args[index] === '--ref' && index + 1 < args.length) options.ref = args[++index]
    else {
      console.error(USAGE)
      process.exit(USAGE_EXIT)
    }
  }
  return options
}

function gh(args: string[]): string {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: MAX_OUTPUT_BYTES })
}

function repository(): string {
  const fromEnvironment = process.env.GITHUB_REPOSITORY
  if (fromEnvironment) return fromEnvironment
  return gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).trim()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function openTrackingIssue(repo: string): OpenIssue | undefined {
  const listed: unknown = JSON.parse(
    gh(['api', `repos/${repo}/issues?state=open&creator=github-actions%5Bbot%5D&per_page=100`]),
  )
  if (!Array.isArray(listed)) throw new Error(`gh api returned no issue list for ${repo}`)
  const issue = listed.find(
    (entry): entry is Record<string, unknown> =>
      isRecord(entry) && entry.title === TRACKING_ISSUE_TITLE && !('pull_request' in entry),
  )
  if (issue === undefined) return undefined
  if (typeof issue.number !== 'number') throw new Error('The tracking issue has no number')
  return { number: issue.number, body: typeof issue.body === 'string' ? issue.body : '' }
}

/** Runs `gh` with `text` in a file passed as `--body-file`, then removes the file. */
function ghWithBodyFile(args: string[], text: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'audit-drift-'))
  try {
    const file = join(directory, 'body.md')
    writeFileSync(file, text)
    return gh([...args, '--body-file', file])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const options = parseOptions(process.argv.slice(2))
const state = auditStateOf(
  options.ref === undefined ? auditFilesInWorkingTree() : auditFilesAt(options.ref),
)
const repo = repository()
const issue = openTrackingIssue(repo)
const update = trackingIssueUpdate(state, issue?.body)
let issueUrl =
  issue === undefined ? '(the new issue)' : `https://github.com/${repo}/issues/${issue.number}`
const said = (present: string, past: string) => (options.dryRun ? `Would ${present}` : past)

switch (update.action) {
  case 'none':
    console.log(
      issue === undefined
        ? 'The dependency audit matches auditConfig.ignoreGhsas and no tracking issue is open: nothing to do.'
        : `Tracking issue #${issue.number} is up to date: nothing to do.`,
    )
    break
  case 'create':
    if (options.dryRun) console.log(update.body)
    else {
      // `gh issue create` prints the new issue's URL.
      issueUrl = ghWithBodyFile(
        [
          'issue',
          'create',
          '--repo',
          repo,
          '--title',
          TRACKING_ISSUE_TITLE,
          '--type',
          ISSUE_TYPE,
          '--label',
          ISSUE_LABEL,
        ],
        update.body,
      ).trim()
    }
    console.log(
      `${said('create', 'Created')} the tracking issue "${TRACKING_ISSUE_TITLE}" in ${repo}.`,
    )
    break
  case 'update':
    if (issue === undefined) throw new Error('An update needs an open tracking issue')
    if (options.dryRun) console.log(`${update.body}\n---\n${update.comment}`)
    else {
      // The body last: its marker is what the next run compares, so a run that fails
      // before it is repeated whole, and at worst comments twice.
      ghWithBodyFile(['issue', 'comment', String(issue.number), '--repo', repo], update.comment)
      ghWithBodyFile(['issue', 'edit', String(issue.number), '--repo', repo], update.body)
    }
    console.log(`${said('update', 'Updated')} tracking issue #${issue.number} with a comment.`)
    break
  case 'refresh':
    if (issue === undefined) throw new Error('A refresh needs an open tracking issue')
    if (options.dryRun) console.log(update.body)
    else ghWithBodyFile(['issue', 'edit', String(issue.number), '--repo', repo], update.body)
    console.log(
      `${said('rewrite', 'Rewrote')} tracking issue #${issue.number}: the details of what it lists changed.`,
    )
    break
  case 'close':
    if (issue === undefined) throw new Error('Closing needs an open tracking issue')
    if (options.dryRun) console.log(update.comment)
    else {
      gh(['issue', 'close', String(issue.number), '--repo', repo, '--comment', update.comment])
    }
    console.log(`${said('close', 'Closed')} tracking issue #${issue.number}.`)
    break
}

// After the issue, which is the record. A failed post fails the run, since the next one
// finds the issue up to date and has nothing to post.
const message = discordMessage(state, update, issueUrl)
const webhookUrl = process.env.DISCORD_WEBHOOK_URL
if (message !== undefined) {
  if (options.dryRun) console.log(`Would post to Discord:\n${message}`)
  else if (!webhookUrl) console.log('DISCORD_WEBHOOK_URL is not set: nothing posted to Discord.')
  else {
    await postToDiscord(webhookUrl, message)
    console.log('Posted to Discord.')
  }
}
