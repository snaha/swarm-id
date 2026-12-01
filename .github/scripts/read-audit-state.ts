// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

// The audit state of a commit or of the working tree: the one place the dependency audit
// touches git, pnpm and the filesystem. `pnpm audit` reads only the lockfile, the workspace
// file and the root manifest, so it runs in a scratch directory holding those three, with
// `auditConfig` taken out so that it reports every advisory, accepted or not.

import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// Node's type stripping resolves no extensionless import.
import {
  type AuditState,
  acceptedAdvisories,
  auditState,
  reportedAdvisories,
  withoutAuditConfig,
} from './dependency-audit.ts'

export type AuditFiles = { lockfile: string; workspace: string; manifest: string }

const LOCKFILE = 'pnpm-lock.yaml'
const WORKSPACE = 'pnpm-workspace.yaml'
const MANIFEST = 'package.json'
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024
// `pnpm audit` exits 1 when it reports an advisory, with the JSON on stdout all the same.
const AUDIT_EXIT_REPORTED = 1

function fileAt(ref: string, file: string): string {
  return execFileSync('git', ['show', `${ref}:${file}`], {
    encoding: 'utf8',
    maxBuffer: MAX_OUTPUT_BYTES,
  })
}

export function auditFilesAt(ref: string): AuditFiles {
  return {
    lockfile: fileAt(ref, LOCKFILE),
    workspace: fileAt(ref, WORKSPACE),
    manifest: fileAt(ref, MANIFEST),
  }
}

export function auditFilesInWorkingTree(): AuditFiles {
  return {
    lockfile: readFileSync(LOCKFILE, 'utf8'),
    workspace: readFileSync(WORKSPACE, 'utf8'),
    manifest: readFileSync(MANIFEST, 'utf8'),
  }
}

export function auditStateOf(files: AuditFiles): AuditState {
  const directory = mkdtempSync(join(tmpdir(), 'dependency-audit-'))
  try {
    writeFileSync(join(directory, LOCKFILE), files.lockfile)
    writeFileSync(join(directory, WORKSPACE), withoutAuditConfig(files.workspace))
    writeFileSync(join(directory, MANIFEST), files.manifest)
    const audit = spawnSync('pnpm', ['audit', '--json'], {
      cwd: directory,
      encoding: 'utf8',
      maxBuffer: MAX_OUTPUT_BYTES,
    })
    if (audit.error) throw new Error(`pnpm audit did not run: ${audit.error.message}`)
    if (audit.status !== 0 && audit.status !== AUDIT_EXIT_REPORTED) {
      throw new Error(
        `pnpm audit exited with ${audit.status ?? audit.signal}:\n${audit.stderr}${audit.stdout}`,
      )
    }
    return auditState(
      reportedAdvisories(audit.stdout),
      acceptedAdvisories(files.workspace, WORKSPACE),
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}
