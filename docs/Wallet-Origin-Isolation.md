# The wallet app

The identity UI connects Ethereum wallets in an app of its own, `wallet/`, served from another
origin ([#734](https://github.com/snaha/swarm-id/issues/734), [#1139](https://github.com/snaha/swarm-id/issues/1139)).
The wallet libraries (`@web3-onboard/*`, WalletConnect, Coinbase) run there, away from the origin
that holds the encrypted vault. Today it does one task, signing for the wallet access method.

## What the boundary buys

Code on the wallet origin can read that origin's storage and DOM, and nothing else. A compromised
wallet dependency there:

- **can** see the access-method signature, and put a malicious transaction in front of the user,
  who still has to approve it in the wallet;
- **cannot** read the vault, its salt, the synced account or the app secrets derived in `/connect`,
  all of which are in the identity origin's `localStorage`.

The signature only decrypts a vault, and the vault never leaves the device it was made on. Getting
the seed takes both halves, so two separate attacks: one on the wallet origin, one on the identity
origin or the device.

The identity UI checks what comes back. It recovers the signer of a signature
(`verifiedSignature`, `ui/src/lib/crypto/signature.ts`), and on unlock the key opens the vault or
it does not.

## Design

### Layout

- `wallet/` (`@swarm-id/wallet`): a Vite page without a framework. It is its own pnpm root with its
  own `pnpm-lock.yaml`, so its packages and their advisories stay out of the repository's lockfile
  and audit.
- `ui/src/lib/wallet-app/`: the identity side. `protocol.ts` holds the Zod schemas and imports
  nothing but `zod`. The wallet app compiles it, and the few files both sides need, from `ui/`
  through the `$ui` alias. Those shared files move to `wallet/` with `pay`, when the identity UI
  stops using them.

### Protocol

1. The identity UI opens the app, as a transparent full-viewport frame or as a popup.
2. The app posts `wallet-ready` to its parent or opener. The identity UI checks the source window
   and the origin, and answers with `wallet-port` and a `MessageChannel` port.
3. The app takes the port only from an origin in `PUBLIC_IDENTITY_ORIGINS`. Until then it draws
   nothing and loads no wallet.
4. The identity UI sends one request on the port. Events come back until the task ends, and the
   identity UI then removes the app.

| On the port   | Direction  | Carries                                                         |
| ------------- | ---------- | --------------------------------------------------------------- |
| `sign-access` | → app      | `mode` (`enroll` or `unlock`) and the message to sign           |
| `signed`      | → identity | `walletAddress`, `signature`                                    |
| `failed`      | → identity | a message to show                                               |
| `interactive` | → identity | whether the app is drawing something, so clicks should reach it |
| `open-app`    | → identity | a WalletConnect link to open from the top-level page            |

`sign-access` needs no `cancel`: removing the app ends it.

### Messaging rules

- The identity UI creates the app only when a task needs it, and takes `wallet-ready` only from
  `event.source` equal to the app's window and an `event.origin` equal to the wallet origin. All
  later messages go over the `MessageChannel` port.
- The app is served with `Content-Security-Policy: frame-ancestors <identity origins>`, so no other
  site can frame it.
- The app runs one task per load and is removed when it ends, so it keeps no state between tasks.
- While a task runs the app is a transparent full-viewport frame, since onboard's picker and
  WalletConnect's QR code draw their own modals; `interactive` says when clicks should reach it.

### Frame or popup

- **A frame by default, a popup in Brave.** Brave gives its built-in wallet to no cross-origin
  frame. It is detectable before the click (`window.braveEthereum`), so the popup opens inside that
  click.
- **`open-app`.** On iOS a link out of a cross-origin frame is dropped without a tap, so the app
  hands WalletConnect links to the identity UI, which opens them from the top-level page. It opens
  only links of the form `<wallet scheme>://…wc?…`, never one a browser would run or load.
- **The wallet origin is what wallets name** in their connect prompt, and a WalletConnect session
  made on the identity origin has to be paired again.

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

## What it does not isolate

- The libraries still run on an origin we serve, and their advisories are still real there; what
  changes is what they can reach.
- On GitHub Pages both apps share one origin, so previews isolate nothing.

Not yet tried with a real wallet: each extension inside the frame, WalletConnect signing from an
iPhone and an Android phone, Coinbase's mobile app, and Brave.
