# Swarm Identity Management

Web-based identity and key management for decentralized applications on the Swarm network.

**Key Innovation**: Popup-based authentication flow using shared localStorage. The proxy iframe reads the trusted domain's first-party store whenever the embedding page is **same-site**, which is every context we run: the local rig (`localhost:3500` + `localhost:5500` — ports do not affect _site_), GitHub Pages (`swarm.snaha.net/id` + `/demo`, and the per-PR previews under it — one origin), and DigitalOcean (`swarm-demo.snaha.net` / `swarm-id.snaha.net`, both under `snaha.net`). No Storage Access API is involved, on localhost or anywhere else.

Where the two are genuinely cross-site, or the browser partitions regardless (Safari ITP, strict privacy settings), the iframe gets its own partitioned store and the connect popup hands it the account's synced projection (stamps incl. signer keys) instead — uploads keep working, and the session is kept in that partition's own store until it is disconnected or its 30 days are up ([#635](https://github.com/snaha/swarm-id/issues/635)), rather than re-handshaking on every page load ([#277](https://github.com/snaha/swarm-id/issues/277), [docs/Account-Bus.md](docs/Account-Bus.md)). That handover needs the popup to be opened **by the iframe**, so `window.opener` points back at it: the proxy's own auth button always does this, and `SwarmIdClient.connect()` does it whenever the iframe cannot prove its store is shared — it asks the storage, not the user agent ([#613](https://github.com/snaha/swarm-id/issues/613), `lib/src/utils/storage-probe.ts`).

**Verified on real Safari** ([#584](https://github.com/snaha/swarm-id/issues/584)): measured on iOS 18.7 / Safari 26.6 against the DO deployment, ITP partitions the iframe, the `window.opener` handover reaches it, the hydrated view builds a working stamper (`uploadMode: user-stamp`), and a chunk uploads and reads back byte-identical. The device id also held across a reload. A **Safari private window** passes the same five checks, upload included; its partitioned store is still discarded when the window closes, which is by design. Still unrun on a device: the ~30-day eviction horizon ([#659](https://github.com/snaha/swarm-id/issues/659)) — two loads in one sitting says nothing about it.

## Project status

**Pre-production.** While the version is `0.x` we consider the project pre-production: there are no
users to keep and no data to migrate, so backwards compatibility and migration are not required — a
schema, wire format, storage key, or protocol may change in place, and the old path is deleted
rather than kept beside the new one. `0.x` says the same thing to anyone consuming
`@snaha/swarm-id` from npm. That changes at `1.0`, and this note with it.

## Architecture

1. **Trusted Domain Model**: A trusted domain (e.g., `id.ethswarm.org`) hosts keystore UI and management
2. **OAuth-style Popup Flow**: dApps trigger authentication popups that derive app-specific secrets from a master key
3. **Iframe Proxy**: Hidden iframe handles secure communication and proxies Bee API calls

**Security**: Master key in first-party context only, HMAC-SHA256 key derivation, all postMessage validated with Zod schemas.

### Authentication

There is exactly one kind of account: a BIP-39 seed account. The seed is protected in the
device-local vault (`LocalVaultSchemaV1`) by one of three **access methods**:

- **Passkey/WebAuthn**: browser-native credential
- **Ethereum wallet**: a signature from an existing wallet
- **Password**

The master key is derived from the seed entropy, not from a signed challenge.

### Key Hierarchy

```
Master Key (from the account's BIP-39 seed entropy)
    ├─> App-Specific Secret (HMAC-SHA256 with app origin)
    │       ├─> Low-stakes keys (feed, session) → shared with apps
    │       └─> High-stakes keys (stamps, ACT) → never shared, apps request signing
```

### Swarm Data Primitives

- **Chunks**: 4KB max, content-addressed or single-owner
- **Feeds**: Mutable data pointers (owner + topic → latest reference)
- **SOC**: Signed chunk with identifier
- **ACT**: Encrypted content with grantee management
- **Postage Stamps**: Required for uploads, prove payment for storage

## Packages

- **lib/** ([AGENTS.md](lib/AGENTS.md)): TypeScript library (`@snaha/swarm-id`) — auth and Bee API operations
- **ui/** ([AGENTS.md](ui/AGENTS.md)): `@swarm-id/ui` — SvelteKit identity UI (trusted domain), hosts the keystore UI and management
- **demo/**: Demo dApp showing library integration
- **docs-site/** ([AGENTS.md](docs-site/AGENTS.md)): Starlight (Astro) documentation website
- **signaling/**: `@swarm-id/signaling` — account-bus signaling and relay server
- **wallet/**: `@swarm-id/wallet` — connects Ethereum wallets and takes payments for the identity UI, on an origin of its own ([docs/Wallet-Origin-Isolation.md](docs/Wallet-Origin-Isolation.md)). Outside the pnpm workspace, with its own lockfile: `pnpm install:wallet`, `pnpm --dir wallet <script>`. It compiles files from `ui/src/lib`, `multichain/src` and `lib/src/utils`, so a package it lacks breaks it there
- **multichain/**: `@swarm-id/multichain` — postage contract writes, cross-chain funding, the local solver
- **eslint-rules/**: `@swarm-id/eslint-rules` — the license-header lint rules every package shares
- **scripts/**: `swarm-id-scripts` — one-off benchmarks, outside the pnpm workspace

Each package's own `AGENTS.md` holds what applies inside it, and is deliberately not repeated
here: two copies of a rule is one copy that goes stale. `CLAUDE.md` imports them so they load
with this file.

## Commands

```bash
pnpm install          # Install dependencies
pnpm dev              # Identity UI (:5500) + demo (:3500) + bus signaling (:5520) + wallet app (:5530)
pnpm dev:local        # …plus the Bee cluster, both chains and the payment solver
pnpm build            # Build everything
pnpm check:all        # All CI checks (format, lint, typecheck, test, knip)
pnpm clean            # Clean build outputs
```

`localhost` is a secure context — WebAuthn/Passkeys work without HTTPS.

## IMPORTANT: Pre-commit Requirements

Before committing, you MUST pass `pnpm check:all`. It runs the repo-wide `format:check`,
`check:versions` and `test:audit`, then each package's own `check:all` in order:

- **`@swarm-id/eslint-rules`**: `typecheck`
- **`@snaha/swarm-id`**, **`@swarm-id/multichain`**, **`@swarm-id/signaling`**: `format:check`, `lint`, `typecheck`, `test`
- **`@swarm-id/ui`**, **`@swarm-id/demo`**: `lint` (includes license headers), `check`, `knip`, `test`
- **`@swarm-id/wallet`**: `lint`, `typecheck`, `test`

Chain-backed suites are NOT in `check:all` — they need a chain running. `pnpm test:fork` (needs
`pnpm dev:chain:detach`) fails without one, naming the command; `pnpm --filter @swarm-id/ui test:e2e`
(needs `pnpm dev:local`) runs its chain-free tests anyway and skips the chain-backed ones.

## Code Style

- **Format after editing**: Run `pnpm exec prettier --write <file>` on files you modify
- **No semicolons**
- **Never use `null`** — use `undefined` (exception: external library APIs)
- **Never use `any`** — use proper types, generics, `unknown`
- **Never use dynamic imports** — static imports at top of file only
- **No magic numbers** — use SCREAMING_SNAKE_CASE constants (0, 1, -1, 2 excepted)
- **Omit file extensions** in imports
- **kebab-case** for all file and directory names
- **Comments and test titles describe the present**: no change history ("used to", "previously", "the old X"). An issue or PR number is a fine pointer to the context. The longer reasoning goes in `docs/decisions.md` or the commit message.
- **Conventional commits**: `feat:`, `fix:`, `docs:`, etc.
- **TypeScript execution**: Use `pnpm exec tsx` from a package that depends on it (`multichain`, `signaling`, `scripts`) — not `pnpx tsx` or `npx ts-node`, which resolve from the registry and bypass the pin
- **Dependency versions are exact**: every `package.json` names a version (`13.0.0`), never a
  range (`^13.0.0`, `~13.0.0`). `pnpm-workspace.yaml` sets `savePrefix: ''` so `pnpm add`
  complies; a bump is a deliberate edit of the version plus `pnpm install`, with the lockfile diff
  read. A release younger than pnpm's `minimumReleaseAge` needs a `minimumReleaseAgeExclude`
  entry in the same PR. `pnpm check:versions` enforces it, in CI and in `check:all`
- **Advisories**: a pull request fails `audit-diff` on an advisory it introduces, or on an entry
  of `auditConfig.ignoreGhsas` it leaves with nothing reporting it, never on one its base has too
  (`node .github/scripts/check-audit-diff.ts origin/main` runs it locally). Override the package
  to a fixed release in `pnpm-workspace.yaml`, or accept the advisory there with the reason it
  does not reach what ships. What upstream publishes against `main` lands in one tracking issue
  (`audit-drift.yml`) and stops nothing but the next release
- **Monorepo version pinning**: toolchain versions are pinned across the monorepo (eslint 10,
  vite 8, svelte 5.57, vite-plugin-svelte 7, typescript 6) — do NOT bump these in one package independently
  of the rest of the monorepo
- **Recursive scripts: `pnpm -r run <script>`** — a bare `pnpm -r <script>` resolves to a
  built-in pnpm command whenever the names collide (pnpm 11 added a built-in `clean`)
- **Timeouts: use `withTimeout`** (`lib/src/utils/promise.ts`, exported from the package) — never
  `Promise.race` work against an inline `setTimeout` rejection: when the work wins, the losing
  timer stays armed and leaks its handle. `withTimeout(work, ms, message)` clears the timer and
  rejects with `TimeoutError`, so discriminate timeouts with `instanceof TimeoutError`, not by
  message.
- **JSON-RPC: use `jsonRpcCall`/`jsonRpcBatch`** (`lib/src/utils/json-rpc.ts`, exported from
  `@snaha/swarm-id`) — never a hand-rolled `fetch` + envelope read. Reach for a null-tolerant
  variant only where `null` is a real outcome. A deadline rejects with `TimeoutError`, as above,
  and every rejection from them names the endpoint, so `error.message` can be shown as-is.
  `@swarm-id/multichain` keeps its own copy of the envelope checks (`multichain/src/json-rpc.ts`)
  so the package stays self-contained; `checkedResult` and `requireValue` are still identical, the
  rest has diverged. Changing an envelope check here means checking whether it applies there too.

## Testing

- Unit tests (`*.test.ts`): Vitest
- E2E and browser tests (`tests/*.test.ts` in `ui/` and `demo/`): Playwright. `test:production` in
  `ui/` runs the wallet ones on the production builds in three browsers (needs Docker)
- Integration tests against a local Bee cluster (`lib/test/integration/`): Vitest, run in CI by
  `integration-tests.yml`
- Live tests against a real Bee (`lib/test/live/`, `wallet/`'s `test:live`): Vitest, opt-in

## Version control conventions

- Use [conventional commits](https://www.conventionalcommits.org/) (e.g. `feat:`, `fix:`, `chore:`)
- Keep PR titles and descriptions concise
- Omit the issue number from branch names and titles
- When a PR resolves an issue, reference it with a closing keyword (e.g. `Closes #53`) so GitHub closes the issue automatically on merge
- Keep a **linear history**: rebase onto `main` to update a branch or resolve a conflict — never merge `main` into the branch. Rebasing a branch that is already pushed ends in `git push --force-with-lease`.
- `docs/decisions.md` is the decision log: why something is the way it is, newest first, append only. A PR that makes or changes a decision adds its entry in the same PR; the code and its docs say what, the log says why and since when.

### Review workflow

A PR is reviewed when its author asks for a review, not before:

- A draft PR is not reviewed, unless its author asks for a review of the draft.
- Marking a PR ready for review does not ask for one either. Leaving draft can rerun checks that then fail, and the branch may still have conflicts, which the author may want to fix first.
- The author asks by requesting a review from the reviewer on GitHub (`gh pr edit <n> --add-reviewer <login>`). From then on the PR is up for review.
- The reviewer answers with one of two verdicts: **approve** or **request changes**. A review that only comments leaves the author without a verdict.
- An approval may carry comments. Each is a suggestion the author is free to skip, unless the reviewer marks it as a condition of the approval; a condition has to be fixed before merging, and the author confirms the fix in a comment on the PR. The reviewer does not look again: the approval already stands. Only simple changes can be conditions. Anything larger is a request for changes.
- After fixing requested changes, the author re-requests the review, which tells the reviewer the PR is ready for the next round. Pushing the fixes alone does not.
- The author merges the PR, once it is approved and they have fixed and confirmed every condition, without waiting for the reviewer. In an emergency an admin of the GitHub organization may override this and merge.

## Issues

- **Type** is the issue type field: Bug, Feature or Task. There are no type labels.
- **Stage** is at most one label; none means not yet triaged:
  - `needs design`: the designer is assigned. When the design is final, they comment with the
    Figma frames, swap the label for `ready for implementation`, and unassign themselves.
  - `needs decision`: an open question blocks the work. Whoever settles it records the decision
    in a comment and moves the issue on.
  - `ready for implementation`: scope and design are final. Assign yourself when you start.
  - `blocked`: a comment links what it waits on.
- **Topic** labels (`security`, `interop`) combine freely with the above.
- The designer checks the built UI as a requested reviewer on the PR, not through a label.

## Deployment

Production deploys only on a release: merging the release-please PR publishes the package to
npm, and `release.yml` then calls both deploy workflows. A push to `main` deploys nothing, so a
breaking change waits on `main` until its release ships the package and the sites together. A
manual dispatch of either deploy workflow deploys the commit it runs on. release-please has two
packages: `lib` (`@snaha/swarm-id`, published to npm, changelog in `lib/CHANGELOG.md`) and the
repository root (component `sites`, tags `sites-vX.Y.Z`, changelog in `CHANGELOG.md`), so a
`fix:` or `feat:` anywhere opens a release PR, and only one touching `lib/` releases the
library.

GitHub Pages (`gh-pages` branch, CNAME `swarm.snaha.net`) hosts the latest release's build of
every app at root paths, plus per-PR previews under `…/pr-N/` (`deploy-main-pages.yml` /
`deploy-preview.yml`):

| Path                      | App                           |
| ------------------------- | ----------------------------- |
| `swarm.snaha.net/id/`     | identity UI (`ui/`)           |
| `swarm.snaha.net/demo/`   | demo, run against `/id`       |
| `swarm.snaha.net/docs/`   | docs site                     |
| `swarm.snaha.net/wallet/` | wallet app, embedded by `/id` |

The builds under `swarm.snaha.net` use production's account-bus signaling server (below),
which admits that origin too. The exception is a PR that touches `signaling/`: its preview is
built against a free Render instance (`render.yaml`, its address in the repository variable
`PREVIEW_BUS_SIGNALING_URL`) that `deploy-preview.yml` deploys the PR's head commit to. That
instance sleeps when idle and takes about a minute to wake.

DigitalOcean (`deploy-do.yml`) keeps the canonical domains. Its apps build the `production`
branch, which the deploy moves to the release's commit first:

- **Identity UI (`ui/`)**: https://swarm-id.snaha.net
- **Wallet app (`wallet/`)**: https://wallet.swarm-id.snaha.net, on fly.io ([setup](wallet/README.md)), deployed by the same workflow before the identity UI; baked into the UI build as `PUBLIC_WALLET_APP_URL`
- **Demo**: https://swarm-demo.snaha.net, run against swarm-id.snaha.net
- **Account-bus signaling (`signaling/`)**: wss://swarm-id.snaha.net/bus, the `bus-signaling` service
  of the same app; baked into the UI build as `PUBLIC_BUS_SIGNALING_URL`
