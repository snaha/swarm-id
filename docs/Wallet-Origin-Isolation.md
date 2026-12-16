# Moving Web3Onboard off the identity origin

Status: research, 2026-12-07. The [plan](#implementation-plan-2026-12-14) and
[spike results](#spike-results-2026-12-14) follow it. Proposes how to do the "move the wallet picker to its own
origin" option in [#734](https://github.com/snaha/swarm-id/issues/734). It would also
take the [#1022](https://github.com/snaha/swarm-id/issues/1022) advisories (Svelte 3, zod 3,
deepmerge, esbuild 0.19) off the origin that holds the vault.

## Where the wallet code runs today

The identity UI uses a wallet for two things.

| Flow                     | Entry                                                                                                                                      | What it needs from the wallet                                           | What comes back                                                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Wallet access method** | `crypto/access-setup.ts`, `crypto/unlock.ts` → `eth-wallet.ts`                                                                             | connect (EOA only), `personal_sign` of a fixed message, once or twice   | address + signature. With the vault's salt, the signature derives the key that encrypts the seed in this device's vault. On its own it opens nothing |
| **Built-in payment**     | `components/payment-dialog.svelte` (933 lines) → `payment-rail.ts`, `relay.ts` (Relay SDK), `wallet-chain-record.ts`, `provider-events.ts` | connect, switch chain, read balances, sign one source-chain transaction | a `Delivery`: xDAI or BZZ landed at the drive's batch-owner address on Gnosis                                                                        |

The payment's inputs are public: an amount, and the batch-owner **address**. The owner key
never reaches the wallet (the dialog's own header says so). The swap and the postage
operation that follow run on the identity origin with the owner key, and they read live
balances on Gnosis.

What a production build (`BASE_PATH=/id pnpm build`, `main` at 866f2a197) shows:

- `crypto/onboard.ts` calls `Onboard()` at module top level, so the onboard chunk (and the
  Svelte 3 runtime inside `@web3-onboard/core`) loads and initialises **when the page
  opens**, not when someone picks a wallet. That happens on `/`, `/connect`, `/connect/done`,
  `/permissions`, `/account/new/access` and `/account/new/done`. `/connect` is the popup that
  derives app secrets from the master key.
- WalletConnect (~1.7 MB across 10 chunks) and Coinbase load lazily, when one of them is
  picked. As #734 says, that limits _when_ the code runs, not _what_ it can reach once it
  does.
- `/proxy` (the iframe dApps embed) loads none of it.
- There is no Content-Security-Policy on the identity origin (#1125). WalletConnect's modal
  (Reown AppKit) reports usage to Reown from it (#733).

## The proposal: a wallet app on its own origin, in an iframe

A separate build (`wallet/` in the monorepo: its own package, deploy and origin) holds
`@web3-onboard/*`, WalletConnect, Coinbase and the Relay SDK. The identity UI embeds it
only when the user chooses a wallet, and talks to it over `postMessage`.

### What the boundary buys

Code that runs on the wallet origin can read the wallet origin's storage and DOM, and
nothing else. Compared with today:

| A compromised wallet dependency can…                                     | Today              | With the split                                                |
| ------------------------------------------------------------------------ | ------------------ | ------------------------------------------------------------- |
| read the encrypted vault, salt, synced account (identity `localStorage`) | yes                | no                                                            |
| read app secrets / keys derived in `/connect`                            | yes                | no                                                            |
| see the access-method signature                                          | yes                | yes                                                           |
| get the signature **and** the vault it opens, so the seed                | yes, in one attack | no: the two halves are on different origins                   |
| redirect a payment                                                       | yes                | yes, within the one transaction the user is asked to sign     |
| make the identity UI think a payment landed                              | yes                | only if the identity side trusts the frame's word (see below) |

The signature-and-vault row is the reason to do this. The signature alone is worth little: it only
decrypts a vault, and the vault never leaves the device it was made on. But today the
wallet libraries share an origin with that vault, so one compromised wallet dependency can
leak both the signature and the `localStorage` holding the vault, and with them the seed.
After the split the frame never has the vault. Getting both halves takes two separate,
coordinated attacks: one on the wallet origin for the signature, and one on the identity
origin, or the user's device, for the vault.

### Two ways to draw the line

**A. A thin frame: an EIP-1193 bridge.** The frame holds only onboard. The identity UI
keeps the payment code and calls a `RemoteProvider` whose `request()` and events go over
`postMessage`. This is the smallest change, since `payment-rail.ts` and `eth-wallet.ts`
already depend only on an `EthereumProvider` interface. But the Relay SDK (half of #1022)
stays on the identity origin, and the boundary is chatty: every RPC call crosses it, and
the identity origin still orchestrates wallet-side logic.

**B. A task frame (recommended).** The frame owns whole tasks, and the identity UI sends
only public inputs:

| Task          | Identity → frame                                      | Frame → identity               | How the identity side checks it                                                                                                     |
| ------------- | ----------------------------------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `sign-access` | `mode: enroll \| unlock`, the fixed message           | `walletAddress`, `signature`   | recover the signer from the signature (`recoverMessageAddress`, already done) and, on unlock, the key opens the vault or it doesn't |
| `pay`         | the `FundingNeed`: owner address, amounts, which rail | the settled quote / `Delivery` | read the owner address's balances on Gnosis before acting on it (**new check**, see below)                                          |
| `cancel`      | —                                                     | `cancelled`                    | —                                                                                                                                   |

Under B the wallet screens of `payment-dialog.svelte` (connect, chain/token, review,
relaying), `relay.ts`, `wallet-chain-record.ts`, `provider-events.ts` and
`wallet-disconnect.ts` move into the frame. The method chooser stays on the identity UI:
the widget and the card shop are already popups on other origins, and only "built-in"
opens the frame. Afterwards, `ui/package.json` drops `@web3-onboard/*` (four packages)
and `@relayprotocol/relay-sdk`.

B is the same shape as the multichain widget (`multichain-widget.ts`: a popup on
`fund.bzz.limo` that gets public inputs and posts back a result), with one difference: we
own the code.

### Don't trust the frame's `Delivery`

Today `settleWith` (`funding.ts`) takes the rail's `Delivery` at its word for which asset
landed and, for token legs, how much. Across an origin boundary that word comes from code
we are deliberately not trusting. Before swapping, the identity side should read the owner
address's xDAI and BZZ balances and settle from what is actually there. The operation
already reads live balances for gas (`funding.ts`), so this extends an existing read.
A lying frame can then make a purchase fail, but not mislead it.

### Messaging

Follow the repo's existing rules: Zod-validated messages, exact origins.

- The identity UI creates the iframe on demand (no wallet code until the user picks it),
  waits for `ready` from `event.source === iframe.contentWindow` with
  `event.origin === WALLET_ORIGIN`, then transfers a `MessageChannel` port. Everything after
  that goes over the port, so no later message depends on getting a `targetOrigin` right.
- The frame accepts a port only from an allowlisted parent origin. It is also served with
  `Content-Security-Policy: frame-ancestors <identity origins>`, so another site cannot
  frame it and drive a payment screen (clickjacking).
- The identity origin gets `frame-src <wallet origin>`. That is a natural first line of
  the CSP #1125 proposes, whose `connect-src` allow-list gets much shorter once
  WalletConnect, Reown, Coinbase and Relay no longer run on the identity origin.
- The frame keeps the signature only as long as it takes to post it, and keeps no task
  state between tasks.
- UI: the frame is a full-viewport overlay while a task runs (onboard's picker and
  WalletConnect's QR draw their own modals) and is removed afterwards. For layout it sends
  `show`/`hide` to the parent.

### Where the frame lives

- **A different origin is required; a different site is not wanted.** A path on the same
  host (`swarm.snaha.net/wallet` next to `/id`) is the same origin and isolates nothing.
  A subdomain on the same site (for example `wallet.swarm-id.snaha.net`, or `wallet.<the
identity host>` once #1127 picks it) is a separate origin, and its storage is not
  partitioned. That matters, because WalletConnect keeps its session in the frame's own
  storage. A cross-site host would be partitioned, and on Safari it could also be cleared
  by ITP.
- DigitalOcean: one more static site in `.do/swarm-id-app.yaml`.
- GitHub Pages previews share one origin, so a preview's wallet frame gives no isolation.
  That is acceptable for previews, and #1124 moves previews off the identity origin anyway.

## Risks to check before building

These are the questions that could change the design. Each can be answered with a spike
in a day or less.

1. **Injected wallets inside a cross-origin iframe.** MetaMask's content script runs in
   all frames, and EIP-6963 announcements are per window, so the frame should see the
   extension. Coinbase, Rabby and Brave need checking.
2. **WalletConnect deep links on iOS from an iframe.** Opening the wallet app navigates to
   a custom scheme. From a cross-origin iframe, iOS Safari may block it or need a user
   gesture to reach the top level. This is the one route Safari and mobile have, so it
   decides between iframe and popup.
3. **Coinbase Wallet SDK popup from the frame.** It opens `keys.coinbase.com` and talks to
   its opener, which would be the frame. That should work if the iframe is not sandboxed,
   or is sandboxed with `allow-popups`.
4. **Wallets showing the wallet origin.** The wallet's "connect to" sheet and
   WalletConnect's `dappUrl` will name the wallet origin, not the identity origin. The
   access signature is over a fixed message, so keys are unaffected, but the copy users
   see changes.

Hedge for 2 and 3: build the wallet app so it runs **either embedded or as a popup**, with
the same protocol over `window.parent` or `window.opener`, as the widget does. If iOS
refuses deep links from the frame, mobile uses the popup and nothing else changes.

## What it does not fix

- The libraries are still on an origin we serve, and the Svelte 3 advisories are still
  real there. What changes is what they can reach. The #1022 entries in
  `auditConfig.ignoreGhsas` would still be reported, because the frame's dependencies stay
  in the workspace lockfile. Taking them out of the identity deploy's audit needs a
  per-artifact audit (a separate lockfile for `wallet/`, as `scripts/` has, or an audit
  scoped to the package). That needs checking.
- It does not limit what the user is asked to sign. A compromised frame can still put a
  malicious transaction in front of the user. Wallets show it, and the user must approve
  it.
- It adds one more cross-origin hop to a system that already has several (#734).

## Suggested order

1. **Spike** risks 1–3 with a bare frame that connects and `personal_sign`s (½–1 day).
2. **`sign-access`**: the small task, and the one that sees the signature. When it lands,
   `/connect`, `/` and the account pages stop loading onboard on page open.
3. **`pay`**: move the built-in payment screens and the Relay rail into the frame, and add
   the balance check before settling. `ui/` drops `@web3-onboard/*` and the Relay SDK.
4. **CSP** on the identity origin (#1125), with `frame-src` naming the wallet origin.
5. Decide how the audit treats the wallet app's lockfile.

The e2e tests mock `window.ethereum` with `page.addInitScript`, which Playwright runs in
every frame, so the mocks should reach the wallet frame unchanged. `tests/helpers.ts:279`
notes a case `addInitScript` does not reach, which is worth rechecking in the spike.

## Implementation plan (2026-12-14)

Option B, with the additions agreed in [#1139](https://github.com/snaha/swarm-id/issues/1139): a lockfile of its own, a small server later, and
iframe and popup from the start. It is on fly.io from the first release, because it needs that server
later.

### Layout

- `wallet/` (`@swarm-id/wallet`): a Vite page. It is its own pnpm root with its
  own `pnpm-lock.yaml`, so its packages and their advisories stay out of the repository's lockfile
  and audit.
- `ui/src/lib/wallet-app/`: the identity side. `protocol.ts` holds the Zod schemas and imports
  nothing but `zod`. The wallet app compiles it, and the few files both sides need, from `ui/`
  through the `$ui` alias. `knip.ts` in `ui/` lists them. Nothing there may reach a store or `$app/*`. The app also
  compiles `multichain/src`, and two dependency-free modules of `lib/src/utils`.
- The payment screens are Svelte components, with the identity UI's dialog, button and select and its
  theme (`ui/src/lib/theme.css`), so they look like part of the page they are drawn over.

### Protocol

1. The identity UI opens the app, as a transparent full-viewport frame or as a popup.
2. The app posts `wallet-ready` to its parent or opener. The identity UI checks the source window
   and the origin, and answers with `wallet-port` and a `MessageChannel` port.
3. The app takes the port only from an origin in `PUBLIC_IDENTITY_ORIGINS`. Until then it draws
   nothing and loads no wallet.
4. The identity UI sends one request on the port. Events come back until the task ends, and the
   identity UI then removes the app.

| On the port   | Direction  | Carries                                                                                                                                         |
| ------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `sign-access` | → app      | `mode` (`enroll` or `unlock`) and the message to sign                                                                                           |
| `pay`         | → app      | owner address, missing BZZ and xDAI, the Gnosis endpoint, the Relay quote address, the theme; in a dev build, the local source chain's endpoint |
| `cancel`      | → app      | asks to take the payment screens away                                                                                                           |
| `signed`      | → identity | `walletAddress`, `signature`                                                                                                                    |
| `paid`        | → identity | which asset arrived at the owner address                                                                                                        |
| `paying`      | → identity | whether the wallet holds a payment that cannot be called back                                                                                   |
| `left`        | → identity | the user left while `paying`: nothing is drawn any more, and the outcome follows                                                                |
| `unconfirmed` | → identity | the payment was sent but not confirmed, with a message                                                                                          |
| `cancelled`   | → identity | nothing was sent                                                                                                                                |
| `back`        | → identity | return to the method chooser                                                                                                                    |
| `failed`      | → identity | a message to show                                                                                                                               |
| `interactive` | → identity | whether the app is drawing something, so clicks should reach it                                                                                 |
| `open-app`    | → identity | a WalletConnect link to open from the top-level page                                                                                            |

`sign-access` needs no `cancel`: removing the app ends it. A payment does, because only the app knows
whether the wallet already holds it. An app that does not answer within two seconds, and has not said
`paying`, is removed.

No message carries a delivered amount. After `paid` the identity UI reads the owner address's balances
on Gnosis and swaps what it finds (docs/Drive-Payment-Flow.md, "Settling from what is there").

### Which wallets

Both tasks share the app's origin, and so the wallets' stored sessions. Paying allows a Coinbase Smart
Wallet; `sign-access` cannot, because its signature cannot be turned into a key twice. So each task
builds its own picker (`wallet/src/onboard.ts`): `pay` with every Coinbase wallet, `sign-access` with
EOAs only, after it forgets a Smart Wallet session an earlier payment left
(`wallet/src/coinbase-signer.ts`). The app runs one task per load, so the two pickers never meet. The
cost is that paying with a Smart Wallet after an unlock connects it again.

### Local development and deployment

| Where        | Wallet app                                                                               |
| ------------ | ---------------------------------------------------------------------------------------- |
| `pnpm dev`   | `http://localhost:5530`, another origin than the identity UI on `:5500`                  |
| Production   | `wallet.swarm-id.snaha.net`, on fly.io (`wallet/fly.toml`), with `frame-ancestors`       |
| GitHub Pages | `swarm.snaha.net/wallet/` and `/wallet/pr-N/`: the identity UI's origin, so no isolation |

`PUBLIC_WALLET_APP_URL` tells an identity UI build where its wallet app is, and
`PUBLIC_IDENTITY_ORIGINS` tells a wallet app build whom to serve.

Before the first release with it: DNS for `wallet.swarm-id.snaha.net`, and that origin on the Reown
project's allowlist. The steps are in `wallet/README.md`.
`deploy-do.yml` stops before the identity UI if the domain does not answer.

### Pull requests

1. **`sign-access`** (done): the app, the protocol, its deployment. `ui/` keeps the wallet packages for the
   payment.
2. **`pay`** and `cancel` (done): the wallet screens of `payment-dialog.svelte`, `relay.ts`,
   `wallet-chain-record.ts`, `provider-events.ts` and `wallet-disconnect.ts` move. The identity UI
   reads the owner address's balances on Gnosis before it settles. `ui/` drops `@web3-onboard/*`
   and `@relayprotocol/relay-sdk`.
3. **The Relay quote endpoint** and its key move from `signaling/` to the app's server on fly.io.
4. **CSP on the identity origin** ([#1125](https://github.com/snaha/swarm-id/issues/1125)), with `frame-src` naming the wallet origin.

## Spike results (2026-12-14)

Read from source, and tried in Chromium with the real libraries and in Safari on the iOS 27.2
simulator with test pages. No real wallet or device was used.

| Question                               | Result                                                                                        | Evidence                         |
| -------------------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------- |
| MetaMask, Rabby extension in the frame | Expected to work: both inject into all frames                                                 | their manifests                  |
| MetaMask Mobile's browser              | Expected to work: it injects into all frames                                                  | its source                       |
| Coinbase extension in the frame        | Unknown                                                                                       | –                                |
| Brave's built-in wallet                | Not available to a cross-origin frame                                                         | brave-core source                |
| Coinbase popup from the frame          | Opens and has its opener; EOA-only is honoured                                                | Chromium, up to the wallet       |
| WalletConnect in the frame             | The QR code and, on a phone, the wallet list render                                           | Chromium, up to pairing          |
| iOS: app link from the frame           | Opens right after a tap. Dropped without one, and WalletConnect opens one for every signature | simulator, `maps://` as stand-in |
| iOS: the same link from the parent     | Opens 8 s after the tap, with the prompt a top-level page gets                                | simulator                        |
| iOS: popup from the frame              | Opens in the tap. Blocked after a 1.5 s wait                                                  | simulator                        |

What follows from it:

- **A frame by default, a popup in Brave.** Brave's wallet is detectable before the click
  (`window.braveEthereum`), so the popup opens inside it. Brave users see a separate window where
  others see the picker over the page.
- **`open-app`.** The frame hands WalletConnect links to the identity UI, which opens them from the
  top-level page. It opens only links of the form `<wallet scheme>://…wc?…`, never one a browser
  would run or load, because a link is otherwise the wallet app's way back to the vault.
- **Wallets name the wallet origin** in their connect prompt, and a WalletConnect session made on
  the identity origin has to be paired again.

Still to try with a real wallet: each extension in the frame, signing over WalletConnect from an
iPhone and an Android phone, Coinbase's mobile app (it returns to the wallet app's page, which asks
the user to go back to Swarm ID), and Brave.
