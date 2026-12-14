# @swarm-id/ui

Identity & key management UI for the Swarm network — the trusted-domain SPA that hosts the
keystore UI and management.

Design source: Figma file `FavekByQemhpaWZ5KZ6mlU` ("SwarmID MVP Copy").

## Stack

- **SvelteKit** (Svelte 5 runes) with `@sveltejs/adapter-static` — pure SPA (`ssr = false`,
  `index.html` fallback)
- **Tailwind CSS v4** via `@tailwindcss/vite` (no PostCSS config needed)
- **shadcn-svelte-style components** — hand-written primitives in `src/lib/components/ui/`,
  themed via CSS variables in `src/app.css`
- **iA Writer Quattro** as the UI font; generated identicons from the lib
  (`generatedAvatar`, a Polycon-style algorithm with our own palette)

## Development

```bash
pnpm --filter @swarm-id/ui dev      # http://localhost:5500
# or from the repo root:
pnpm dev:ui
```

## Build

```bash
pnpm --filter @swarm-id/ui build    # outputs to ./build
```

`BASE_PATH` controls the base path of the build (e.g. `/id` for the GitHub Pages deploy).

## Checks & tests

```bash
pnpm --filter @swarm-id/ui check:all   # eslint + svelte-check + knip + vitest
pnpm --filter @swarm-id/ui test        # vitest unit tests
pnpm --filter @swarm-id/ui test:e2e    # Playwright end-to-end tests (tests/)
pnpm --filter @swarm-id/ui format      # prettier --write + eslint --fix
```

`test:e2e` starts the UI (`:5500`), the demo (`:3500`), the bus signaling server (`:5520`) and
the wallet app (`:5530`) itself and drives them with Playwright. First run locally needs the browser once:
`pnpm --filter @swarm-id/ui exec playwright install chromium` (CI installs it the same way, on a
plain `ubuntu-latest` runner). The `chrome-popup-blocked` project runs on the installed Google
Chrome (`channel: 'chrome'`), because the bundled Chromium never blocks a popup: without Chrome
on the machine that project fails at launch rather than passing quietly. Append `--ui` for the
interactive runner, or a path (e.g. `tests/home.test.ts`) to run a single spec.

The drive and payment suites additionally need a chain: global setup stocks per-worker faucets
from `CHAIN_RPC_URL`, and **without it those suites skip silently** rather than fail. To run them,
bring up what CI does — `pnpm dev:chain:detach` (`:9545`), `pnpm dev:source-chain:detach`
(`:31337`) and `pnpm dev:solver` — then `CHAIN_RPC_URL=http://localhost:9545 pnpm --filter
@swarm-id/ui test:e2e`.

Conventions:

- **License headers** (Apache-2.0 SPDX) are enforced by eslint on every source file;
  `format` inserts them automatically.
- **Toolchain versions are pinned to match the monorepo** (eslint 10, vite 8, svelte 5.57,
  vite-plugin-svelte 7, typescript 6) — don't bump them independently of the other packages.

## Deployment

Built and published to `https://swarm.snaha.net/id/` with each release via
`.github/workflows/deploy-main-pages.yml`, and to `https://swarm.snaha.net/id/pr-N/`
for pull-request previews. The demo app at `https://swarm.snaha.net/demo/` runs
against it (`PUBLIC_ID_DOMAIN=https://swarm.snaha.net/id`).

Also deployed to the canonical DigitalOcean domain `https://swarm-id.snaha.net`
with each release (`.github/workflows/deploy-do.yml`, config in
`.do/swarm-id-app.yaml`).
