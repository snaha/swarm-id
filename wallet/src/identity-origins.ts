// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/** The identity UI `pnpm dev` starts. */
const DEV_IDENTITY_ORIGIN = 'http://localhost:5500'

/**
 * The origins this app takes tasks from: `PUBLIC_IDENTITY_ORIGINS`, comma
 * separated. Baked at build time; a build with none serves nobody.
 */
export function identityOrigins(configured: string | undefined, dev: boolean): string[] {
  const origins = (configured ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin !== '')
  return origins.length === 0 && dev ? [DEV_IDENTITY_ORIGIN] : origins
}
