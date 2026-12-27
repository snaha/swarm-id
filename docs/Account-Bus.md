# Account bus — live state propagation across tabs, partitions, and devices

Status: **implemented** ([#547](https://github.com/snaha/swarm-id/pull/547) through
[#655](https://github.com/snaha/swarm-id/pull/655); the SWIP-60 transport adapter is the one
part still pending). Answers [#277](https://github.com/snaha/swarm-id/issues/277) — Safari sessions are no
longer read-only — by making the Safari iframe a full participant, and unifies
cross-tab/cross-device propagation on every browser. (#277 itself is still open at the time of
writing; the behaviour it asks for is shipped and verified on device in
[#584](https://github.com/snaha/swarm-id/issues/584).) Builds on the account model in [`Account-State.md`](./Account-State.md) and the write
coordination in [`BatchWriteCoordinator.md`](./BatchWriteCoordinator.md) /
[`Postage-Batch-Partitioning.md`](./Postage-Batch-Partitioning.md). The porter-facing
walkthrough is on the docs site (`docs-site/src/content/docs/account-bus.mdx`); this file is
the design record and the place for the reasoning.

## Problem (as designed, 2026-08)

This is the state the bus replaced. Safari's Intelligent Tracking Prevention gives a third-party
iframe a store of its own for each page that embeds it. The SwarmID proxy iframe embedded
in a dApp therefore cannot see the trusted domain's first-party localStorage. Before the bus,
the connect popup handed over only the `appSecret` via postMessage, and every state-mutating
operation was disabled in a partitioned iframe (`ensureCanUpload`) because a change made there
could never be synchronized back.

Two distinct problems hid in "synchronized back":

- **P1 — account-data propagation.** Changes to account data (app secrets and revocations,
  account name, settings, the postage stamp list — never the private key/seed) must propagate
  between SwarmID tabs, dApp proxy iframes, and devices. Swarm feed sync covers synced
  accounts, but **local (non-synced) accounts need a channel too**, so Swarm cannot be the only
  transport.
- **P2 — batch-utilization coordination.** Uploads consume stamp slots, and the contexts
  writing one batch have to agree who writes which partition. The bus is where they agree:
  who holds a partition is decided on it and stored nowhere (Message kinds, Coordination).

Constraint carried through the whole design: Swarm's upcoming pub-sub
([SWIP-60](https://github.com/ethersphere/SWIPs/pull/104)) must be able to plug in later
without an architecture change.

## What the research established

Full option matrix in the appendix; the load-bearing facts:

- **There is no browser-native fix.** Safari's Storage Access API unlocks unpartitioned
  _cookies_ only; the non-cookie extension (`requestStorageAccess({localStorage: true})`) is
  shipped in Chrome 125+ but has no WebKit position or implementation through Safari 26.x
  ([WebKit/standards-positions#262](https://github.com/WebKit/standards-positions/issues/262)).
  FedCM is unimplemented in Safari; Partitioned Popins was withdrawn (Nov 2025). Not
  plannable.
- **`document.hasStorageAccess()` does not answer "am I partitioned".** Measured 2026-08-31 in
  the `chromium-partitioned` rig: it returns **`true`** inside a frame whose `localStorage` is
  genuinely partitioned. It is cookie-scoped, and Chrome partitions storage separately from
  cookies, so a frame can hold unpartitioned cookies and a partitioned store at once. Anything
  that needs the storage answer has to ask about storage — see the marker probe in
  `lib/src/utils/storage-probe.ts` (#613).
- **ITP partitions storage, not the network.** A partitioned iframe can open HTTPS/WSS to
  anything — the Bee node, a signaling server, another peer. Every network-based design is
  Safari-safe.
- **The key material is the actual blocker, not the partition.** The per-device-feed sync of
  [`Account-State.md`](./Account-State.md) already handles "another storage area that folds in
  later". The partitioned iframe could not join only because the popup handshake never sent the
  `derivationKey`, so it could not derive the backup key that owns the sync feeds.
- **WebRTC works between the contexts we have, but only while both are alive.** DataChannels
  are available in Safari cross-origin iframes (only `getUserMedia` is permission-gated), and
  same-device loopback needs no STUN/TURN. There is no store-and-forward — which is acceptable
  precisely because durable truth stays in storage (below).
- **SWIP-60 is real-time-only and pre-release.** Draft spec (Aug 2026), bee
  [PR #5435](https://github.com/ethersphere/bee/pull/5435) and bee-js
  [PR #1151](https://github.com/ethersphere/bee-js/pull/1151) open, in no release; history
  delivery is explicitly deferred to a future SWIP. Its `FEED_TOPIC` cohort binding makes an
  ordinary sequence feed the pub-sub topic (`id = keccak256(topic ‖ index)`), so a feed-based
  design gets broker push later with zero data-model change.
- **No third-party networks.** Public Nostr relays / MQTT brokers / Waku would work
  technically, but none offers guarantees appropriate for this application, and a dependency
  on an unrelated decentralized network is unacceptable. A small centralized service **we
  run** is fine — ideally used only for WebRTC signaling, with data flowing peer-to-peer.

## Design

### The account bus

A pluggable **real-time message bus between all live contexts of one account**: dApp proxy
iframes (across partitions and dApps), SwarmID tabs, and the same account's contexts on other
devices. The topic is derived per account; envelopes are end-to-end encrypted with an
account-derived key and validated with Zod schemas like every other message boundary in the
codebase.

**Durable truth does not move.** First-party localStorage (and, for synced accounts, the Swarm
feeds of [`Account-State.md`](./Account-State.md)) remain the stores of record. The bus carries
only _deltas and coordination between live peers_ — which is why WebRTC's
"both-peers-online-or-nothing" property is acceptable by design rather than a flaw.

One interface (`BusTransport`, `lib/src/bus/account-bus.ts`), three transports:

| Transport                                       | Scope                                                                                                                                     | Status                                                                                 |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `BroadcastChannel`                              | same origin + same partition — its **reach** (SwarmID tab↔tab, same-dApp Safari tabs), not who attaches it: see "Who attaches what" below | shipped                                                                                |
| WebRTC DataChannel mesh, self-hosted signaling  | across partitions, dApps, and devices                                                                                                     | shipped and deployed: `signaling/`, reached at `wss://swarm-id.snaha.net/bus` (`.do/`) |
| SWIP-60 (`pubsubConnect`, `FEED_TOPIC` binding) | synced accounts, once bee/bee-js release it                                                                                               | future adapter behind the same interface                                               |

The signaling WebSocket **doubles as an encrypted-blob relay** for peer pairs WebRTC cannot
connect (restrictive NATs — there is no TURN). Same service, no extra infrastructure; the
server forwards to exactly one named peer, never to a room, and stores nothing.

Who attaches what: a **proxy iframe** attaches both the local transport and (when a signaling
URL is configured) the signaling transport, a few ticks after an auth event, because the
topic is derived from the account's key (`ensureAccountBusTransports`, `swarm-id-proxy.ts`).
The **SwarmID tab** attaches the signaling transport alone (`ui/src/lib/stores/account-bus.ts`):
everything a `BroadcastChannel` would reach from there already converges through storage
events, and the partitioned iframe — the one context that cannot — is only reachable through a
server round trip.

### What one device is, and how its contexts talk

A **device** is one storage partition of the identity origin: the store that holds one
`swarm-id-device-id` (`lib/src/utils/device-id.ts`). Every context that reads that store is the
same device, and nothing else is. It is what the roster lists, what a lane claim names
(`device`), and what holds one lane of a batch or none.

```text
Chrome, Firefox (the app is same-site)       Safari (every embedded store is apart)

┌─ browser ─────────────────────────┐        ┌─ browser ─────────────────────────┐
│ ┌─ device ──────────────────────┐ │        │ ┌─ device ──────────────────────┐ │
│ │ Swarm ID tab                  │ │        │ │ Swarm ID tab                  │ │
│ │ app A, tab 1   (iframe)       │ │        │ └───────────────────────────────┘ │
│ │ app A, tab 2   (iframe)       │ │        │ ┌─ device ──────────────────────┐ │
│ │ app B          (iframe)       │ │        │ │ app A, tab 1   (iframe)       │ │
│ └───────────────────────────────┘ │        │ │ app A, tab 2   (iframe)       │ │
└───────────────────────────────────┘        │ └───────────────────────────────┘ │
                                             │ ┌─ device ──────────────────────┐ │
                                             │ │ app B          (iframe)       │ │
                                             │ └───────────────────────────────┘ │
                                             └───────────────────────────────────┘
```

| Browser                                                | What shares the store                                                 | Devices                           |
| ------------------------------------------------------ | --------------------------------------------------------------------- | --------------------------------- |
| Chrome, Firefox, app same-site with Swarm ID           | the Swarm ID tabs and the iframe of every such app                    | one for the profile               |
| Safari                                                 | the Swarm ID tabs; apart from them, the tabs of one app **origin**    | one, plus one per app origin      |
| Chromium with third-party partitioning, cross-site app | the tabs of the apps of one **site** (the storage key names the site) | one, plus one per cross-site site |

The last row is what the storage-partitioning specification says and is not measured here. The
Safari row is measured: in Playwright's WebKit 26.0 with partitioning on, and on an iPhone
(Safari 27.2, 2026-12-18), two tabs of one app origin shared `localStorage`, its storage events,
IndexedDB and `BroadcastChannel`, while another origin of the same host, another host, and the
identity site's own page each had a store alone. Web Locks follow the same partition (the phone again, over `https`): of two tabs of one
app origin the first got a lock and the second found it busy, a tab of another origin got its own,
and the second tab could take the lock over (`steal`) from the first while iOS had that one
suspended in the background, which is how a follower takes the lead from a leader that stopped. The
phone was measured on an IP address with ports for origins, not on registrable domains. A private window is a browser of its own.

Contexts of one device talk through the store they share; devices talk through the signaling
server and Swarm:

| What                    | Inside a device                                                                                            | Between devices                                                  |
| ----------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Account data            | the shared `localStorage` and its storage events; a partitioned iframe's own session record                | `account-delta` on the bus; the Swarm feeds (`Account-State.md`) |
| Who writes a batch      | a Web Lock picks the context that leads; the others get slots from it on a `BroadcastChannel` of the batch | the lane messages, through the signaling server                  |
| A lane's counter        | in the leader's memory; the rows saved in IndexedDB are a cache and decide no slot                         | the partition state published on Swarm                           |
| How full a drive is     | the saved rows, and a `BroadcastChannel` that says when some were saved                                    | the published state; the account data, at its next change        |
| That a context is alive | the leader's word on the batch's channel                                                                   | the server's room and its ticks; `presence` for the list         |

The leader, the slots and the takeover are in
[`BatchWriteCoordinator.md`](./BatchWriteCoordinator.md); the lanes in
[`Postage-Batch-Partitioning.md`](./Postage-Batch-Partitioning.md) §7.

### How a message travels

Both the topic and the envelope key come from the account's `derivationKey` through separate
HMAC contexts (`deriveBusContext`, `lib/src/bus/bus-context.ts`), so they are derivable by
exactly the contexts that hold the account, and the topic is unlinkable to the account id.

```text
newcomer                         signaling server                       existing peer
   │ ── WSS connect ───────────────────▶ │                                    │
   │ ── {join, topic} ─────────────────▶ │  (topic in the first frame,        │
   │ ◀── {welcome, peerId, peers[]} ──── │   never in the URL: #577)          │
   │                                     │ ── {peer-joined, peerId} ────────▶ │
   │ ── {signal, to, offer} ───────────▶ │ ──────────────────────────────────▶ │
   │ ◀────────────────────────────────── │ ◀── {signal, to, answer} ────────── │
   │ ◀──── ICE candidates both ways, relayed the same way ────────────────────▶ │
   │                                                                          │
   │ ═══════════ RTCDataChannel "bus": encrypted envelopes, direct ══════════ │
   │                                                                          │
   │ ── {relay, to, ciphertext} ───────▶ │ ── {relay, from, ciphertext} ────▶ │
   │         (fallback per peer, whenever no channel is open to that peer)    │
```

- **Join.** The socket names its room in the first frame; the server answers `welcome` with
  the ids of the peers already there and tells them `peer-joined`. A room is a `Map` of
  sockets and nothing else; it is dropped when the last peer leaves.
- **Upgrade.** The newcomer initiates WebRTC toward every peer in `welcome` (so there is no
  offer glare); SDP and ICE travel as `signal` frames addressed to one peer. No STUN/TURN is
  configured: same-device loopback and LAN peers connect via host candidates, everything else
  stays on the relay.
- **Publish.** `SignalingTransport.publish` encrypts the message **once** (AES-GCM, the bus
  key) and then delivers per peer: over that peer's DataChannel if it is open, else as a
  `relay` frame the server forwards as-is. A lane message (`lane-claim`, `lane-free`,
  `lane-held`) is always a `relay` frame: a channel can read open after its path died, and the
  server's connection is the one a lane's liveness is measured on. A context alone in its room sends nothing. The
  server sees a room name, connection timing, and ciphertext.
- **Receive.** Every transport hands raw messages to the one `AccountBus`, which validates
  them against `BusMessageSchema` (`lib/src/bus/messages.ts`) and drops what does not parse —
  so a peer on an older bundle simply never sees a message kind it predates.
- **Leave.** The server pings every 30 s and terminates a socket that has not answered by the
  next tick, so a half-open peer (backgrounded mobile Safari, a laptop lid) is announced as
  `peer-left` within about a minute. The client's `close()` drains in-flight publishes first,
  so a teardown announcement made in the closing tick still reaches the wire.
- **Liveness.** The server sends every room member a `tick` every 2 s; the client answers
  each with a `ping` and the server with a `pong`. The send time of the newest answered ping
  is how recently the context's own connection is known to have worked
  (`AccountBus.confirmedAgoMs`), and the room is how long everyone outside a given set of
  peers has been absent (`AccountBus.absentExceptMs`). A context is named by the peer id of
  its current connection (`AccountBus.selfId`). These two
  answers are all the partition lease may ask of a transport
  ([`models/bus-lease`](../models/bus-lease/README.md), [#1017](https://github.com/snaha/swarm-id/issues/1017)).
- **No mailbox.** A message reaches the peers that are in the room right now. That is the
  whole design: the bus makes live peers converge fast; it does not carry anything to a
  context that is closed (see Known gaps).

Server limits (`signaling/src/server.ts`, all deliberately global rather than per-IP because
the service sits behind the platform ingress): 500 connections, 200 rooms, 24 peers per room, a
per-socket message budget sized from the WebRTC negotiation cost, a 64 KiB payload cap, and a
join timeout for a socket that never names a room. `1008` closes are permanent for a topic;
load-shedding (too many rooms, room full) closes `1013`, and the pre-join timeout closes with its
own `4408` — not `1008`, which an older client reads as "this server predates the join frame" and
answers by putting the topic back in the URL for the life of the page. The client treats both as
transient and backs off with jitter.

### Message kinds

- **Account deltas (P1).** The wire shape is the account-state snapshot:
  `AccountDeltaMessageSchema.snapshot` extends `AccountStateSnapshotSchemaV1`
  (`lib/src/bus/messages.ts`), assembled by `serializeAccountStateSnapshot` + `portableConnectedApp`
  (`lib/src/bus/account-delta.ts`), minus the per-context session
  material (`appSecret`, `connectedUntil` — stripped on send _and_ on receive), and merging
  reuses the LWW fold rules of `lib/src/sync/merge-snapshot.ts` — a delta received over the bus
  merges exactly like a device-state feed payload, metadata scalars included on their per-field
  clocks (#610). Revocation notices ride the same channel so a live iframe drops its session
  immediately.
- **Presence.** Every context beats `{ presence, accountId, fromDeviceId }` on joining the room
  and every 20 s (`lib/src/bus/presence.ts`); a receiver stamps its own clock and forgets a
  device unheard for three minutes — three beats at the once-a-minute cadence a hidden tab's
  timers are throttled to, so a backgrounded device does not flap out of the live set. A clean
  departure does not wait for that window: the server sends `peer-left` when a socket closes,
  its reaper included, and the device that socket carried is dropped at once — but only when it was
  that device's LAST socket (`forgetPeer`, `lib/src/bus/presence.ts`): two tabs of one dApp share a
  partition and therefore a `deviceId` while holding a socket each, so one of them closing is not
  the device leaving ([#572](https://github.com/snaha/swarm-id/issues/572)). `peer-left` is a **transport** signal,
  not a bus message kind — nothing publishes it, and nothing may. A leave message of our own is
  not an option: a publish encrypts before it sends, and a page being torn down never gets back
  to the send. Ageing is the backstop for what the room cannot see — a peer the server has not
  yet reaped, and a device heard only over the local transport. This is the liveness signal the device list shows: a peer beating in the room is alive by
  construction, at no Swarm cost. It plays no part in who holds a partition. Nothing durable is written. A `lastSeenAt` riding the account snapshot was
  considered and rejected: every publish would be a byte change to fold and re-persist, and an
  unpartitioned proxy answers every storage event with a delta and a stamped feed write, so it
  loops without settling, even on one device. Stale devices are therefore _ignored_ at read,
  never tombstoned; the roster grows per device, not per time, and needs no prune.
- **Coordination (P2).** Who writes which partition (`lane-claim`, `lane-free`, `lane-held`,
  `lane-over`). A lane is one partition of one batch; a context asks the room for it,
  everyone not writing on it answers "free", and a holder that is not writing hands it over.
  Of one browser's contexts only the one that leads the batch asks; the slots the others get from
  it travel on a channel of their own, inside the browser
  ([`Postage-Batch-Partitioning.md`](./Postage-Batch-Partitioning.md) §7, the protocol of
  `models/bus-lease`). There is no fallback on Swarm: a context whose connection is not
  confirmed cannot write a partitioned batch. Every context on the bus must answer claims,
  whether it writes or not, so every `AccountBus` gets a `BusLanes`.

### Safari write enablement

With the bus in place the partitioned iframe is a first-class writer:

- The connect popup sends the full `AuthData` — an `account` field carrying the
  **synced-account projection** (`serializeSyncedAccount`: `derivationKey`; no vault, no app
  secrets) plus `networkSettings`. (Sending only derived keys was considered and rejected: the
  encrypted on-Swarm account state contains the `derivationKey` anyway, so holding the derived
  keys is equivalent — derived-only would be defense-in-depth theater.)
- **What the partitioned session is allowed to hold** (#578). The stamp collection is narrowed
  to the batches this app's drive grant names — its `drives` list, every drive for `"all"`, or
  the account default when it has no grant (`stampsReachableByApp`, #862) — at the handover
  AND after every `account-delta` fold, since the publisher is an unpartitioned context that
  sends the whole collection. A session can only ever spend the drives it was granted, so
  every other signer key it held was exposure with no use.

  The `derivationKey` **stays**, and that is the trade-off worth stating rather than leaving
  implicit: the bus derives its topic and envelope key from it (`deriveBusContext`), and the
  partition's published state derives its encryption key and its owner from it
  (`deriveSwarmEncryptionKey` → `backup-key`). A partitioned session cannot write without it.
  So this is least privilege, not a boundary being closed — the iframe is on the SwarmID
  origin, and an unpartitioned proxy reads the same material out of shared storage. What
  changed with #547 is that a partitioned session went from holding no credentials at all to
  holding real ones, in a context embedded by an arbitrary dApp page; narrowing the collection
  reduces what it holds at rest.

  It does **not** bound what script execution in that iframe would yield. The session keeps the
  `derivationKey`, so it can derive the envelope key and read the room — and every
  `account-delta` a publisher sends carries the whole stamp collection, signer keys included,
  because the publisher is unpartitioned and does not know which app each receiver is. Anything
  running there can wait for one message. Narrowing that too means publishing per-app deltas,
  which needs a per-app room; not in scope here, and worth stating so the next reader does not
  mistake this for a boundary.

- `handlePopupMessage` hydrates the projection into an in-memory account view
  (`partitionAccount`) **and keeps the handover itself** under
  `partitionSessionStorageKey(parentOrigin)` — one per dApp origin, since a browser that keys
  the partition by site has same-site dApps share the store (#671) — so a reload restores the
  session instead of re-running the popup (#635). Its own record, not the accounts document: `LocalAccountSchemaV1`
  quarantines vault-less records and the hydrated view carries inert vault placeholders, so
  it could not be stored as an account. The deadline is the same `connectedUntil` the
  unpartitioned path enforces out of shared storage — 30 days by default — and a restored
  session reads the account's published state once, in the background, to catch a revoke made
  while the tab was closed, which reaches it no other way. That read is a revocation check,
  not a fold: everything else still arrives over the bus, and a fold that lands re-persists
  the record so the next reload does not undo it. The iframe keeps its own
  `swarm-id-device-id` — it _is_ a device, named after the dApp it belongs to
  in the roster (#643), and its liveness comes from presence like every other device's; nothing
  expires a device (see Message kinds).
- **What that session PUBLISHES, and why a partial view is safe to publish**
  ([#579](https://github.com/snaha/swarm-id/issues/579)). A partitioned session writes its own
  device-state feed from the same hydrated view — narrowed to this app's reachable stamps, and
  only as current as the last `account-delta` it folded. It is safe because the read fold
  (`foldAccount`) unions every device's view **per id**: a publisher states what it holds and
  never what it lacks, so the stamps the narrowing removed are supplied by the first-party
  context's own feed and cannot be deleted by their absence here. What it does hold cannot
  revive anything either — collections merge per entry on tombstone clocks, so a peer's
  `revokedAt` / `deletedAt` beats the connect-time copy, and the scalars ride per-field clocks
  (`accountNameAt`, `defaultStampAt`, `settingsAt`, `deletedAt`), so a stale rename loses rather than
  clobbers. Pinned by tests in `lib/src/sync/device-state.test.ts` ("a stale, narrowed
  publisher"). Since #568 the view is not frozen for the session either: a delta that lands
  folds in and is re-persisted, so what it publishes is the handover plus every overlap since.
- On successful hydration `uploadMode` flips to `user-stamp` and `ensureCanUpload` passes;
  `storagePartitioned` stays surfaced in `ConnectionInfo` for UI messaging. The download-only
  session that used to exist for a handover without an account projection is gone (#642): the
  projection is required, and that requirement is the check.

### Why this shape

- The socket is needed even for a lone dApp tab: without a confirmed connection a context
  cannot write a partitioned batch at all. Any
  gating of the signaling attach ([#581](https://github.com/snaha/swarm-id/issues/581)) has to
  be weighed against that.
- On Safari, during normal dApp use the iframe is often the **only** live context — so
  correctness must never depend on the bus, only latency does. That is exactly the split
  between durable stores (unchanged) and bus (fast path).
- One code path everywhere: the same bus reaches another device and a partitioned iframe in
  the next tab, on every browser, so Safari stops being a special case. Contexts that share a
  store still converge through its storage events, which the bus does not replace.
- The bus interface is the SWIP-60 seam. Its brokered per-topic model maps 1:1; adopting it
  is a transport adapter, not a redesign.

## What shipped

Each landed as its own PR chain, in this order:

1. **Bus core + BroadcastChannel transport** (`lib/src/bus/`, #547): the `BusTransport`
   interface, the encrypted envelope, account-topic derivation, and `account-delta` wired into
   the existing storage-event plumbing (`handleAccountStorageChange`). Zero new infrastructure.
2. **Signaling service + WebRTC transport** (#547, hardened in #573/#575/#577): a bespoke
   `ws` server (`signaling/`, chosen over Trystero's `ws-relay` because the per-peer relay
   fallback is not in Trystero's protocol and the bespoke server stays dependency-light), the
   DataChannel mesh transport, and the relay fallback. Deployed as the `bus-signaling`
   service in `.do/swarm-id-app.yaml` at `wss://swarm-id.snaha.net/bus`, with the URL baked
   into the UI build as `PUBLIC_BUS_SIGNALING_URL`; `pnpm dev` runs it on port 5520.
3. **Safari write enablement** (#547, #578, #635, #642, #643, #644): the widened `AuthData`
   and `sendSecretToOpener`, hydration in `handlePopupMessage`, the persisted partition
   session, roster naming for partition devices, the tombstone that survives a poll, and the
   removal of the download-only session.
4. **Partition lanes** (#1017; first built as "bus-accelerated leases", #547, a fast path
   beside a lock chunk on Swarm). A context claims a lane with `lane-claim`, naming itself by
   its peer id and the claim by a random round; every other context answers `lane-free` for
   that round unless it is writing on the lane or claiming it under a lower name. The claimant
   holds the lane once everyone has answered or been absent from the room for 8 s (and it
   has itself been in the room that long), and only while its own connection is confirmed
   (a round trip with the server at the server's 2 s tick, never older than 6 s). An answer
   goes to the claimant alone; a holder that is writing answers `lane-held`. `BusLanes` (`lib/src/sync/bus-lease.ts`) runs this for a
   context and answers for lanes it never opened; `BatchWriteCoordinator` decides when to ask
   and when a holder is busy.

   **Scoped to the batch** (#589). Every lane message carries a `batchId` and a `partition`: a
   session writing several drives runs one coordinator per drive, each with its own lanes
   (#862), and a holder on batch X and a claimant on batch Y contend for nothing.

   **A claim is gentle first.** `gentle: true` asks only whether the lane is held at all, so a
   newcomer takes a free lane before any holder is asked to move. A holder that keeps its
   lane says so (`lane-held`), and a claimant asks one to hand over only once every lane has
   answered that way: a peer that has merely not answered yet is not mistaken for a holder.

   **A claim that is over says so.** `lane-over` goes to everyone when a claim is given up, or when
   the lane it took is let go (`held`). Whoever answered that claim "free" learns that the answer
   can no longer be used, which is what lets a browser's next leader go on with the uploads of the
   one before (`docs/BatchWriteCoordinator.md`). A lost one costs such an upload, no more.

5. **The SwarmID tab as a bus peer** (#608, #610, #631): it publishes a delta on every account
   mutation, and folds a peer's into **shared storage**
   (`ui/src/lib/stores/account-delta.ts`). The second half is what reaches a device's
   _unpartitioned_ contexts at all: they converge through `storage` events, and no storage
   event crosses a device boundary, so before this a revoke on device A never reached device
   B's proxy iframe. The fold is the one beside it for the Swarm read path — the shared LWW
   primitives, then `applyRefreshed`, whose `skipSync` is also the echo guard: a change folded
   FROM a peer is never published back at it (the proxy states the same rule as
   `source === "bus"`).

   The fold is scoped to the room's own account: a delta naming a different one is dropped,
   as it is in the proxy. The topic is derived from the account key, so this is belt and
   braces — but without it a peer holding one account's room keys could write into another
   account co-resident on the device.

   The same shell runs _inside_ the proxy iframe, so a fold happens there too, beside the
   proxy — and the storage manager tells other instances in the same window about every
   write (`notifySameWindow`). A `skipSync` write carries that fact
   (`StorageChange.noRepublish`), and the proxy reconciles it as it would a bus delta,
   without publishing: republishing a fold stamped a fresh snapshot clock on every hop, and
   two devices publishing at each other every few seconds was the result
   ([#707](https://github.com/snaha/swarm-id/issues/707)).

   One echo does survive, bounded: with a SwarmID tab open beside a dApp tab, the tab's fold
   reaches the _unpartitioned_ proxy iframe as a cross-window `storage` event, which carries
   no origin, and that iframe republishes the merged snapshot (`schedulePublish("change")`).
   It terminates after that one round trip — LWW converges, and an identical-bytes `setItem`
   fires no further storage event — so it is a trailing confirmation of the merge, not a
   loop. This is also why nothing on the bus may stamp a fresh clock into the snapshot on
   every publish: it would turn that one round trip into a loop (see Presence).

6. **Presence** (#655): the heartbeat above, in the proxy and the SwarmID tab, feeding the
   dev device list's Online badge.

### Not yet

- **SWIP-60 transport adapter**, once bee/bee-js release it
  ([#571](https://github.com/snaha/swarm-id/issues/571)).
- **Replay protection** ([#604](https://github.com/snaha/swarm-id/issues/604)): envelopes carry no
  replay nonce or timestamp (they do carry a per-message AES-GCM IV — a nonce in the cryptographic
  sense, fresh per encryption, which is not what stops a replay), and nothing durable tracks what
  has been seen. Checked per kind, worst first:

  | kind             | reaches the relay? | what a replay does                                                                                                                                            |
  | ---------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `lane-claim`     | yes                | an idle holder hands its lane to a claimant that is no longer asking, and takes one again on its next upload: one claim and one pointer read. No Swarm write. |
  | `lane-free`      | yes                | nothing: an answer counts only for the claim round it names, and rounds are random                                                                            |
  | `lane-held`      | yes                | nothing that matters: a claimant asks a holder to move a little earlier or later                                                                              |
  | `lane-over`      | yes                | nothing: a claim that is over stays over                                                                                                                      |
  | `lane-seq`       | yes                | nothing: a receiver keeps the highest entry it heard, and a replayed one is no higher                                                                         |
  | `lane-seq-known` | yes                | nothing: its sender did hear of that entry, and goes on knowing it                                                                                            |
  | `presence`       | yes                | the receiver stamps its own clock, so a replay keeps a departed device "Online" in the dev list for the 3-minute window                                       |
  | `account-delta`  | yes                | inert up to the one bounded echo described above\*                                                                                                            |

  \* The `account-delta` echo: LWW converges and a replayed tombstone re-applies itself, but the
  SwarmID tab's fold always commits, so the _first_ replay of a stale snapshot can change serialized
  bytes → a real storage event → the one-round-trip republish above (a bus delta, plus a stamped feed
  write if a partition is held). Self-limiting: the second identical replay writes identical bytes.
  A timed `presence` replay is the same denial as a withheld `peer-left`, which the threat model
  below already covers.

  Server-originated frames (`welcome`, `peer-joined`, `peer-left`, `pong`, `tick`) are not
  envelopes and are not in that table: they are the server's word, trusted from it by
  construction. That trust now carries the partition lanes: a server that hid a present context
  from another, or kept a dead one in the room, could make two contexts hold one lane or keep a
  lane taken. Mitigating that needs the membership itself to be verifiable, which is a different
  transport (SWIP-60, #571).

  **Who can replay.** The room topic and the envelope key both derive from `derivationKey`
  (`bus-context.ts`), so anything that can join the room already holds the account. The replayer is
  therefore the signaling server or a WSS MITM — a party that can already deny writing outright by
  dropping frames, which is cheaper and more effective than replaying one.

  **Why a replay window is not built.** A `{ sentAt, message }` wrapper reintroduces clock skew
  into a design that avoided it on purpose, and the window has to be generous enough for a hidden
  tab's throttled timers, which still admits an immediate replay. Revisit with SWIP-60 (#571).

- **Gating the signaling attach** ([#581](https://github.com/snaha/swarm-id/issues/581)) — see
  Why this shape.

## Verification

Done:

- Unit (Vitest, TDD): envelope encryption/schema, "delta merged over bus ≡ delta merged from
  feed payload", the lane protocol and the coordinator on it, partitioned hydration and the persisted session, presence (the tracker; the proxy
  beats on join and per interval and stops on destroy; the SwarmID tab beats and lists a peer). The relay tests run the real signaling
  server; WebRTC is faked.
- Playwright e2e over the real signaling server (`ui/tests/bus-propagation.test.ts`, #569): a
  genuinely partitioned proxy iframe — the demo browsed under a loopback literal while the proxy
  origin stays `localhost`, so the two are cross-site — reached by an app removal published from
  the SwarmID tab, by a **rename** made on another device (the metadata scalars fold on their
  per-field clocks since #610), and by a partitioned connect whose upload round-trips; and a
  change on one device landing in another device's stored account. The partition itself is
  asserted first, because Playwright's default chromium args turn third-party storage
  partitioning off and a suite that skips that check proves nothing.
- Presence on the local rig (2026-09-02, two browser contexts on one account): each device
  shows the other online 25 s after it joins (the first interval beat plus the dev list's 5 s
  tick) and drops it when the presence window lapses after its tab closes — 60 s when this was
  measured, three minutes since the window widened to survive a throttled background tab.
- Three devices on two partitions and two devices on two drives, in real browsers over the
  real signaling server (`ui/tests/three-devices.test.ts`, `two-drives.test.ts`): a handover on
  request, a reload, a second tab, a disconnect and a closed tab, each ending on "no two
  contexts hold one partition".
- Real Safari (iOS 18.7 / Safari 26.6, against the DO deployment, #584): ITP partitions the
  iframe, the connect popup's `window.opener` `postMessage` reaches it, the hydrated view
  builds a working stamper, a chunk uploads and reads back byte-identical, and the device id
  holds across a reload. A private window passes the same five checks, with its own device id,
  discarded when the window closes.
- Chrome, Firefox and Safari run through the connect flow by hand, on desktop and mobile: the
  basis for the browser claim on the docs site's Introduction. The Safari entry above is the one
  with a written record.
- What a device is in Safari (2026-12-18): the measurement under "What one device is" above.
  The device scenarios also run in WebKit with its storage partitioned as Safari's is
  (`DEVICE_BROWSERS=webkit-partitioned`, `ui/tests/webkit-partitioned.ts`), by hand and not in CI.

Not yet written:

- Whether a dormant account's partitioned storage survives ITP's ~30-day window
  ([#659](https://github.com/snaha/swarm-id/issues/659)) — two loads in one sitting say
  nothing about it. Nothing in the bus depends on the answer now that stale devices are
  ignored rather than removed.

## Known gaps

- **A room is one protocol version.** A claimant waits for every member of its room, so a
  member that speaks another lane protocol would block every lane. The room topic's label
  names the protocol (`bus-context.ts`), which puts such a build in a room of its own:
  nothing is corrupted, and the two do not see each other live until both run the same
  build ([`decisions.md`](./decisions.md), 2026-11-18).
- A revocation made while a dApp partition is **closed** is not pushed to it: the room has no
  mailbox. Since #635 the popup re-handshake is no longer what catches it either — a restored
  session reads the account's published state once instead, and ends itself on an end newer
  than its own connection. Three holes remain, all fail-open by choice (failing closed would
  make every offline load a logout): a session restored while the gateway is **unreachable**
  stays up; an account that has **never published** — no drive, so no feed to read — has
  nothing to check against; and a published state with **no entry for the app** says nothing,
  which also covers a removal held only by a device whose feed could not be read
  ([#1148](https://github.com/snaha/swarm-id/issues/1148)). Either way the revoke waits for the
  next live overlap on the bus.
- That check asks only whether the connection ENDED — a `revokedAt` (Remove) or a
  `disconnectedAt` (Disconnect) newer than the connection the session came from. A **rotated
  signer key or moved default stamp** made while the tab was closed is not adopted on restore;
  the session comes up on the handed-over view and corrects at the next live overlap. Changes
  that arrive while it IS live are folded and re-persisted, so they survive a reload.
- **Network settings do not reach a partitioned session at all.** The Bee node and RPC URLs are
  browser-local (`swarm-id-network-settings`), not account state, so they ride the connect
  handover and nothing refreshes them: a node changed in the first-party SwarmID tab is picked up
  at the next connect. Deliberately out of scope for the bus — the settings are per-browser, and a
  peer's copy would be as meaningless as its session deadline. The proxy's `storage` listener for
  that key is skipped while partitioned, since the store it would re-read is the partition's own
  and holds nothing: loading it would silently reset the session to the public gateway and the
  default RPC ([#580](https://github.com/snaha/swarm-id/issues/580)).
- Without TURN, WebRTC will not connect across restrictive NATs; those pairs fall back to the
  signaling-server relay.
- A newcomer's join-time presence beat is dropped (its socket has no peers yet), so remote
  peers first count it at its first interval beat, up to 20 s later. Its own view of the room
  fills in the same way. Only the Online badge is late by it.
- A departure is only as prompt as the socket's close. A tab closed normally produces one at
  once; a crashed peer or a dropped network waits for the server to reap the socket: four
  missed ticks (8 s) for a peer that stopped answering, the ping cycle for a half-open
  connection. The partition such a peer held is free 8 s after the room saw it go.
- Safari (ITP) deletes script-writable storage for sites without first-party user
  interaction. The window is **30 operational days** by default since a Feb 2024 WebKit
  change ([`DataRemovalFrequency`](https://github.com/WebKit/WebKit/commit/45061230013728ec9c4900b01b12af26dc592b4b));
  the widely-cited 7 days now applies only to sites reached cross-site with unfiltered
  link decoration from a classified domain (webkit.org's docs predate the change).
  Impact here: partitioned iframe storage is re-seeded per popup handshake (harmless),
  and every Safari connect is a first-party click in the popup that resets the trusted
  domain's clock. The residual risk is a **dormant local account's vault**
  (`encryptedSeed`, the only copy of the seed) after >30 operational days with no
  connect; synced accounts restore from Swarm.
  **`navigator.storage.persist()` is NOT a mitigation** (checked against WebKit source,
  2026-08): WebKit grants it only to origins _already exempt_ from ITP deletion
  (home-screen/Dock web apps, app-bound/MDM domains — exemption is the grant's
  precondition, not its effect;
  [`fb634d8`](https://github.com/WebKit/WebKit/commit/fb634d8ebf1e903515286602488a23367c6a1e61)),
  it returns `false` unconditionally in cross-origin (partitioned) iframes, and the ITP
  deletion path never consults the persisted marker (it only shields quota-pressure
  eviction). The only real escape hatches: recent first-party interaction, or installing
  the trusted domain as a home-screen/Dock web app.

## Appendix — alternatives considered

| Option                                                                 | Verdict                                                                                                                                                                      |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Storage Access API (non-cookie extension), FedCM, Partitioned Popins   | No Safari implementation or timeline; cookie-only SAA also demands a prior first-party visit + gesture + prompt. Dead end.                                                   |
| "Safari iframe as a device" over Swarm feeds alone                     | Sound for synced accounts and kept as the durable layer, but excludes local accounts (P1) and inherits the slow lease UX unaccelerated (P2).                                 |
| Third-party store-and-forward relays (Nostr NIP-78, public MQTT, Waku) | Right semantics, wrong dependency: no guarantees from unrelated networks (Nostr), test-only ToS (public MQTT), heavy/pre-1.0/mid-rebrand (Waku → Logos). Rejected.           |
| Popup performs all writes (Coinbase keys.coinbase.com model)           | Keeps keys first-party but costs a visible popup per upload session, fights popup blockers/gesture rules, and iOS popup lifetimes are fragile.                               |
| PSS / GSOC subscribe in the browser                                    | Receiving requires operating a full node in the mined neighborhood; GSOC is a doorbell (last message only), not a mailbox. Revisit as a doorbell once we run infrastructure. |
| WebRTC as the _primary_ channel                                        | No store-and-forward, so unusable alone; adopted instead as the live fast path over durable stores — which is this design.                                                   |
| A retained-message mailbox on the signaling server                     | Considered in the original design so a change could reach a closed partition; never built. The restore-time revocation read (#635) covers the case that mattered.            |
