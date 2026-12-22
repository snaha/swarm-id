# Account state — the nested account document and how it converges across devices

Status: **implemented.** This describes the current account-state model and its multi-device sync. The
_write coordination_ it rides on (the context that leads its browser + the lane it holds) is documented separately in
[`BatchWriteCoordinator.md`](./BatchWriteCoordinator.md); the postage partitioning scheme it shares a
batch with is in [`Postage-Batch-Partitioning.md`](./Postage-Batch-Partitioning.md); the live channel
that carries the same snapshot between the account's open contexts ahead of the feeds is in
[`Account-Bus.md`](./Account-Bus.md).

## What it is

An **account is one nested document of record**: it owns its devices, connected apps, postage stamps, and
settings inline (no separate per-collection storage keys, no pointers). That document is persisted locally
(`serializeAccount`, `lib/src/utils/storage-managers.ts`) and synced across a user's devices over Swarm so
every device converges on the same account state.

Sync is **per-device feeds folded on read**, not a single shared document:

- each device publishes its **own full current view** to its **own** epoch feed — no shared SOC address,
  so no read-merge-rewrite and no write contention between devices;
- an append-only **roster** records which devices exist (discovery);
- a reader **folds** the roster + every device's latest view into one converged account using
  last-writer-wins (LWW) merges with tombstones.

There is no central authority and no Byzantine tolerance — see [Assumptions](#assumptions).

The feeds are the durable path, not the only one. Every live context of the account is also a peer on
the **account bus** ([`Account-Bus.md`](./Account-Bus.md)): the SwarmID tab publishes an `account-delta`
on every mutation and the proxy iframe on every storage change, and a receiver folds it with the same
LWW primitives a feed payload gets. The bus makes live peers converge in a round trip; the feeds are what
a device that was closed reads when it comes back.

## The account document

The document splits in two, and the split is the model:

- **`SyncedAccountSchemaV1`** (`lib/src/schemas.ts`) — the **portable** projection: every field that
  may travel off the device, and nothing device-local. This is what the device-state feeds and the
  account bus carry, and what a backup file holds.
- **`LocalAccountSchemaV1`** (`schemas.ts`) — what **localStorage** holds, a union of two arms:
  _signed-in_ is the synced projection plus the device-local vault (`access` + `encryptedSeed`);
  _signed-out_ is the minimal remnant (display fields + vault + `signedOutAt`), its synced state
  surviving only as the encrypted `encryptedState` blob. `Account` (`schemas.ts`) is that union's
  type — narrow it with `isSignedOutAccount`.

The vault never leaves the device, so it is no part of what syncs. The table below is the **synced**
projection; `serializeAccount` writes it plus the local tail to storage.

| Field                                                        | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`, `name`, `createdAt`                                    | there is exactly one kind of account — a BIP-39 seed account, no `type` discriminant. **How** the seed is protected on this device is the vault's `access` (`AccessMethodSchemaV1`: `passkey` / `eth-wallet` / `password`), which is device-local and therefore not here                                                                                                                                                                         |
| `derivationKey`, `publicKey`                                 | `derivationKey` is the shared account key every device holds (see Assumptions)                                                                                                                                                                                                                                                                                                                                                                   |
| `devices: Device[]`                                          | each: `deviceId, name, createdAt, lastSignedInAt`, rename clock `nameUpdatedAt?`, tombstone `removedAt?`                                                                                                                                                                                                                                                                                                                                         |
| `connectedApps: ConnectedApp[]`                              | each: app fields, optional `drives` grant (a batch list or `"all"`) the pinned sharing switches `dataSharing?` / `writeAccess?` the app's own `sessionDuration?` and the choice to use the app's own storage `appStorage?`, each on its own clock (`drivesAt`, `dataSharingAt`, `writeAccessAt`, `sessionDurationAt`, `appStorageAt`), `offersStorage?` (the app offered storage at its last connect), `disconnectedAt?`, tombstone `revokedAt?` |
| `postageStamps: PostageStamp[]`                              | account-owned set; each: stamp fields + `createdAt`, drive `kind?` (`"scratch"`, else regular), node-state edit clock `updatedAt?` (dilute / top-up), rename clock `nameUpdatedAt?`, tombstone `deletedAt?`                                                                                                                                                                                                                                      |
| `defaultPostageStampBatchID`                                 | the account's default batch (stores account data; default for app uploads)                                                                                                                                                                                                                                                                                                                                                                       |
| `settings`                                                   | e.g. `appSessionDuration`                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `deleted`                                                    | the account was deleted (optional; absent = never). A peer whose fold lets `true` win forgets the account; a restore writes `false` on a fresh clock to bring it back — see [Account deletion](#account-deletion)                                                                                                                                                                                                                                |
| `accountNameAt`, `defaultStampAt`, `settingsAt`, `deletedAt` | **per-field LWW clocks** for the four scalars above (optional; fall back to the account's `createdAt` — never a fresh timestamp, which would let a device that never touched the field clobber a peer's edit)                                                                                                                                                                                                                                    |
| `partitionCount`, `lastModified`                             | partition count for the shared batch; local modified clock                                                                                                                                                                                                                                                                                                                                                                                       |

Collections converge by **per-entry tombstones** (`removedAt` / `revokedAt` / `deletedAt` on a stamp);
the four scalars converge by **per-field LWW** using their `*At` clocks. (The account's `deletedAt` is
the clock of its `deleted` scalar — not a tombstone: the record keeps every field.) Tombstones are kept in the document (so a
delete propagates), not dropped.

## Position in the stack

```
                       ┌──────────────────────── per account (one shared owner) ────────────────────────┐
  discovery   ────────▶│  Roster feed        swarm-id-roster-v1:<accountId>     (sequential, append-only) │  RARE writes
   (rare)              │     device d appends only its own Device record at the next free index          │  (membership only)
                       ├───────────────────────────────────────────────────────────────────────────────┤
  hot path    ────────▶│  Device-state feed  swarm-id-devstate-v1:<accountId>:<deviceId>   (epoch feed)   │  FREQUENT writes,
   (per device)        │     latest pointer = that device's FULL current view (apps/stamps/scalars)       │  NO cross-device contention
                       └───────────────────────────────────────────────────────────────────────────────┘
  read        ────────▶  foldAccountFromSwarm = read roster → read each non-removed device's latest view
                          (in parallel) → foldAccount(views, rosterDevices)  → converged account
```

All feeds share **one owner** — the account backup key,
`deriveSecret(deriveSwarmEncryptionKey(derivationKey), "backup-key")` (same owner as the partition lock
SOCs). Feeds are distinguished by **topic**, not by signer; this is safe because every device is the same
user and already holds `derivationKey`. Payloads are encrypted with the swarm encryption key.

### Roster feed — `device-roster.ts`

`ROSTER_TOPIC_PREFIX = "swarm-id-roster-v1"`, a **sequential append-only** feed. Each device appends ONLY
its own `Device` record at the next free index, so a concurrent announce can never clobber a peer's entry
(worst case: two devices race the same fresh index; one append is re-added on its next sync). `readRoster`
scans in **parallel windows**, folding the present entries by `deviceId` via
`mergeDevicesList` and skipping a transient gateway hole inside a window (only a fully-empty window means
end-of-feed). A **cold** scan (restore, first-ever fold) probes a full `ROSTER_SCAN_WINDOW` (16) as its
stop margin. A **warm** one reads the memoised known length `[0..known)` as one window — all expected
hits, so cheap — and probes only `ROSTER_TAIL_PROBES` (2) slots past it to spot new appends: absent-slot
probes are the expensive kind (Bee has no fast authoritative 404), and a transient 404 in the tail can at
worst delay discovering a _brand-new_ device until the next fold, never drop a known one
([#400](https://github.com/snaha/swarm-id/issues/400)). The memo is a monotonic lower bound (the roster is
append-only, so a once-seen length can never overshoot), mirrored to localStorage where available so a
page reload's first fold is warm too.

`ensureInRoster` appends only when the device is absent or its `removedAt` state changed —
keeping the roster a rare, membership-only write. (Replaced an earlier mutable registry doc that a caching
gateway could clobber.)

### Device-state feed — `device-state.ts`

`DEVICE_STATE_TOPIC_PREFIX = "swarm-id-devstate-v1"`, an **epoch feed** (`BasicEpochUpdater` /
`AsyncEpochFinder`, latest-pointer). Payload `DeviceStateSnapshotSchemaV1`: `connectedApps`,
`postageStamps` (with their tombstones), the four scalars as clocked `{ value, at }`, plus account
immutables ridden here so the fold can reconstruct them without a shared doc (`accountPublicKey`,
`accountCreatedAt`, `partitionCount`). Each device writes its **full merged view** to its **own** feed on a
local mutation — never on a read/fold — so write amplification is bounded and the fold is idempotent.

## Write path

Both writers go through `BatchWriteCoordinator.withWrite` (the leading context + its lane) →
`publishDeviceState` (`writeDeviceState` = upload the encrypted snapshot blob + advance this device's epoch
feed; then `onChunksUploaded` utilisation hook; then `ensureInRoster`):

- **Oneshot (SwarmID UI)** — `sync-account.ts`: `getAccountStateSnapshot` → `accountStateToDeviceView` →
  `coordinator.withWrite(target => publishDeviceState({ …, view, target, onChunksUploaded }), { wait: "skip" })`.
- **Persistent (proxy)** — `swarm-id-proxy.ts`: `schedulePublish` (debounced) on two triggers —
  `"acquired"` (`onLeaseAcquired`, announces a newly-joining device) and `"change"` (a local
  identity/stamp/rename delta) — runs `runAccountStatePublish` → `buildAccountStateSnapshotForPublish` →
  `publishDeviceState` via the coordinator. `refreshDeviceRegistryFromSwarm` uses `readRoster` to keep the
  known-device set current.

Because a device only ever writes its own feed, there is no merge-read-rewrite and no verify-won retry; the
partition lease still keeps two devices' writes slot-disjoint on the shared batch.

## Read path

`foldAccountFromSwarm({ bee, derivationKey, accountId })` (`fold-account-from-swarm.ts`): derive the
owner/encryption key → `readRoster` (empty ⇒ `undefined`, i.e. "no backup") → read each non-removed
device's latest view **in parallel** (`Promise.all`) → `foldAccount(views, rosterDevices)`. Two callers:

- **Restore (a new device signing in)** — ui `sign-back-in.ts` and the import page →
  `foldedToSyncedAccount` → the account record the sign-in/import flow stores.
- **Refresh (an existing device)** — ui `refresh-account-from-swarm.ts` → merge the folded remote
  into the local account (`mergeConnectedApps` / `mergePostageStamps` / `mergeDevicesList` + `mergeDevices`
  to keep self first-class) → `accountsStore.applyRefreshed(...)` with `skipSync`; the four scalars are
  applied by per-field LWW (folded `at` > local `*At`).
- **A peer's bus delta** — the same fold, fed from the bus instead of Swarm: `applyAccountDelta`
  (`ui/src/lib/stores/account-delta.ts` for the SwarmID tab and shared storage; `swarm-id-proxy.ts` for
  a partitioned iframe's in-memory view). `skipSync` is also the echo guard there: a change folded from a
  peer is never published back at it.

`foldAccount` (`device-state.ts`) merges the collections with the primitives below and resolves each scalar
by `pickLatest` (per-field LWW), exposing the winning `*At`; `devices` come from the roster; account
immutables come from any view.

## Convergence rules — `merge-snapshot.ts`

| Collection     | Merge function       | Recency clock                                               | Tombstone   |
| -------------- | -------------------- | ----------------------------------------------------------- | ----------- |
| postage stamps | `mergePostageStamps` | `max(deletedAt ?? 0, updatedAt ?? 0, createdAt)`            | `deletedAt` |
| devices        | `mergeDevicesList`   | `max(removedAt ?? 0, lastSignedInAt)`                       | `removedAt` |
| connected apps | `mergeConnectedApps` | `max(revokedAt ?? 0, disconnectedAt ?? 0, lastConnectedAt)` | `revokedAt` |

Last-writer-wins by recency; tombstones are retained and a later activity with a larger clock resurrects an
entry (e.g. a removed device re-signing in). The recency clock is built from the fields that state
membership — or that act on the thing itself, as a stamp's `updatedAt` does (a dilute or top-up on the
batch) — never from a general "last edit" one: a device's name and a stamp's name (each `nameUpdatedAt`)
and each field of an app's grant (`drivesAt` for the drives, `GRANT_CLOCKS`) ride their own clock and overlay onto the
winner, because each is an edit that says nothing about whether the entry still belongs. Ranking a connected app
on one clock every write bumped let a drive picked on a stale copy outrank a revoke made elsewhere and
restore the credential it had cleared ([#681](https://github.com/snaha/swarm-id/issues/681)). Scalars (`accountName`, `defaultPostageStampBatchID`,
`settings`) converge by per-field LWW on their `*At` clocks, so concurrent changes to _different_ scalars
on different devices both survive.

## Account deletion

Deleting an account sets the fourth scalar, `deleted`, to `true`. It is not a tombstone on the
account's entries: drives and devices stay live, because the marker is published through the
default drive and the fold skips a removed device's view.

- **The deleting device** (`tearDownAccount`, `ui/src/lib/delete-account.ts`) marks the account,
  **awaits** its feed publish, revokes every connected app, sends an account-bus delta, and only
  then removes the record. The bus goes last because live peers forget the account the moment its
  delta lands; the revokes wait for the publish so a failed attempt leaves apps connected. A failed
  or skipped publish (every partition held) takes the marker back on a newer clock and keeps the
  account. Without a live default drive no device can read the account from Swarm, so the feed
  publish is skipped and the bus alone carries the deletion.
- **A marker found at load** is a teardown the page closed on, and is taken back the same way. If
  the page closed after the feed publish landed, during the bus step, the account reappears on that
  device; deleting it again finishes the job.
- **A peer** that folds a winning `true`, from the bus or a Swarm refresh, removes the account and
  says "This account was deleted on another device". `applyRefreshed` reports only the transition
  from live to deleted, so the deleting device never treats its own deletion as news.
- **A restore**, recovery phrase or sign-back-in, writes `deleted: false` on a fresh clock
  (`reclaimed`, `ui/src/lib/account-deleted.ts`). Every restore does, since a sign-back-in from the
  local snapshot cannot see a deletion made while it was signed out. Kept drives come back with it.

**Offline devices.** A device that is closed during the deletion can only learn of it from the feed,
which lives on the default drive. Once that drive expires the feed can no longer be read, and a
device that comes back after that keeps the account. The window is the default drive's remaining
lifespan: one to two days when the deletion dilutes it, its natural lifespan when its data is kept
or it cannot be diluted, and none at all when there is no live default drive.

## Assumptions

1. **Cooperative, non-malicious devices.** Every device belongs to one user and holds `derivationKey`, so
   any device can sign any of the account's feeds. The scheme guarantees **convergence, not BFT** — a
   device that holds the key but ignores the protocol can corrupt state; defending against that is out of
   scope. This is what lets all feeds share one owner and be distinguished by topic.
2. **Loosely-synchronized clocks (~seconds).** The LWW merges lean on wall-clock timestamps; devices
   must agree to within a few seconds. A lane's hold counts elapsed time only, and needs clocks that
   run at about the same rate (`models/bus-lease`).
3. **Adding/removing a device is far rarer than using existing ones.** The roster is touched only on a
   membership change; the per-device state feeds carry all high-frequency data. So the residual gateway
   latency for a _fresh_ roster entry (a newly-added device becoming discoverable within ~a minute) is
   acceptable, while already-known devices are immediate.

## Retired / legacy

The earlier model published one **shared** account-state snapshot feed (`swarm-id-backup-v1:account`) via
`publishAccountState`, using a read-merge-rewrite + `verifyWon` retry loop to arbitrate concurrent writers.
That is **gone** — replaced by the per-device feeds above, and so is `publish-account-state.ts`. It had
survived only to keep `ACCOUNT_SYNC_TOPIC_PREFIX` / `accountSyncTopic` alive for a test asserting the
legacy feed is never written; with no writer left to regress into, the module and that assertion went
too (#662).

## Files & tests

| File                                           | Role                                                                             |
| ---------------------------------------------- | -------------------------------------------------------------------------------- |
| `lib/src/sync/device-state.ts`                 | Per-device state feed: write/read, `accountStateToDeviceView`, `foldAccount`     |
| `lib/src/sync/device-roster.ts`                | Append-only roster: `readRoster`, `ensureInRoster`                               |
| `lib/src/sync/fold-account-from-swarm.ts`      | `foldAccountFromSwarm` (roster + parallel device-feed reads)                     |
| `lib/src/sync/merge-snapshot.ts`               | LWW + tombstone merge primitives                                                 |
| `lib/src/sync/sync-account.ts`                 | Oneshot publish (SwarmID UI)                                                     |
| `lib/src/swarm-id-proxy.ts`                    | Persistent publish (`runAccountStatePublish`) + triggers                         |
| `lib/src/utils/storage-managers.ts`            | `serializeAccount` (local persistence)                                           |
| `lib/src/bus/account-delta.ts`                 | The wire form of a snapshot on the bus (session fields stripped) and its restore |
| `ui/src/lib/stores/account-bus.ts`             | The SwarmID tab as a bus peer: publishes on mutation, folds a peer's delta       |
| `ui/src/lib/stores/account-delta.ts`           | `applyAccountDelta` → `applyRefreshed` with `skipSync`                           |
| `ui/src/lib/dev/refresh-account-from-swarm.ts` | Refresh an existing device → `applyRefreshed`                                    |
| `ui/src/lib/stores/accounts.svelte.ts`         | `applyRefreshed`, per-field scalar setters/clocks                                |

Tests: `merge-snapshot.test.ts`, `device-state.test.ts`, `device-roster.test.ts`, `sync-account.test.ts`
(unit/CI), and the opt-in live suite `lib/test/live/` (`per-device-sync`, `per-device-sync-3`:
cross-device convergence, tombstone propagation, and resurrection).
