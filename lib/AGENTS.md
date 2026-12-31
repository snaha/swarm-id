# Library Core (`lib/`)

Two package entries, one build: `@snaha/swarm-id` (`src/index.ts`) is the dApp API — `SwarmIdClient`, its types, a few read-back helpers — and `@snaha/swarm-id/internal` (`src/internal.ts`) is what the identity UI imports: sync, key derivation, the account bus, the proxy. A name goes on `internal.ts` because `ui/` imports it, or because the docs' "Storage Layout" page names it for a host that writes the identity UI's `localStorage` (#815); on `index.ts` because a dApp does, or because the API there names it (`src/index.test.ts` checks the types). Nothing is exported for the lib's own sake, its modules and tests import each other directly (#801).

- **SwarmIdClient** (`swarm-id-client.ts`) — dApp-side: embeds the hidden iframe, forwards `buttonConfig` for the proxy to render the auth button, proxies Bee API calls. The Bee operations sit in namespaces mirroring bee-js 13 (`client.data`, `client.feed`, …, one module each under `src/client/`); the flat methods they delegate to are deprecated (#946)
- **SwarmIdProxy** (`swarm-id-proxy.ts`) — iframe-side: reads auth from the trusted domain's shared localStorage when the embedding page is same-site, or from the connect popup's handover when the browser partitions its storage; signs operations; a peer on the account bus either way

## Message Protocol

All cross-origin communication via `postMessage` with Zod validation.

The full unions live in `types.ts` (`ParentToIframeMessageSchema`, `IframeToParentMessageSchema`,
`PopupToIframeMessageSchema`), with one `…Response` per request (`abortRequest` and the pull-and-piece messages of a streaming transfer get none). The ones worth
knowing by name:

- **Parent → Iframe**: `parentIdentify`, `checkAuth`, `connect`, `requestPermissions` (#711), `getPermissions` (#885),
  `disconnect`, `uploadData`, `downloadData`, `downloadDataStream`, `downloadFileStream`, `deriveAppSecret`, `abortRequest`, `uploadSourcePiece`, `downloadStreamPull`
- **Iframe → Parent**: `proxyReady`, `initError`, `authStatusResponse`, `authSuccess`,
  `connectResponse`, `connectionInfoChanged` (what `initialize()` awaits; `drivesChanged: true` on it when the app's drives moved, #933), `uploadDataResponse`,
  `uploadSourcePull`, `downloadStreamPiece`, `requestQueued` / `requestStarted` (a write waiting for its drive holds the client's timeout off), `error`
- **Popup → Iframe**: `setSecret` — the partitioned handover, below — and `grantUpdated`, the
  permissions popup handing a partitioned session its new grant as an account delta (#711)

Two authentication paths, decided by the storage probe (`utils/storage-probe.ts`):

- **Unpartitioned**: popup writes to localStorage → storage event fires in the iframe → the iframe authenticates from shared storage.
- **Partitioned**: popup → `window.opener.postMessage(setSecret)` with the account's synced projection → `handlePopupMessage` hydrates an in-memory account view and keeps the handover under `partitionSessionStorageKey(parentOrigin)`, so a reload restores it. The key is per dApp origin because a browser that partitions by site (Chromium, Firefox) has same-site dApps share the store (#671); Safari partitions by app origin, so each has its own. The popup's first-party write never reaches the iframe as a storage event here. Events from the partition's own store still fire, and the proxy ignores them for a partitioned session rather than letting one reset it to defaults (#580, #677).

## Account bus (`bus/`)

Live contexts of one account (proxy iframes across partitions and devices, the SwarmID tab) also talk over the account bus — `BroadcastChannel` inside a partition, an encrypted WebRTC/relay mesh via the signaling server across them. Message kinds (`bus/messages.ts`, Zod-validated on receive): `account-delta` (a snapshot, LWW-folded like a feed payload), `lane-claim` / `lane-free` / `lane-held` / `lane-over` (who writes which partition, scoped to one batch — a lane is `(batchId, partition)`; the protocol is `sync/bus-lease.ts`, and every context must answer claims, so every bus gets a `BusLanes`; inside one browser a single context claims for all of them and hands out the slots, `sync/batch-leadership.ts`), `lane-seq` / `lane-seq-known` (the newest state-pointer entry a context knows of a lane, and the answer that it was heard: a holder reports an upload as stored only once the room knows its entry), and `presence` (20 s liveness beat for the device list). Durable truth stays in storage and the Swarm feeds; the bus makes live peers converge fast, and is the one place that decides who may write a partition: a context with no confirmed connection to it cannot write a partitioned batch. Design: [`../docs/Account-Bus.md`](../docs/Account-Bus.md).

## Testing

- **TDD for `lib/` fixes**: when fixing a bug in `lib/`, always work TDD-style if
  applicable — write a failing test that reproduces the bug first, then fix, then
  confirm the test passes (pure refactors/docs are exempt)
