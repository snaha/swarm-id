# Decisions

Architecture and product decisions, newest first. One entry per decision: the
context in a line or two, the decision, and why. Append only; a reversed
decision gets a new entry that names the old one. Code comments describe the
present and may point at an issue or PR; the reasons live here.

A PR that makes or changes a decision adds the entry in the same PR.

## 2026-12-30 A release is tested on its pull request

**Context.** Before a release the device and streaming suites ran only once the release PR was merged
and the tag cut, which was late to learn of a failure and held the publish up for twenty minutes. The
release PR itself had no checks until someone approved them.

**Decision.** Each time release-please updates the release PR, `release.yml` starts the device suite
in all three browsers, the streaming suite and the checks other pull requests get on its branch.
After the merge a suite runs again, the device suite in Chromium, only if it did not pass there with
the same git tree. release-please has `always-update` on, so that the branch follows `main`.

**Why.** `release.yml` starts the runs because those of a pull request opened with `GITHUB_TOKEN`
wait for someone to approve them. Without `always-update` a commit that is not in the changelog
leaves the release branch behind, and the run there would test other code than the release.

## 2026-12-30 The device suite runs in three browsers every night

**Context.** CI ran the device suite in Chromium alone. #1204 had a bug that only a browser with
apps' storage apart shows, found by running `webkit-partitioned` by hand.

**Decision.** The nightly and manual runs take the whole suite in Chromium, Firefox and WebKit with
its storage partitioned. Pull requests run Chromium alone. In CI a failed WebKit test runs once more,
and a pass then is reported as flaky. Real Safari stays a check by hand.

**Why.** Partitioned storage is a path of its own through the code, and Chromium never takes it. One
WebKit test on every pull request was tried and dropped: it passed while the whole suite failed.
Playwright's WebKit on Linux at times crashes its network process in the middle of the run, which
fails whichever test is loading a page. Playwright cannot drive Safari, and the Bee cluster needs
Docker, which GitHub's Apple silicon runners do not support.

## 2026-12-27 Swarm ID works out a drive's used share itself, and writes nothing for it

**Context.** The share came from Swarm ID's own account sync: for the default drive alone, and only
when the site synced. A drive that apps fill read 0% (#1176). Having the proxy write it to the
account record after each upload was tried in #1204 and dropped: each rise is a storage event in the
account's other tabs, which cannot tell it from any other change and schedule a publish.

**Decision.** The open Swarm ID tab reads the counters this browser saved, for every drive of the
current account: on load, and again when a context says on a `BroadcastChannel` that it saved some.
The app is told its drives' share from the same counters. Where apps keep their storage apart, the
tab reads what the lanes published instead: it searches on load and once more 75 seconds later, and
then reads the entry a `lane-seq` names, without a search. That replaces the read at each account sync (the 2026-12-18 entry below), and
other browsers still read nothing from the node.

The figure is kept in memory and goes out with the next change that is saved or published. It only
rises: a merge takes the higher of two copies, whichever record wins, and a resize rescales it.

**Why.** The counters and the channel live in the same storage partition, so who hears that rows were
saved can read them. Measured on 2026-12-27 with an iframe under another port of `localhost`:
Chromium 143 shares `localStorage` and IndexedDB with the origin's own page, and WebKit 26.0 with
partitioning on shares neither. Only Playwright's stock WebKit shares the first and not the second,
and no browser people use does, so the bus carries no question about counters. The figure never
falls because it is the fullest bucket of one lane, and the other lane may be fuller.

The second search is for a page opened right after an upload: the writer asked for the entry's
address before it wrote there, and the node reports it absent for a minute (the 2026-12-11 entry
below). Seen on the local cluster, where a page opened 1.3 s after the write went on showing 0%.

## 2026-12-21 An entry is named the newest only by who wrote it or was told so

**Context.** A holder that hands its lane over names its entry as `exact`, and the next holder
then reads no pointer entry (the 2026-12-11 entry below). A holder that found its entry by a search
and published nothing said `exact` too. A search can end below an entry a node reports absent, and
the next holder inherited that low entry without a search of its own.

**Decision.** `LaneState` says `exact` only for an entry it wrote, or resumed from a holder that
said `exact`. A resume also looks at the browser's store again before it returns, and refuses when
another context published while it read; the store keeps the newer of two entries.

**Why.** "Nothing follows this entry" is known by the context that wrote it, and a search does not
establish it. The cost is one search by whoever takes the lane after a hold that published nothing.

## 2026-12-19 A feed manifest is always a Sequence one

**Context.** `client.feed.createManifest` took `feedType: "Epoch"` and wrote it into the manifest.
Bee resolves only Sequence feeds (`pkg/feeds/factory`, 2.8.4), so `/bzz` answers 404 for such a
manifest, and a manifest has no other use (#1228).

**Decision.** The option is gone, and the manifest names a Sequence feed. Epoch feeds stay as they
are: their readers and writers work on chunks and never go through `/bzz`.

**Why.** An option whose other value cannot work is a way to write a manifest nothing can read.

## 2026-12-19 A device is one storage partition of the identity origin

**Context.** "Device", "browser" and "install" were used for the same thing, and the documents said a
partitioned iframe's store is shared by the apps of one site (the #671 entry below). Measured on
2026-12-18, in WebKit 26.0 with partitioning on and in Safari 27.2 on an iPhone: the store follows
the embedding page's origin. Tabs of one app share it; another origin of the same host does not.

**Decision.** A device is whatever shares one `swarm-id-device-id`: one storage partition of the
identity origin. That is a browser profile where apps are same-site, and in Safari the identity
site's pages plus one device per app origin. `docs/Account-Bus.md` ("What one device is, and how
its contexts talk") defines it and records what was measured, Web Locks included; the other
documents point there, and the docs site states the model without the measurements. Keys that must be per app stay per origin, which is right under either keying.

**Why.** One lane per device (#1178) is only as clear as "device" is. The definition is the one the
code already had: the lock, the slot channel and the device id all live in the partition.

## 2026-12-18 Where apps keep their storage apart, a drive's used share is read from Swarm

**Context.** The identity site works out a drive's used share from the counters saved in its
IndexedDB. In Safari an app's iframe saves them in a store of its own, so the share missed what apps
uploaded (#1215).

**Decision.** The connect popup marks the browser (`swarm-id-app-storage-apart`) when it hands a
session to an iframe that cannot read its store. With the mark, each sync also reads what both lanes
published, in the background, and shows the fuller figure. Other browsers do not read.

**Why.** Reading a lane's published counter means asking the node for entries that are not there,
and it says so slowly: 2.2 to 2.6 s and 11 requests a lane through the public gateway, against a
local read. Only the browser with the problem pays.

## 2026-12-17 A postage bundle's gas limit has a fixed headroom over its estimate

**Context.** Two people bought a drive of the same length at the same moment. Both purchases landed
in one block, and one ran out of gas at a limit of 470k. Its estimate was simulated behind the other
purchase. Two batches with the same balance in one block share a node of PostageStamp's ordered tree,
so there it only added a key; it was then mined first and paid for a new node and for rebalancing the
tree. Simulated against Gnosis on 2026-12-17, that difference was 82k to 260k for 33 `createBatch`
calls and 51k to 210k for 20 `topUp` calls.

**Decision.** A bundle's limit is the estimate with its 25% margin plus 300k. The 300k is cut to
what the owner address's xDAI can back at the fee offered; the margined estimate never is.

**Why.** The difference does not grow with the estimate, so a percentage misses it exactly when the
estimate is low. Unused gas is not charged. A node does refuse a transaction whose whole limit the
sender cannot pay for, and the owner address holds about 0.005 xDAI for gas (#723), so the headroom
must not be what gets a send refused.

## 2026-12-17 A browser's contexts no longer tell each other their counters

**Context.** Each context used to stamp from a counter of its own, one write at a time under
`withBatchWriteLock`, and sent the others its counter after every write (`utilization-updated`).
Now one context per browser and batch assigns every slot (the entries below).

**Decision.** Both are removed, with the buffer for counters that arrived early and the bus's
`localOnly` option, which nothing else used. The counters saved in IndexedDB stay: no slot is
chosen from them, but the identity site works out a drive's "used" share from them. A folder upload
still ends its write every 30 s between files, now for other devices alone.

**Why.** A second copy of the counter that nobody stamps from can only be wrong.

## 2026-12-17 An upload outlives the tab that led it, if nobody else can have held the lane

**Context.** An upload on a leader's slots failed when that leader closed (the entry below). It has
to: another device may take the lane next and use the same slots. But most often the next holder is
another tab of the same browser.

**Decision.** The upload waits, tells the next leader which slots it used, and goes on above them
in the new hold. This changes one rule of the entry below: an upload is acknowledged by the hold it
is in, no longer only by the one that granted its slots. The new leader may do so only if it heard
the old one say that it holds the lane, in reply to a question, on the connection it still has and
at least 8 s after joining; if it has not held the lane itself since; and if no claim it answered
"free" is still open or took the lane since. A new bus message, `lane-over`, says that a claim is
over and whether it took the lane. An upload that does not report within a second of the lane being
taken fails. A tab with an upload under way, not only one waiting to begin, takes the lock from a
leader that has been silent for 8 s.

**Why.** Nothing is stored and no lock is added: the tabs that are still there know what was used.
Taking a lane needs everyone's answer, so a tab that was there knows whether someone took it. A
simpler rule, "no other device was told the lane is free since the hold began", is wrong: an answer
given just before the hold can be used after it. The rules are proved for the model by induction
(`models/bus-lease/ApaTabs.tla`). Without `lane-over` one "free" answer would rule a takeover out
for as long as the page lives.

## 2026-12-17 One tab per browser and batch leads; the others upload on its slots

**Context.** Every tab and iframe claimed a lane for itself. A batch has two, so one browser with
two tabs could hold both and shut the account's other devices out, and its own tabs took lanes
from each other (#1178).

**Decision.** Per browser and batch one context leads: the holder of the Web Lock
`swarm-write-<batchId>`, which it keeps instead of taking it per write. It alone claims a lane,
assigns slots and publishes the counter. The others ask it for slots, then sign and upload by
themselves. A partitioned iframe is a browser of its own. The lock only picks who claims; who may
write stays with the bus lease. A claim carries the browser's device id, and a context of the same
browser that holds or claims any lane of the batch gives way to it. A tab with an upload waiting
takes the lock from a leader that has not shown for 8 s that it is alive and connected. An upload
on a leader's slots fails when that leader goes.

**Why.** Slots have to come from one counter, and the bus already decides who has it; a second
authority inside the browser would have to agree with the first. Signing and uploading stay in each
tab, so uploads run side by side instead of queueing. The rules are those checked in
`models/bus-lease/LeaderTabs.tla`. Failing an upload with its leader is the simple rule, and safe
to retry; letting a new leader carry it on is a change of its own.
A claim without `device` is not answered, so the bus topic's label moves to `v4`.

## 2026-12-16 Every batch is split into lanes, and data is stamped only on one

**Context.** A batch that is not split had a path of its own: no lane, no connection to the account
bus, no check that the write may go on, and slots starting at 1. An upload on it went on after its
write path was torn down and issued slots again (#1187). No account is created that way.

**Decision.** The path is removed (#1188). `partitionCount` is required and at least 2, on the
local account, the published state and the bus. A stamper bound to no lane refuses to stamp data,
which replaces the separate flag that marked a lost lane; the reserved slots still work without
one, for a publish that outlives its lane. A build with no signaling server cannot write a drive.

**Why.** "Only who holds a lane stamps" is the rule the one-device design (#1178) builds on, and
this path was the exception to it. A stored signed-in account with no count, or with 1, no longer
loads: nothing is converted, since the project is pre-production.

## 2026-12-16 A stamper's saved counters are plain rows, not chunks to be

**Context.** The stamper saves its counters in the browser so a reload starts from them. Each row
was also given the encryption key and address it would have as a chunk on Swarm, in a bucket clear
of the published state's, and the published state was kept clear of theirs. No row is uploaded:
what another device resumes from is the lane's published state.

**Decision.** A row is the counters and nothing else. The keys, the addresses, the remembered
buckets of the published state and the stamper's encryption key are removed, and so is the bus
lease's hook for publishing something before a handover, which nothing used.

**Why.** The buckets were kept clear of chunks that do not exist. A publish still places its own
chunks clear of each other, of the state it replaces and of the pointer entries a search needs.
This clears the ground for one tab per browser assigning the slots (#1178).

## 2026-12-15 Two misses right above the newest entry settle a state-pointer search round

**Context.** A round of the search read up to eleven entries and was settled only when every read
above the highest entry found had answered. On the public gateway each of those misses can be the
slow one (the entry above this one), so a round waited for the slowest of about ten.

**Decision.** A round is settled by the two entries right above the highest one found reading as
absent, and ends then. The reads still out are not waited for, but one that answers with an entry
before the search is over leaves the search unsettled.

**Why.** Entries on a search path stay stored, so the first absent entry of a round says that every
later one is absent: the reads past it carry nothing. The second miss is kept because Bee answers
"not found" for an entry it failed to fetch, and one such answer would otherwise hide a newer
state. The reads further up caught two such answers in a row; they still do when they answer
while the search goes on, and no longer when they answer after it. A lane whose two deciding entries are slow to miss is as slow as before.

## 2026-12-15 A state-pointer read waits ten read limits for a miss

**Context.** Finding a lane's newest state entry needs a definite "not there" for every entry past
it, eleven of them at once on a lane nothing was published on. Bee answers that only after 32 peers
failed to deliver, asked one second apart (`pkg/retrieval`, 2.8.4). On the public gateway on
2026-12-15, of 40 absent chunks about one in eight took 6 s or more to its 404, and one entry of a
lane took 33 s. One read past the 6 s limit left the search unsettled, and the upload failed with "published
state could not be read; not writing".

**Decision.** One read of a state-pointer entry may take ten read limits (60 s), the order of Bee's
own bound. A lane's resume gets fifteen (90 s) and getting a lane 120 s in all; a read of a
published counter gets ten. An upload's waits on the account's other contexts keep their 45 s,
under a name of their own. The look for the newest entry a publish makes after one that failed is
capped at 60 s: it holds the drive's write, and had no limit of its own. The dApp's request timeout still counts that read: a write that began
before the lane's state was in can time out at the dApp while the read goes on, and the next write
finds the lane ready.

**Why.** The late answer is a real 404, so waiting for it settles the search with no new protocol
and no guess. An entry that is there answers in tens of milliseconds, so only a miss waits, and a
read that never answers still ends unsettled and the lane is not written to. A lane with many
entries searches in several rounds, each waiting for its slowest miss, and can still run out of the
resume's 90 s on a slow day: that fails as before and the next write tries again.

## 2026-12-15 A device that knows of no other writes the first roster slot, and a sign-in waits for a late miss

**Context.** On 2026-12-15 the public gateway answered one absent roster slot with its 404 after
11.5 s, past the 6 s read limit (2026-12-09), while fifteen others took 1.3 to 2.9 s. A scan that
has found no device cannot tell an empty roster from an outage on a slot that gave no answer, so
it threw. The first device of a new account therefore never wrote its roster entry, and a sign-in
from scratch on a second device failed with "roster scan inconclusive". The `GET /soc` probe that
follows a failed read does not help there: the gateway does not serve it, and it would be as slow.

**Decision.** `ensureInRoster` takes `alone`: the account on this device names no other device.
Such a device writes slot 0 when the scan gives no answer, as long as this browser has never read
or written a roster entry (its roster-length memo is 0). `readRoster` takes
`emptyConfirmTimeoutMs`, the limit of the second read of a slot in a scan that has found nothing;
`foldAccountFromSwarm` passes 30 s (`ROSTER_EMPTY_CONFIRM_TIMEOUT_MS`), and a publish keeps the
read limit. The read limit itself stays at 6 s.

**Why.** An account made on this device has nothing published under it, so the answer the scan
waits for is known. If another device wrote slot 0 first (the same phrase entered on two devices
before either had a drive), its entry is replaced, and it appends again on its next publish,
which reads the roster and finds itself missing. The memo keeps the write to a device's first
publish: the local device list lags the roster, so a device that has appended at a later slot can
still look alone, and an established account would otherwise write slot 0 again on every publish
during a read outage. Where `localStorage` is unavailable the memo lasts only as long as the page.
With slot 0 written, a second device's scan
finds a device and no longer needs a miss to be conclusive. A sign-in to an account with nothing
published has only the miss to go on, and a late 404 is still an answer; the wait is paid only
there and not under a write lock. Measured against the gateway with this change: a sign-in to
the never-published account said "No account found" after 25 s where it had failed after 13 s,
the first device published without a skipped append, and a second device restored the account
and its drive in 21 s.

## 2026-12-15 A nightly suite that fails keeps an issue open and is posted to Discord

**Context.** The nightly suites date a regression to a day only if someone sees the red run, and
GitHub tells only the last editor of the `cron` line (#1060). Live Contracts was red three nights
running from 2026-12-12, and Streaming Transfer on 8 and 10 December.

**Decision.** One workflow, `nightly-failure.yml`, watches Live Contracts, Streaming Transfer and
Three Devices. It keeps one issue per suite, opened on the first failed night, commented on for each
further one and closed by the next that passes, and posts each of those to Discord with the links.
Only a suite's newest scheduled run counts, so re-running an older night changes nothing.

**Why.** Discord gets a failure seen, and the issue is where it is assigned and discussed and what
shows it is still open. Watching from outside covers a run that times out or never starts a job,
which a last step in each suite does not, and leaves the suites, which a release also calls, without
the webhook secret and the right to write issues. The cost is that the suites are matched by name, so
a renamed one drops out silently. A re-run keeps its `schedule` event and its night's commit: an
older night passing on re-run would close an issue `main` still earns, and one failing would open
an issue for a fault already fixed. The newest night re-run does count, so a flake that passes on
re-run closes its issue the same day.

## 2026-12-15 Swarm ID supports the latest Bee only

**Context.** Bee 2.8.4 changed the protocol on `/chunks/stream` with no way to speak the old one,
and bee-js 14 names 2.8.4 as the version it is for. Nothing said which Bee versions Swarm ID works
with (#1153).

**Decision.** The supported version is the one the local cluster and CI run, now 2.8.4 or newer. No
code is kept for older nodes, and moving the version is a breaking change. Nothing checks a node's
version at runtime; that stays open in #1153.

**Why.** It is the only version the tests cover, and before 1.0 there is nobody to keep an older
path for. The public gateway is not ours to upgrade, but it never took the chunk
stream, so what works there does not change.

## 2026-12-15 `useWebSocket` is direct only, over bee-js's chunk stream

**Context.** Bee 2.8.4 replaced the upload stream on `/chunks/stream` with a request and reply
protocol (ethersphere/bee#5618). Every upload on it is direct: the stream takes no tag, which was
what deferred it. bee-js 14 ships the client, `bee.chunk.openStream`.

**Decision.** Uploads go through bee-js's client and our own one is gone, so `useWebSocket` needs
Bee 2.8.4. `deferred: true` and any `tag` are refused with it, as `pin` is. This replaces the part
of the 2026-11-10 entry that let a tagged stream defer; the rest of that entry stands. The local
cluster and CI run Bee 2.8.4.

**Why.** Dropping `deferred` unannounced would be the silent difference that entry rules out. Bee
kept no way to speak the old protocol, so supporting both would mean a second client for nodes an
operator can upgrade. bee-js takes no abort signal, its `close` waits for the node and a reply has
no deadline, so a thin wrapper keeps those three.

## 2026-12-15 State under `v1` is not read after the key rotation

Replaces "A partition with no `v2` state resumes from its `v1` state" (2026-12-02).

**Context.** That entry kept a drive used with 0.8.x from restarting at slot zero (#1109). The
key rotation of GHSA-6fh9-7572-rmf9 (2026-12-02) ships in the same release: the owner of every
partition-state chunk is the backup signer, which is derived from the rotated
`swarmEncryptionKey`, an encrypted SOC's chunk key is bound to its address, and an account loads
without the drives it held.

**Decision.** `readPartitionState` reads `v2` only, and a partition with no entry starts from
zero. The `v1` reader and its fixture are deleted.

**Why.** No account can reach what 0.8.x published: the addresses differ with the owner, and the
drives those counters belonged to are dropped with their exposed signer keys. The reader ran a
lock read and several pointer reads on every new partition for state that cannot be there.

## 2026-12-14 bee-js 14 and core-sdk 2 move together, and the splitter seals every chunk

**Context.** bee-js 14 drops `cafe-utility` and depends on core-sdk 2 (#1118). bee-js re-exports
core-sdk's classes, whose protected fields make two copies incompatible to TypeScript. core-sdk 2
no longer exports the erasure-batch helpers the upload pipeline was wired from; its
`ChunkSplitter` hands on each chunk ready to send, then the root and its replicas.

**Decision.** bee-js stays the Bee API client, and the two are bumped in one PR so that one copy of
core-sdk resolves. The upload pipeline sends the chunks `ChunkSplitter` hands on as they are. The
replicas are held back until the tree has landed and go to `/soc`. A single chunk under the
caller's own key is sealed beside the splitter, which takes no key. `cafe-utility` is gone from
the workspace; `multichain` keeps its own small copies of what it used.

**Why.** Each chunk is hashed and encrypted once instead of twice, the cost the entry of 2026-11-25
left to core-sdk. Its other cost stands: a whole batch is still held before any of it is sent.

## 2026-12-14 Relay quotes go through our server, which holds the API key

**Context.** Relay throttles quotes without an API key since 2026-12-11 and retires `/quote/v2` on
2027-02-23. `/quote/v3` requires a key, and a key in the UI's bundle is public (#1120).

**Decision.** The UI asks the signaling server for a quote (`POST /relay/quote/v3`), and the server
adds the key. It accepts only the request the payment rail makes. Status polling and transaction
indexing need no key and go from the browser to Relay.

This is temporary. The long-term goal is to extract the payment system from Swarm ID into a separate
service with its own hosting (fly.io, for example), and the key and this endpoint move there with it.

**Why.** Relay's short-lived access tokens would let the browser ask directly, but only an App with
elevated limits can mint them, and minting needs a server too. The signaling server already runs,
deploys with the UI and has an origin allowlist, so it costs no new service. Proxying only the quote
keeps a payment under way independent of our server and off our rate limit, which every user shares.
There is no per-visitor limit: the client address is a spoofable header here, so someone who forges
an origin can spend the 50 quotes a minute and leave others without a price. If that happens, ask
Relay for elevated limits, which also opens access tokens, limited per visitor by Relay.

## 2026-12-14 The wait for the room names its own round trip, and two states at one number name neither

**Context.** Two findings in review of #1171. The wait for the room (`settle`) decided whether a
confirmation came after the entry was announced by comparing two clocks: the transport dates a
confirmation by the longer of a monotonic and a wall-clock reading, and the wall clock counts
whole milliseconds, so the answer to the wait's own ping could read as up to 1 ms too old. It was
then not counted, and the wait ran to the server's next tick, up to 2 s (109 of 400 in the
reviewer's measurement). Separately, two entries can carry one number (#1170 leaves a late entry
open), and a context kept the state named by whichever it heard first.

**Decision.** `requestConfirmation` returns a check of whether the round trip it started has
completed on the connection it began on, and `settle` asks that check. No clock is compared. When
two pointers at one entry number do not name the same state, the number is kept without a state,
and it stays that way; whoever is named the number alone reads the entry.

**Why.** Which ping an answer belongs to is known exactly, by its nonce, so there is nothing to
estimate. For the tie, Bee serves one of the two entries and only a read says which; a state taken
from the room would be the loser's about as often as not. A context that already holds the tie
says nothing of that entry to the room, since the message has no way to name a number alone, so
the tie reaches a claimant through the answers to its claim.

## 2026-12-12 No context resumes below the newest entry its browser remembers

**Context.** A context that takes a lane with nobody to ask reads Swarm, and a Bee node can
miss an entry for a minute (the entry of 2026-12-11 below). The stamper's store, shared by
the contexts of one storage partition, already held the newest entry any of them read or
wrote, and a context with nothing of its own started from it. One that had read the lane
itself used only its own entry: a tab that was off the bus while another tab published,
and then took the lane in an empty room, resumed from its own counter when the node
missed the later entry.

**Decision.** `LaneState.resume` takes the newer of the entry the context read or wrote
itself and the one in the store, searches from it, and does not resume below it. The
counter it keeps is still reused only against a state it read or wrote itself.
The record that holds those entries is read and written back in one IndexedDB
transaction, so that two contexts changing it at once keep each other's entry: a publish
runs under the browser's write lock and a resume does not. No lock was added for it: a
transaction is serialised by the browser and has no order to get wrong.

**Why.** The store is written before an upload is acknowledged, so within a browser it is
as good as being told by the room, and it needs no connection. It is the cheap part of
that limit: another browser or device still has only Swarm, and closing that would mean
waiting out the node's minute before the first write in an empty room.

## 2026-12-11 A context that joins says what it knows, and a holder that hears of a newer entry starts over

**Context.** A context that claims a lane in an empty room takes it at once and reads the
lane's state from Swarm. A context that knows a newer entry and joins afterwards, during
that read or later, had no way to say so: what a context knows travelled only in a
`lane-free` answer to a claim, and only a holder sent `lane-seq` (#1172). The usual way
there is a holder whose connection drops for longer than the server keeps a silent member,
while another device opens and takes the lane.

**Decision.** Every context sends `lane-seq` for the newest entry it knows of each lane,
once on each connection, when the server first confirms it. A holder that receives a
`lane-seq` naming an entry newer than any it has read, written, heard or been named stops
holding. Its next write claims the lane again, is answered by the context that knows the
entry, and resumes from it.

**Why.** No new message and nothing for the server to keep: the announcement a holder
already makes says the same thing. Giving the lane up reuses the path a lost lane already
takes, so an upload in flight fails unacknowledged and nothing more is stamped from the
lower counter.

- **Not covered:** uploads the holder already stamped from the lower entry before the
  other context joined have reused those slots.
- **Not covered:** a page that was reloaded knows its lanes' entries only in the stamper's
  store, and announces nothing until it has taken a lane again.
- **Not covered:** the announcement is sent once. A holder that misses it learns of the
  entry when it next claims.

## 2026-12-11 A holder that hands over says nothing follows its entry, and a refused read is tried again

**Context.** The entry below: every resume asks a node for the addresses the next entries
land on, and a Bee node then misses those entries for up to a minute. Two contexts that
take turns on a lane resumed, and so asked, at every handover. Separately, a resume was
refused outright whenever one of those reads took longer than its 2.5 s: on a light node
an empty address takes one to two and a half seconds to be reported empty the first time
(3 of 16 first tries in the measurements).

**Decision.**

- A holder that hands the lane over marks the entry it names as `exact` on `lane-free`:
  it held the lane until that answer, and the entry is the newest it wrote or resumed
  from, with no publish of its own left unsettled. A claimant that acquires on such an
  answer reads the state from the reference and reads no pointer entry at all.
- Only a handover says so. A context that answers "free" without holding the lane, or
  that tells what it heard, names an entry that others may have written past, and the
  claimant searches after it as before.
- If two answers name different states under that number, neither is believed and the
  claimant searches: only Swarm says which of two such entries counts.
- A resume that is refused is tried again, three times in all, three seconds apart,
  before the write fails. The tries share the time limit of one read, so they hold the
  lane no longer than a single slow read does. It answers "held" meanwhile.
- A holder that is still reading the lane's state answers "held" for the same reason
  (`isBusy` while `resuming`): the entry it remembers is from an earlier hold, and calling
  it `exact` would send the claimant below whatever was written in between. The model has
  this as a rule of its own, and the proof for two devices (`ApaHandover.tla`) needs it.

**Why.** The holder is the one context that knows nothing follows its entry: nobody else
could write while it held. Taking its word removes the reads from the common path, the
handover between contexts that are both present, and with them the asking ahead that
makes a node miss the next entry. Anyone else who names an entry may have been written
past: by a holder that published and was cut off before it could say so.

- **Not covered:** a lane taken unanswered, or named by a context that only heard of the
  entry, is still searched, and those searches still ask ahead.
- **Relies on** nobody else holding the lane between the holder's answer and the claimant
  taking it. A context that takes it in between has to be answered by the claimant first,
  and a claimant that answers stands down and drops what it was named. The pointer model
  searches this at two devices, without connections that stall and come back
  (`Stall = FALSE`); it is not proved.

## 2026-12-11 Why a Bee node misses a pointer entry that is there

**Context.** Follow-up to the two entries around this one, measured on a Bee 2.8.3 light
node. A lane was written every five seconds and read by a context that had never seen it
after each write. The reader found entries 1 to 5, then went on finding 5 in under 100 ms
while entries 6 to 10 were written. Left alone, it was refused after 20 seconds
(unsettled reads) and found entry 10 after 47.

**Finding.** Bee's retrieval keeps a peer that failed to deliver a chunk off the list for
that chunk for a minute (`skiplistDur`, `pkg/retrieval/retrieval.go`). The pointer search
asks for the next entries' addresses on every resume, each ask fails at a few more peers,
and once every peer near an address is skipped the node answers `500 read chunk failed`
without asking anyone, whether or not the chunk has been uploaded since.

**Decision.** None here: the search is unchanged in this PR. What follows from it is in
`Postage-Batch-Partitioning.md` §12, and the number in the entry below ("26 to 36
seconds") is one case of this minute.

## 2026-12-11 The room names an entry's state, not only its number

**Context.** Measured against Bee 2.8.3 (a light node and the public gateway): a newly
published pointer entry is served on the first read, by the node that took the write or by
another one (50 entries, slowest 0.84 s). An address that was asked for about five times
while absent is different: Bee answers `500 read chunk failed` at once, and went on doing
so for 26 to 36 seconds after the entry was uploaded, in both runs. The pointer search
asks ahead of the newest entry on every resume, so the next entries' addresses are asked
for before they exist. `isChunkAbsent` reads that answer as "absent", and a claimant that
was told the entry's number found the lane one entry short and refused to resume for that
long. The public gateway returns the same error without Bee's message, which the search
cannot classify at all.

**Decision.** `lane-seq` and `lane-free` carry the state the entry points at
(`referenceHex`) next to its number. A claimant told both reads the state from the
reference and does not read the entry itself (`LaneState.resume`); it still searches for
entries after it.

**Why.** The state is content-addressed and nobody has asked for it before, so it is
read at once, and a handover between two contexts in the room no longer waits on the entry
being served. The search after the named entry stays because the last holder may have
written an entry it never announced: skipping it would let the next holder write that
entry's number a second time.

- **Not covered:** a context that finds nobody who knows the entry still searches Swarm
  from what it remembers, and can find the lane one entry short for those seconds. The
  search asking ahead is what sets that up.
- **Not covered:** through the public gateway the search after the named entry is still
  inconclusive while the gateway hides Bee's message.
- **The model** (`LanePointer.tla`) has the reference as `Named`.

## 2026-12-10 An upload is acknowledged once the room knows its entry

**Context.** The entry below closed the handover. A lane taken **unanswered** still
depended on Swarm serving an acknowledged entry within two seconds: a holder whose socket
has died may acknowledge uploads for `LEASE_STOP_MS`, a claimant takes the lane after
`LEASE_WAIT_MS` of absence, and nobody could tell it the entry's number. The signaling
server is already required for any write, and it only relays.

**Decision.** After each publish the holder sends the entry's number to the room
(`lane-seq`), and every context keeps the highest number it heard per lane and answers
(`lane-seq-known`). The upload is acknowledged only when a round trip with the server,
begun after the entry was written, has completed and every context then in the room has
answered (`BusLane.settle`). No context resumes a lane below what it heard, and it names
that number in its `lane-free` answers. In the model this is `RoomKnows`
(`LanePointer.tla`); `PointerNoRoomKnows.cfg` is the fault.

**Why.** A holder cut off from the server gets no round trip and acknowledges nothing, so
the two-second window is gone, and a context that was in the room knows the number
however it comes by the lane. The server keeps no state: the contexts in the room are the
memory. Considered and not done: the server storing each lane's newest entry. It would
also cover the case below, and it would make the server something whose loss or restart
loses state, where today a room is only a set of open sockets.

- **Left to Swarm:** a context that joins after the last acknowledgment and finds nobody
  who knows the number. The entry has then been on Swarm for at least `LEASE_WAIT_MS`
  (eight seconds, not two) before that context reads. A reload in one browser is not this
  case: the browser remembers its own last entry. `PointerLongLag.cfg` is this case.
  Eight seconds is not always enough: see the entry above.
- **The cost** is one round trip with the server and one answer per context for every
  acknowledged upload, and a context that stays in the room without answering holds every
  acknowledgment up until the server drops it (four ticks), as it already held up every
  claim.
- What a context heard is kept in memory, for as long as the page lives.
- The late entry of the entry below is unchanged.

## 2026-12-10 A lane that is handed over is resumed from the entry its holder names

**Context.** A context that takes a lane finds the lane's newest state-pointer entry by
reading Swarm. An acknowledged entry is on Swarm, pushed there before the upload was
acknowledged, but a node that is asked for it a moment later can still answer "not found".
A holder hands its lane over as soon as it has been idle for `PEER_YIELD_MIN_IDLE_MS`, so
the next holder reads within seconds of the last acknowledged upload. A read that missed
the entry resumed from the counter before it and stamped over that upload's slots. The
bus-lease model left Swarm out and could not see this (#1169).

**Decision.** A `lane-free` answer names the newest entry its sender has read or written
(`seq`). The claimant that takes the lane does not resume below the highest entry named for
its claim: it gives the lane back, the write fails as "could not be read", and the next
write asks again. `models/bus-lease/LanePointer.tla` models the pointer, and its
`PointerNoFreeSeq.cfg` is this fault.

**Why.** The handover is the common way a lane changes hands, and the one case where
somebody who knows the newest entry is there to say so. It costs a number in a message that
is sent anyway and no read: `resume()` already refused to go below an entry its own browser
remembers. Three things are left as they were:

- A lane taken **unanswered**, from a holder that is gone, still depends on the entry being
  readable within the margin between `LEASE_STOP_MS` and `LEASE_WAIT_MS`: two seconds, less
  when the clocks of the two devices drift apart (`PointerLongLag.cfg`). Nobody is
  there to name the entry. A longer wait would close it, and every page pays that wait
  before its first write, so the margin stays an assumption about Swarm until it is measured.
- An **entry that lands late** (2026-11-18, "An upload is acknowledged under the hold it
  began with") meets the new holder's entry at one address and one stamp slot. Bee's reserve
  keeps the later stamp, so the new holder's entry wins as long as the two devices' wall
  clocks do not disagree by more than the time between the two stamps, which is at least the
  same two seconds. With clocks further apart either entry may be served
  (`PointerSkew.cfg`). Publishing what was read once more before the first own entry, so
  that the late entry meets a copy of what it was built on, costs every takeover one more
  publish. It is not built, and not shown to be enough: a search of it was stopped unfinished
  at 48 million states with no violation, and it is not in the model.
- The model's passing search is bounded and small (`Pointer.cfg`); it is not a proof.

## 2026-12-09 Only a Disconnect made here is dated here

**Context.** The proxy wrote `disconnectedAt: Date.now()` whenever its session ended: its own
Disconnect, an end it read from storage, the bus or the published state, and a lapsed
`connectedUntil`. The marker merges across the account, so a re-dated end outranked every
sign-in the account's other devices made since and ended their sessions too (STR-08, #1149).

**Decision.** The proxy dates the end only for a Disconnect made through it (the app's
`disconnect()` or the proxy's own button). An end it adopts keeps the date it was made on, and a
lapsed deadline ends this context only: the entry's session fields are cleared and no marker is
written.

**Why.** A session deadline belongs to the context that issued it, like `connectedUntil` itself,
which the published form strips. An adopted end already travels with its own date; stating it
again only moves it later than it happened.

## 2026-12-09 The sync read limit is 6 s

**Context.** Every roster and state-pointer read gave up after 2.5 s (`SYNC_READ_TIMEOUT_MS`),
and a read that gives up counts as inconclusive: the roster append is skipped, or a context that
took a lane cannot read its published state and gives the lane back without writing. Solar Punk
measured the public gateway's misses at 2.8 to 5.7 s (STR-09, #1150). Re-measured on 2026-12-09:
60 misses, all clean 404s, 0.45 s median, 0.88 s at p90 and 2.7 s at worst. The gateway now
speaks HTTP/2, so the six-request queue they also reported is gone.

**Decision.** The limit is 6 s, covering the worst case measured. Their other proposal, capping
the reads in flight per gateway, is not taken: HTTP/2 removed the queue it worked around.
The read of a lane's published state gets five read limits (30 s, was 20 s): its search takes one
round per limit when every round has a slow miss, four rounds for a lane with 64 to 511 entries
and five up to 4095.

**Why.** A present chunk and a gateway miss both answer well before the limit, so a longer one
costs nothing there. Only a read that would hang anyway (a slow or overloaded node) waits longer
before it gives up, which makes that case slower to conclude (#835). A read refused for timing
out on a gateway that would have answered costs more: a device that cannot join, or writes
refused.

## 2026-12-07 A batch the contract does not hold is gone

**Context.** `getDrives()` and `getPostageBatch()` read a drive's lifetime from the PostageStamp
contract, then Bee, then a price estimate. The contract read gave the same "no answer" for an
RPC failure and for a batch it does not hold, so an expired and reaped batch fell through to
Bee, then to the estimate, which is the lifetime of a batch bought now with the recorded
deposit, and to the record's `exists` and `usable` (#1151).

**Decision.** The contract's "no such batch" is final: `exists: false`, `usable: false`,
`batchTTL: 0`, source `chain`, and Bee is not asked. When the contract read fails and Bee has
no answer either, the dApp is given the record's own lifetime as of when it was recorded, under a
new source `stored`; the price estimate remains only for a record that was never measured. A
batch bought in the last ten minutes is the exception: an RPC node that has not seen the
purchase yet also says "no such batch", so for it that answer counts as a failed read.

**Why.** The contract is where a batch exists, and Bee only mirrors it. The RPC and the Bee
node are taken to be on one chain: a local cluster runs with its own chain and batches bought
on it, and a local cluster beside a mainnet RPC is not a supported setup, so it gets no
exception here. `stored` is its own source because an aged record is neither exact nor the
fresh-batch estimate, and an app should be able to tell which it is showing.

## 2026-12-07 SwarmIdClient groups its Bee operations in bee-js 13's namespaces

**Context.** `SwarmIdClient` exposed every Bee operation as a flat method (`uploadData`,
`actAddGrantees`, `getDrives`, …), while bee-js 13 groups the same operations into namespaces
(`bee.data.upload`). A dApp moving between the two had to translate every call (#946).

**Decision.** The client has `data`, `file`, `collection`, `chunk`, `soc`, `feed`, `messaging`,
`grantee`, `stamp`, `drive`, `connectivity` and `status`. It comes in steps: the namespaces delegate to the flat methods,
which are `@deprecated` and removed in a later step. Names follow bee-js where it has a
counterpart: `file` and `collection` are split as bee-js splits them, the GSOC pair sits in
`messaging` rather than `soc`, and a stream read is `downloadReadable`. Signatures do not match
bee-js: Swarm ID picks the drive, so there is no stamp argument, only the `batchID` option.
Feeds keep `makeEpoch*`/`makeSequential*`, since they take an options object and there are two
kinds; ACT uploads and downloads sit in `grantee` beside the grantee-list calls.
`deriveAppSecret` is left where it is, undecided: bee-js has no counterpart, and #889 changes what
it returns.

**Why.** One breaking rename would move the demo, the docs and every dApp at once. Deprecating
first lets them move ahead with nothing breaking. The namespace modules are also the seam #424
wants for splitting the 4,500-line class: the method bodies can move into them one namespace at a
time, each move a change with no effect on callers. Following bee-js's names keeps one vocabulary
across both libraries; where Swarm ID's model differs, the signature says so rather than imitating
bee-js.

## 2026-12-07 A reconnect only adds drives

**Context.** With nothing on the connect screen required (#1009), "Go to app" is always
enabled. The screen started empty on a reconnect too, so one click wrote `drives: []` (an
unticked `'all'` box) or the default-filled rows over whatever the app held, on a fresh clock
that also won the cross-device merge. On the reusable-secret path there is no unlock, so an app
that calls `connect()` again could strip its own grant with the user's single click.

**Decision.** A reconnect starts the screen from what the app holds, and its grant only adds,
as a permissions request does (`connectDriveGrant`): an unticked box or a row on None leaves a
held drive in place, and an unchanged grant writes nothing. A first connect, or one after the
app was removed, still grants exactly what the screen shows. Taking a drive away stays on the
app's page.

**Why.** Revoking there takes a typed confirmation; the connect screen is one an app can reopen
at will, so it must not be the cheaper way to narrow a grant. Writing nothing when nothing
changed keeps a stale screen from overwriting a change made on another device.

## 2026-12-07 A restored session ends only on an end newer than its connection

**Context.** A reloaded partitioned session checks the account's published state on Swarm
(#635, #667) and ended itself when the app's entry was missing or carried any `revokedAt`.
The published state can lag: a connect is written locally first, and with an expired drive
it is never published, so every reload signed the user out (#1148).

**Decision.** A missing entry says nothing and the session stays. A removal ends the session
only when its `revokedAt` is newer than the session's own connection, the comparison a
`disconnectedAt` already had.

**Why.** Entries are tombstoned, never deleted, so a missing one can only mean the published
state never saw this connection. A reconnect clears the tombstone, so a removal older than
the connection was answered by it. The cost is a removal made on a device whose state this
session could not read: it ends the session at the next live overlap on the bus rather than
at the reload. Requiring every roster device to be read before trusting a missing entry was
left out, since it would sign users out whenever one device's feed is slow.

## 2026-12-07 An app is told that the person runs their own Bee node, not where

**Context.** `checkAuthStatus()` returned `beeApiUrl`, the Bee node from the person's Network
settings, to any page that embedded the proxy, signed in or not. The field dates from before
the person could change the node, when it was always the default gateway. Now it can name a
home server, and it is the same on every site, so it also identifies a visitor across apps
(#1145).

**Decision.** The address is no longer sent to the embedding page. A connected app gets
`connectionInfo.ownBeeNode: true` instead when the person has set a node of their own.

**Why.** The only use an app has for the address is to explain why its subsidised gateway is
not in use, and one bit after consent answers that. An app that supplies a node itself (#816)
already knows that address.

## 2026-12-07 Production deploys only on a release

**Context.** Every push to `main` deployed the identity UI, the demo and the docs, to GitHub
Pages and to DigitalOcean, while the npm package shipped only when a release-please PR was
merged. A breaking change such as #1035 would reach the identity site the moment it merged,
ahead of the release that ships it.

**Decision.** `release.yml` calls `deploy-main-pages.yml` and `deploy-do.yml` after the npm
publish, and neither runs on a push. Each builds every app every time. DigitalOcean builds a
branch's newest commit, so the deploy first force-pushes the commit being deployed to
`production`, and the app specs track that branch. A manual dispatch of either still deploys
the commit it runs on.

release-please has two packages. `lib` is `@snaha/swarm-id` as before: tags `vX.Y.Z`, published
to npm, changelog in `lib/CHANGELOG.md`, which lists only commits that touch `lib/`. The
repository root is a second package, component `sites`, with tags `sites-vX.Y.Z` and its own
`CHANGELOG.md`; it is never published, its release only deploys. release-please gives the root
every commit, so a `fix:` or `feat:` anywhere opens a release PR, and a change to the identity UI,
the demo, the docs or the signaling server has a release to ride without bumping the library. A
release with the library deploys after the npm publish; a `sites`-only release skips the suites and
the publish and deploys at once. `bootstrap-sha` is the v0.8.2 release commit, so the first `sites`
changelog starts where the library's last release did. One package at the root would have left the
library's changelog full of UI and demo commits, and release-please has no option to watch extra
paths for a package at `lib/`.

**Why.** The sites and the package move together: what is live is a released version, and a
breaking change can wait on `main` for its release. A release created by release-please does
not trigger other workflows, so the deploys are called from the release run rather than
listening for the release. Without `production`, anything merged while a release waits on its
suites and approval would deploy with it.

**Consequences.** A `sites`-only release does not run the three-device and streaming suites,
which test the library; the sites deployed on every push before this without them. A dispatch from any branch moves `production` to that branch's commit. PR previews that
do not touch `signaling/` use production's signaling server, which now runs the last release, so
an unreleased bus change on `main` breaks the previews of later PRs until it ships. A demo
preview always gets its own UI preview, because production's UI is the last release too.

## 2026-12-07 Bee dev mode is gone from the docs and the demo

**Context.** Bee removed dev mode in 2.8.1
([#1086](https://github.com/snaha/swarm-id/issues/1086)). The docs told people to detect such a
node with `getNodeInfo()` and pass `deferred: true`, and the demo set its Deferred checkbox the
same way.

**Removed.** Both: the docs do not mention dev mode, and the demo does not call `getNodeInfo()`
to pick a default. Nothing took their place, since there is no mode left to work around.

**Earlier entries.** Two of them lean on the removed text. "Stamper-mode uploads honour the
caller's `deferred`" (2026-09-21) calls setting the flag from `getNodeInfo()` the documented
remedy, and "A stamped SOC upload says it is direct" (2026-11-23) quotes the docs on dev-mode
nodes. What they decided still holds: a caller's `deferred` is passed through, and a stamped SOC
upload is direct unless asked otherwise. Only that reasoning is out of date.

## 2026-12-07 An app describes a sharing switch in its own words

**Context.** The Permissions page and the connect screen showed the same generic text under
Cross-app data's Read and Write for every app, while a drive row already carried the app's
`description` (#1031). The design (SwarmID-MVP, PERMISSIONS, Frame 357) groups the page into
sections and adds a tracking note under the switches.

**Decision.** A switch is asked for with `true` or `{ description }`, the same 120-character,
trimmed field a drive row has, and the description replaces the generic text under the switch.
An empty one, spaces included, falls back to Swarm ID's own. The tracking note names Cross-app
data only, not the design's "Privacy or Data sharing", until the Privacy switch (#922) exists.

**Why.** The object form keeps `true` working and leaves room for more fields without a second
shape; one length and one trim rule for every description an app writes keeps the screens'
layout predictable. The note names only switches the page can show, so it never points at a
section that is not there.

## 2026-12-02 An encrypted SOC's chunk key is the caller's key bound to the SOC's address

**Context.** Swarm's chunk encryption XORs with a keystream fixed by the key. The sync feeds,
the partition lock, its beacons and the state pointer all encrypt under `swarmEncryptionKey`,
so they shared one keystream. A gateway knows part of a state pointer's plaintext (the address
it points to, which it has served), which recovered the keystream and with it the content keys
in the device-state and roster updates (review of GHSA-6fh9-7572-rmf9).

**Decision.** `uploadSOC` and `downloadEncryptedSOC` encrypt and decrypt a SOC's chunk with
`keccak256("swarm-id/soc-chunk-key/v1" ‖ key ‖ socAddress)` (`socChunkKey`). The caller still
gives and keeps the plain key, so the API and the key returned to an app do not change.

**Why.** At the one place every encrypted SOC passes, it covers the account's SOCs and the
app-facing encrypted SOCs and feeds alike: an app that encrypts every update of a feed under one
key had the same shared keystream. The address binds identifier and owner. Not covered: a SOC
rewritten at the same address reuses its keystream between versions; a per-write nonce would
cost 32 bytes of every SOC's payload.

**Cost.** The app-facing encrypted SOC is no longer a chunk encrypted with the key the app holds.
An app that reads one with other tooling (bee-js to fetch, core-sdk's `decryptChunk` with the
returned key) gets garbage, and the lib cannot read an encrypted SOC written that way elsewhere.
Swarm has no encrypted-SOC format of its own to keep to, and an app reading through the lib sees
no change.

## 2026-12-02 The sync feeds are encrypted at both layers, and the exposed keys are rotated

**Context.** GHSA-6fh9-7572-rmf9, reported by the Solar Punk streaming team (STR-11). Since the
first account sync (#98), the device-state feed and the device roster uploaded their content
encrypted under `swarmEncryptionKey` and wrote the 64-byte reference into the feed's
single-owner chunk without encrypting it. A Swarm encrypted reference is the chunk address
followed by its decryption key, so every chunk carried the key in the clear, readable by the
gateway the account writes through and every node that stores it. The state it decrypted
carried each app's secret and each drive's signer key, and the backup signer that owns every
feed and lock is derived from the same key. The epoch updater gained an encryption key in
#172, but the sync writers never passed one, and a comment added in #346 recorded the feed
updates as unencrypted without anyone connecting it to the key inside the reference.

**Decision.** Each feed's content is encrypted under a fresh random key, and the feed update,
which carries its reference, under `swarmEncryptionKey`. Every exposed key is rotated under a
new label: `swarm-encryption-v2` (and with it the backup signer and every feed owner),
`postage-signer-v2`, and `app-secret-v2:` + origin for app secrets. A new label alone does not
reach a key already stored, so the accounts document goes to version 2, and a version 1 account
loads without its app secrets and drives; the sign-out snapshot does the same at its version 2,
and a partitioned session is kept under a new key. The account bus moves to a room of
its own (topic `v3`, as #1035 took `v2` for the lease protocol) under a new envelope key
(`v2`), since a delta from old code would carry the dropped drives back. App secrets no longer ride the
device-state feed at all: like the popup handshake and the bus, it carries no session
material, a device re-derives an app's secret on its next connect, and a fold keeps the
device's own. A test publishes an account and writes a partition lease against an in-memory
Bee, and fails if any of the account's secrets, or a payload in clear, is in a chunk sent.

**Why.** The key was always meant to be secret; the bug was one missing argument, so the fix
restores the design rather than changing it. The exposed keys cannot be trusted again, so
they are replaced; the derivation key they came from was not exposed, so new labels give new
keys on the same account. The change is breaking and ships with #1035: data, feeds and drives
under the old keys are not carried over, and an app reads nothing encrypted under a key it no
longer holds. A rule alone would not have caught this — the omission was written down and
reviewed — so the test checks the bytes on the wire for every write path it covers.

## 2026-12-02 A device's contexts take turns on its device-state feed

**Context.** The device-state feed is one per device, and was written as if it had one
writer. A device has several: the identity UI publishes through the default drive, and a
same-site app's proxy, which shares the device id, through the app's drive. Each held only
its own batch's Web Lock, so both could read the same newest update and write the same next
epoch (#1113).

**Decision.** `writeDeviceState` runs whole, the content upload and the feed update, under a
Web Lock named after the feed, `swarm-devstate-<accountId>-<deviceId>`. It waits at most 30 s
for it, then fails; nothing retries it on a timer, the device's next publish carries its state.

**Why.** A device id lives in one storage partition, and Web Locks are scoped to it, so the
lock reaches every context that can write the feed and no other. The batch lock and the bus
lease guard a batch's slots, not a feed. The wait is bounded because a context stalled on its
own drive would otherwise stop the device's other contexts from writing; taking the lock
before the upload means a write that gives up has stamped nothing, and the holder keeps the
lock, since its write may still land.

Not covered: a read served stale still picks the epoch of an update it missed. Keeping the
last epoch locally runs into the epoch feed's dependence on the clock (a step back, a clock
that ran ahead, several writes in one second), so the feed is to become numbered entries
instead (#1115).

## 2026-12-02 A partition with no `v2` state resumes from its `v1` state

Replaces "State under `v1` is not read" in the 2026-11-17 entry on SBU1 leaves.

**Context.** A drive used with 0.8.x has its counter under `v1` only. Starting such
a partition from zero restamps every slot it used, and each restamp evicts the chunk
stored there. The proxy is hosted, so an app on 0.8.x gets the new code at deploy,
and its users would lose data without anyone upgrading anything (#1109).

**Decision.** When the `v2` pointer search finds no entry, the takeover reads the
`v1` state as 0.8.x did: the partition lock's `leasedUntil` names the 30 s epochs
its pointer was written at. A `v1` read that does not settle leaves the lane
read-only, as a `v2` one does. Nothing writes `v1`.

**Why.** The `0.x` rule covers breaking on upgrade, not breaking an app that did
nothing. Reading costs one lock and a few pointer reads, once per partition, until
its first `v2` publish. Not covered: a 0.8.x tab left open across the deploy writes
beside a new one (mixed use, accepted in #1109).

## 2026-12-01 What a write for a lane waits for, and what an abort leaves behind

**Context.** "A request's timeout does not count the wait for its drive" (2026-11-18, #1042)
was written for the lease held on Swarm: its waits were the write lock and the sleeps
between partition-slot scans, and a write aborted in them claimed nothing. The lanes replace
those scans.

**Decision.** For a lane, the waits are the write lock, the claim, and an overdue
confirmation before a lane is taken. Reading the lane's published counter, a confirmation
that falls due during the write, and the write are the write's own time. An aborted write
stops at once, but the lane being taken may still be taken.

**Why.** The claim and the confirmation wait on other contexts, as the lock does; the rest
is work that can hang, which the timeout is there to catch. One acquisition serves every
write waiting for a lane, so one caller's abort is not a reason to end it, and a lane taken
for nobody is handed over to the next context that asks once it is idle.

## 2026-12-01 The workspace runs on Node 24 alone

**Context.** `engines.node` was `>=22`. DigitalOcean's buildpack takes the Node version
from it, not from `NODE_VERSION`, and its builds began failing with `corepack: command
not found`: Node 25 and later ship without Corepack, which the build commands use to get
pnpm.

**Decision.** The root and the private packages say `24.x`. The published library keeps
`>=22`: its range is for the people who install it.

**Why.** An open range lets the platform pick the major, and the major changes without a
commit of ours. `24.x` is what `.nvmrc` and CI use, and `engineStrict` holds every
install to it. Moving to a later Node means replacing Corepack in the deploy commands.

## 2026-12-01 The sharing switches are off until turned on for an app

**Context.** Cross-app data Read and Write (#885) had account-wide defaults, on unless the user
turned them off on the Apps tab, with each app able to pin its own value apart from them. The
designs have no account-wide switches: the Apps tab holds only how long apps stay connected
(SwarmID-MVP, APPS, Frame 31), and an app's switches start off
([#998](https://github.com/snaha/swarm-id/issues/998)).

**Decision.** The account settings keep the session length alone. An app's switches are off
until turned on for it, on the connect screen, in the permissions popup or on its page; "Reset
permissions" turns them off again. "Custom permissions" means a switch on or a session length of
the app's own.

**Why.** Read hands the app the sharing key, which is the same in every app and so identifies the
user across them. That is consent to give per app, not a default to opt out of. One rule, off
until asked, is also simpler to explain than defaults with pins on top.

## 2026-12-01 The user's choice on an app's own storage outranks their stamp

**Context.** An app that passes a `subsidisedGatewayUrl` offers storage of its own. The proxy
used it only as a fallback when the session had no usable stamp, so the user could not pick the
app's storage while holding a drive, and could not refuse it while holding none. The designs
give that choice a switch, on the connect screen and on the app's page
([#999](https://github.com/snaha/swarm-id/issues/999)).

**Decision.** The connected-app record keeps the choice, `appStorage`, on its own clock like the
rest of the grant, and `offersStorage`, whether the app offered storage at its last connect. On,
writes that name no drive go to the gateway even with a stamp; off, they never fall back to it;
absent, the fallback rule stands. A custom Bee node still drops the gateway whatever the choice.
The drive grant is left as it is when the switch moves, so turning it off goes back to the same
drives. The connect screen writes the choice whichever way it is set, starting it on only for an
account with no regular drive, and on a reconnect where the user left it.

**Why.** Whoever pays decides where the data lives, and the user has to be able to see and
change that. Keeping the drives in the grant makes the switch reversible without asking for
drives again; a fact about the app (`offersStorage`) on the record lets the app's page offer the
switch without the app being open.

## 2026-12-01 The identity UI builds on shadcn-svelte and bits-ui, matching the Figma components

**Context.** `ui/` wrote its shadcn-style primitives by hand with no headless library, so its
Select was the browser's native `<select>`. A native list cannot draw anything but text on its
options, and the drive type icons that explain regular and scratch drives could only appear on
the closed select ([#902](https://github.com/snaha/swarm-id/issues/902)). The SwarmID-MVP Figma
file is built from the shadcn kit: its Select, Switch, Alert, Separator and Button are shadcn's.

**Decision.** `ui/` depends on bits-ui, the headless library shadcn-svelte is built on. A Figma
component is implemented as the shadcn-svelte component of the same name, copied from its registry
with the nova style's classes (the style whose button, select and radii match the Figma kit), and
composed or wrapped rather than rewritten. The Select is the first: `ui/select/` holds
shadcn-svelte's parts, and `options-select.svelte` drives them from a list of options for the
identity UI's callers. The demo keeps its own components.

**Why.** Following the designs exactly is cheapest when the code is built from the same parts as
the designs; a hand-written stand-in drifts, and some, like the select, cannot do what the design
shows at all. bits-ui brings the keyboard, focus and screen-reader behaviour a popover-based control
needs, which a hand-written one would have to get right on its own.

## 2026-12-01 Nothing on the connect screen is required

**Context.** An app could mark a requested drive row as required (`optional` absent), and a
required row kept "Go to app" disabled until it held a drive; a first connect with several drives
also asked which one to use, and an account with none was pitched a drive. The design review on
2026-11-30 settled on one kind of setup item, the ones the app suggests
([#1009](https://github.com/snaha/swarm-id/issues/1009),
[#1031](https://github.com/snaha/swarm-id/issues/1031)).

**Decision.** What an app passes in `ClientOptions.permissions` is what it suggests, and none of it
blocks: every drive row can be left on "None", and "Go to app" is always enabled. The `optional`
flag is gone. An app that asks for no drive sees nothing about drives at connect and gets the
account default; the drive pitch and the default-drive picker are removed. The docs tell app
developers to ask at connect only for what the app cannot start without, and to ask for the rest
with `requestPermissions()` when a feature needs it.

**Why.** The user is in control either way: they can change or remove a drive on the app's page
at any time, so an app has to check `getDrives()` and ask again regardless, and a required row only
added friction to the step that decides whether they use the app at all.

## 2026-12-01 The dependency audit judges a pull request by what it adds, and gates only a release

**Context.** The audit of 2026-11-11 ran on every push to `main` and on pull
requests that touched dependency files, and stopped both production deploys
and the release. Its answer depends on the advisory database, which changes
with no commit here. In 18 days four advisory events turned it red
([#1055](https://github.com/snaha/swarm-id/issues/1055)): two were withdrawn
upstream and one was in lint tooling, and each time the run that failed
belonged to whoever pushed next. Five pushes to `main` were not deployed,
while production went on serving the same lockfile.

**Decision.** Three checks replace the one gate, each tied to what can change
its answer:

- A pull request fails on an advisory it introduces compared with its base,
  and on an accepted entry it leaves with nothing reporting it
  (`audit-pr.yml`). One that both sides have is not the pull request's.
- `main` is audited daily, and when its lockfile or its accepted list changes
  (`audit-drift.yml`). What is reported and not accepted, or accepted and not
  reported, is kept in one issue that the workflow opens, updates and closes.
  It stops nothing. Each change to the issue is posted to Discord when the
  repository has a webhook secret for it; the issue stays the record.
- The release keeps the gate of 2026-11-11 (`audit.yml`), which also runs on
  the release PR, before the tag is cut, once a maintainer approves that PR's
  runs (GitHub holds those of a bot's pull request). `release.yml` runs it for every
  release, `sites`-only included, and both the npm publish and the production
  deploys it calls wait on it. The deploy workflows have no audit of their
  own, so a manual dispatch of one is not audited.

The comparison is ours (`.github/scripts/dependency-audit.ts`) over
`pnpm audit --json` for both sides, so all three ask the registry the same
question and read one accepted list, `auditConfig.ignoreGhsas`.

**Why.** Stopping a push's deploy does not take a dependency out of production, which
already runs that lockfile; it holds back the unrelated change, and it is
pressure to take a fix younger than the release-age rule allows. A check whose
answer follows from the diff blames the change that caused it and can be
required. Drift that no commit causes is a matter of time, so it gets a clock
and an issue. A severity floor would not have done it: of the three advisories
newly published, one was critical, in lint tooling, and one high, withdrawn the
same day. A publish cannot be taken back, and the exact pins hand the lib's
direct dependencies to whoever installs it, so the release stays gated. GitHub's
dependency review was the alternative for pull requests: it asks GitHub's
dependency graph where the gate asks the registry, marks dev-only packages of
this lockfile as runtime, and does not run locally. The cost is that nothing
but the next release forces the issue to be acted on.

## 2026-11-25 Erasure coding is set per write, and core-sdk's splitter builds every tree

**Context.** File Manager sizes its drives for encrypted uploads with medium erasure coding, and
passes a level that `SwarmIdClient` dropped ([#307](https://github.com/snaha/swarm-id/issues/307),
[#928](https://github.com/snaha/swarm-id/issues/928)). The lib built its Merkle trees itself.
core-sdk has the Reed-Solomon parity, the span encoding of the level and the root replicas, but
only behind its own `ChunkSplitter`.

**Decision.** `redundancyLevel` (0–4, Bee's `swarm-redundancy-level`) is an upload option, set per
write, and `getDriveCapacity`/`fitProbability` take it too. A default kept on the drive is a
follow-up. Every upload, level 0 included, is built by core-sdk's `ChunkSplitter`. The lib's own
`ReferenceTree` is deleted. The root replicas go to `/soc`. A file or folder upload gives every
manifest node its replicas too. A node is a single chunk, so it gets no parity. Replicas go direct
unless the caller asks for deferred, on a gateway too, where the content keeps the gateway's own
default. `getDriveCapacity` counts `usedBytes` at the level asked: the used slots, each valued at
what a save at that level and encryption puts in a slot, so the same drive reads a different
`usedBytes` at a different level. core-sdk 0.2 gives each manifest node a random obfuscation
key; every manifest is marshalled under the zero key instead, as Bee marshals a plain manifest, so
the same folder, file or feed manifest keeps one reference. Reading an erasure-coded tree skips its
parity references. Recovering a missing chunk from parity on read is a follow-up. core-sdk moves
to 0.2.2 and bee-js to 13.2.0, so the two share one copy of core-sdk's classes: 0.1.1 corrupted a
lone last leaf at any level above 0 (core-sdk#9, #10).

**Why.** Per write is what FM already sends, and it needs no schema or UI change. One pipeline
instead of a second one for erasure coding keeps one tree that agrees with Bee. The integration
suite checks that a plain upload's reference equals Bee's at every level. The cost is that the
splitter holds a whole batch (up to 128 chunks) before handing it on, where a leaf used to go out
as soon as it was cut. Streaming memory grows by that batch, and a stalled source sends nothing
until a batch fills. The splitter also hashes every chunk a second time. Both are for core-sdk to
fix: 0.3 puts the address on the entry (core-sdk#23), and an eager level-0 batch would restore
per-leaf sending. A replica is a single-owner chunk, and a deferred one is never replaced
(#1026), so replicas follow every other SOC rather than the content. `usedBytes` in raw slots
against a `sizeBytes` in bytes saved after parity read a drive full early, by the level's parity
share; in one unit, the share used is the same at every level.

## 2026-11-24 Issues carry a type, at most one stage label, and topic labels

**Context.** The `Design` label meant both "needs designing" and "visual fix to built UI", and
nothing said when a design was finished, so the issue stayed with the designer. `question` mixed
design questions with technical ones, `bug`/`enhancement` repeated the org's issue types, and most
open issues had no label at all ([#1063](https://github.com/snaha/swarm-id/issues/1063)).

**Decision.** The kind of issue is its issue type (Bug, Feature, Task), not a label. Its stage is at
most one of `needs design`, `needs decision`, `ready for implementation` and `blocked`; no stage
label means not yet triaged. A design is handed off by swapping `needs design` for
`ready for implementation`, with the final Figma frames in a comment, and the designer unassigning.
Checking the built UI against the design is a PR review the designer is requested on. `Design` and
`question` were renamed in place; `bug`, `enhancement`, `help wanted`, `good first issue`,
`duplicate`, `invalid` and `wontfix` were deleted. The state before the change, with a restore
script, is in a comment on #1063.

**Why.** "Ready for implementation" is the moment work changes hands, so it needs a signal of its
own that anyone can filter on. One stage at a time keeps that filter honest. Types and GitHub's
close reasons already say what the deleted labels said.

## 2026-11-23 A stamped SOC upload says it is direct

**Context.** Every stamped SOC upload carried a `Swarm-Tag`: `uploadSOC`
created one when the caller passed none. Up to Bee 2.8.0 `/soc` ignored the
tag and pushed directly. From 2.8.1 a tag alone makes the upload deferred
(bee#5461), and a deferred write to an address the node already holds is
answered 201 and never leaves it: Bee's upload store does not replace a chunk,
only its reserve does. Measured on 2.8.3 (#1016): after a deferred overwrite
all four nodes of the local cluster still served the first version; after a
direct one all four served the second within two seconds. It showed first in
the partition lease's writes, which passed no `deferred`.

**Decision.** A stamper-mode SOC upload always sends `Swarm-Deferred-Upload`,
`false` unless the caller passes `deferred: true`. It makes a tag only for a
deferred upload with none from the caller; a caller's tag is still sent. The
subsidised path is unchanged.

**Why.** A SOC is the one chunk that is written again at its address, and only
a direct push replaces it. The case that matters is a dApp's SOC writer
(`makeSOCWriter`): the proxy forwards the dApp's `deferred`, which is usually
unset, so each rewrite after the first was silently lost to every reader. The
feed updaters rewrite addresses too and now rely on this default rather than
passing `false` themselves. Stating the mode keeps the behaviour independent
of what a Bee version infers from the other headers. The tag is what makes Bee
defer, and a direct single chunk has no progress to track, so making one per
write cost a `POST /tags` for nothing. The caller's `true` is still passed
through, as for data and chunks (2026-09-21).

**Not covered.** A node that holds no reserve copy and read the SOC with
caching on keeps serving that version until its cache evicts it. A read with
`Swarm-Cache: false` avoids it, but Bee's CORS policy does not allow that
header, so a browser cannot send it. Dev mode was not run: the docs say a
dev-mode node serves only deferred uploads, and SOC writes generally pass no
`deferred`, so against such a node they would wait out their timeout as any
direct upload does. Before 2.8.1 `/soc` was always direct, so this restores
that behaviour rather than introducing it.

## 2026-11-25 The bus lease model has drifting clocks and writes that take time

**Context.** The bus lease model counted time the same on every device, and a write was one
instant. `LEASE_WAIT_MS = 8000` against `LEASE_STOP_MS = 6000` was meant to cover clocks
that do not keep the same time, by an amount nobody had worked out. And a write that is
still in flight when its device stops holding was not modelled at all.

**Decision.** Each tick, every device's clock advances by its own amount from `RMin` to
`RMax`. A write starts while its device may write and ends later; it may be acknowledged
only if its device still holds, and may write, in the hold it started in, which is what
`commit()` in `batch-write-coordinator.ts` checks. The new property `AckedExclusive` says
no acknowledged write overlapped another device's hold. Both are in the inductive
invariant, and `check.sh` runs them.

**Why.** The induction states the margin: safe when `RMin * Wait >= RMax * TStop` (checked
for 3:4, with a counterexample to a wait short of it in `DriftShort.cfg`), so 8000 / 6000
tolerates one clock running up to a third faster than another. Real clocks differ by parts
per million, and `absentExceptMs` uses only the monotonic clock while `confirmedAgoMs` takes
the larger of monotonic and wall, so a clock step can only make `holds()` turn false sooner.
The stamp deadline (`leaseValidUntil` in `batch-utilization.ts`) is set and checked on
`performance.now()`, so a wall clock set back cannot let `stamp()` run past the hold either.
For writes, a check at the start alone admits an acknowledged write that overlapped another
holder (`NoAckCheck.cfg`); the check at the end is what keeps an acknowledged write from
overlapping another device that holds. It says nothing about a write still in flight from
an earlier hold, nor about what a failed write leaves on Swarm for the next holder.

## 2026-11-25 The bus lease is proved by an inductive invariant, checked in CI

**Context.** TLC searched the bus lease model's reachable states: complete for two devices
at `TStop = Wait = 2`, and for three devices it stopped after 2 hours at depth 21. That says
nothing about other timings or deeper runs.

**Decision.** `models/bus-lease/IndInv.tla` states an invariant that implies `Exclusion`,
and Apalache checks that `Init` satisfies it and that every step from any state satisfying
it keeps it, with `TStop` and `Wait` symbolic. `.github/workflows/models.yml` runs these
checks with the TLC runs, on changes to `models/` only.

**Why.** An inductive invariant is a proof, not a search: it covers every depth in which
each device starts at most three claims (four, checked for two devices), and with symbolic
constants every `Wait >= TStop`. It also ran in 31 s for three devices. CI runs it only
when a model changes because it proves the model, not `bus-lease.ts`: a code change cannot
change its result. Whether the code follows the model is a separate test. Apalache over
TLAPS for now: TLAPS would cover any number of devices, but only after hand-written proof
steps, and the bounded result, which CI checks for two, three and four devices, is enough.

## 2026-11-23 The bus lease has one model, in TLA+

**Context.** `models/bus-lease` held the model twice, in TLA+ and in Quint. The Quint copy
had fallen behind: it lacked `SessionAge` and `Stall`, and its results predated them.

**Decision.** The Quint copy is deleted. `BusLease.tla` is the model, checked with TLC; the
three-device broken variant that existed only in Quint is `ShortWait3.cfg`.

**Why.** The only Quint backend that finished on this model was TLC, with the same
violations and state counts, so the copy was no second opinion, only a second text to keep
in step by hand. Two models that drift each cover rules the other does not, and neither
then says the protocol as a whole is safe.

## 2026-11-23 A lane message goes through the server, never a DataChannel

**Context.** The signaling transport delivers per peer over that peer's DataChannel when it
reads open, else through the server. A channel reads open for a while after its path has
died, and a message sent on it then is lost without an error, so a claim or its answer
could vanish and the claimant waited out the whole absence window.

**Decision.** `lane-claim`, `lane-free` and `lane-held` are always sent as `relay` frames.
Everything else keeps using the channel.

**Why.** A lane's liveness is measured on the server connection, so that is the path its
messages should share: either both work or the context is not confirmed. Lane traffic was
already sized for contexts with no channel at all, and answers go to the claimant alone,
so the server's message budget holds.

## 2026-11-23 `immutableFlag` is recorded, never checked

**Context.** Three places decided on a batch's on-chain `immutableFlag`. "Use existing batch"
refused a batch that has it set ([#862](https://github.com/snaha/swarm-id/issues/862), the
immutable-import check of #864), on the reasoning that a partition's lock and state chunks overstamp their slots and a
scratch drive reuses its data slots. Resize refused it, and delete-time dilution skipped it,
because Bee's handling of a diluted immutable batch was undefined.
[#1056](https://github.com/snaha/swarm-id/issues/1056) asks for such batches to be usable.

**Decision.** Nothing in Swarm ID decides on `immutableFlag`: import, resize and delete-time
dilution treat an immutable batch like any other. The flag is still recorded on the stamp, as
the chain reports it. This reverses the mutable-only rule of #862; Swarm ID's own purchases
keep passing `false`.

**Why.** The flag's semantics are unclear and it is slated for removal from the contract
([storage-incentives#317](https://github.com/ethersphere/storage-incentives/issues/317)).
Whether data is immutable is then the application's choice, not a property of the batch, and
the contract enforces nothing on it today either. Refusing on it locks out batches a user
already paid for, on the strength of a property that may stop existing.

## 2026-11-18 An entry a context knows of is never taken for absent

**Context.** Bee answers `404`, or `500 read chunk failed`, for a retrieval that failed for
other reasons too (a deadline, no peer to ask), and goes on doing so for that chunk for a
while. A lane is taken again exactly when connectivity has just changed. Two such answers
for the newest pointer entry made a holder resume from an older entry, or from zero, and
stamp over uploads it had acknowledged itself.

**Decision.** A lookup that ends below an entry known to have been published is unsettled:
the context does not resume and does not publish. Known means read or written by this
context in this session, or remembered by the browser from an earlier one (IndexedDB). The
remembered entry is still only a hint for where to search: when it is gone and the search
from nothing ends at or above it, that result is used.

**Why.** Entries are only added, so the newest is never below one that existed; a lookup
that says otherwise is a misread. The test is the result, not whether the known entry is
still there, because a later entry can replace one that is off its search path
(`state-pointer-search.ts`): a device that comes back after others published would
otherwise find its remembered entry gone and never write again. What this costs: a browser
that remembers an entry of a batch whose entries are all gone (a local chain reset that
reissues the batch id) cannot write that partition until its local data is cleared. A
format change is not that case, the store's version bump drops what was remembered.

## 2026-11-18 A room is one protocol version, and the server holds every member to its ticks

**Context.** A claimant waits for every member of its room. A page left open on a build
that answers no lane claim sat in the same room and blocked every lane of its account. The
server was also told to keep a member that never pinged, so that such a page was not
dropped and reconnected every ten seconds, which kept it in the room for good.

**Decision.** The room topic's label names the room's protocol (`bus-context.ts`), and a
build whose members must answer lane claims is `v2`. The server drops any member that
leaves `MAX_SILENT_TICKS` ticks unanswered, with no exemption.

**Why.** A room in which one member cannot be waited for is a room in which nothing can be
taken. A page on an older build keeps syncing with its own kind in the `v1` room; the
server reconnects it every ten seconds there, which costs a handshake and breaks nothing
that worked. Before `1.0` there is nobody to keep (`AGENTS.md`).

## 2026-11-18 A signaling server is required to write a shared drive

**Context.** A context with no confirmed connection to the account's other devices cannot
ask for a lane. A build with no signaling URL, or one whose server was unreachable, waited
thirty seconds and failed with "all slots are held by other devices", while `canUpload`
stayed true and the self-hosting page called the server optional.

**Decision.** There is no fallback to writing alone. A build with no signaling URL reports
`canUpload: false` with `uploadUnavailableReason: no-account-bus` for a split batch, and a
write that could not ask fails as `upload-unavailable` with that reason
(`AccountBusUnavailableError`).

**Why.** Writing without asking is what the lanes exist to prevent: a second device of the
account may be writing the same partition, and nothing on Swarm says so. A subsidised
gateway, where one is configured, is still the fallback, as for any other reason.

## 2026-11-18 Only Bee's own answer makes a pointer entry absent

**Context.** The search for the newest state-pointer entry read any failure but its own
timeout as "this entry does not exist". A dropped connection, a rate limit or a proxy's
502 on one read made a lane resume from zero or from an older entry, and the slots of
acknowledged uploads were issued again.

**Decision.** An entry is absent when Bee says so: `404`, or `500` with Bee's message
`read chunk failed`. Every other failure leaves the entry unsettled, the lookup is
inconclusive, and the lane is not written (`isChunkAbsent`).

**Why.** The `500` is included because it is how Bee reports a chunk nobody has when the
node asked is itself the closest to the address and has no peer to ask (`no peer found`):
always on the four-node local cluster, and occasionally on a real node. Treating it as
unsettled would make a fresh partition untakeable there. Its cost: a node that is the
closest and has not yet received an entry published elsewhere reads it as absent, as it
would with a `404`.

## 2026-11-18 An upload is acknowledged under the hold it began with

**Context.** The coordinator checked that some lane was held before it published an
upload's counter, and not after. An upload was acknowledged when its connection was
replaced or its write path rebuilt (a top-up, a dilute) while the publish ran, and when its
lane was lost and taken again while it uploaded: the new hold starts from the published
counter, which knows nothing of the first upload's stamps.

**Decision.** Each bind and each loss of the bound lane is a hold of its own. An upload
remembers the hold it began with, and is acknowledged only if that hold stands before the
publish and after it. The publish asks once more just before it writes the pointer entry.

**Why.** The pointer entry is the one write the next holder acts on. An entry written
after the lane went can land after the next holder read the lane, which then resumes below
an acknowledged upload. The window that remains is the pointer upload itself, and it is
open: the entry's stamp is refused past `LEASE_STOP_MS`, two seconds before anyone may take
the lane at `LEASE_WAIT_MS`, but nothing bounds the request that carries it. One that reaches
Bee later than that can land after the next holder read the lane; both then write entry
S+1, at one address and one reserved slot, and if the old holder's lands last the new
holder's acknowledged reservation is lost. A deadline on the request would not close it,
since an aborted request may already have reached Bee. The same two seconds are the margin
for two clocks that do not tick at quite the same rate.

## 2026-11-18 A lane message counts its sender as present, on every path

**Context.** Hearing from a peer the room view does not contain restarts that peer's
absence clock (`ResetOnContact` in `models/bus-lease`). The rule was applied only where the
transport names the sender. `BroadcastChannel` names none, so a tab whose stream from the
server had stalled for a moment answered a claim from another tab of the same browser,
still saw the room as empty, and took the lane the other tab then took too.

**Decision.** A lane message says who sent it, and that sender is noted on every transport
whichever path the message came by. An answer of "held" withdraws the sender's earlier
"free". Answers go to the claimant alone, and a context that stood down for a lower id
does not ask again before its next confirmation.

**Why.** The model had no stream that stalls and recovers on the same connection: its room
view moved in step with the server. With that added (`Stall`), `Exclusion` holds only with
the reset on every path (1,168,225 states) and `NoContactReset.cfg` shows the two-tab
trace. The last two rules are about load, not safety: answers sent to the whole room and
losers asking again within 250 ms passed the server's message budget from about six
contexts on the relay, and the server then disconnected holders.

## 2026-11-18 The account sync writes no counter rows to Swarm

**Context.** After its upload the SwarmID tab's sync wrote the changed rows of the local
counter cache to Swarm, through a stamper bound to no lane. Those stamps went to partition
0's reserved slot whoever held that lane, and could land on another device's published
state. Nothing read the rows back.

**Decision.** The rows are not written. The counters travel as the lane's published state
(`partition-state.ts`), and a chunk stamped at a reserved slot names the slot.

**Why.** A second copy nobody reads bought nothing and put the copy that is read at risk.

## 2026-11-18 Open: a signaling deploy that overlaps

The signaling server closes every connection on `SIGTERM`, so a context is not left
confirmed by an instance that is being replaced. What is not decided: while the platform
runs the old and the new instance side by side, a context that joins the new one sees an
empty room and may take a lane after `LEASE_WAIT_MS` that a context on the old instance
still holds. Closing it needs the new instance to answer no ping for longer than the
overlap, which stops every write for that long after each deploy. The same holds for one
account reached through two signaling URLs (a signaling PR's preview and the `main` build
share an origin and storage, and sit in different rooms).

## 2026-11-18 The live Relay suite runs where a Relay change can show

**Context.** `relay.live.test.ts` quotes Relay's real API and ran as a job of
`ci.yml` on every PR. Relay changes without a commit of ours, so a bad hour
there turned every open PR red whatever it touched (#843), and runs that
started together were answered with HTTP 429 (#1049).

**Decision.** The suite has its own workflow, `live-contracts.yml`. It runs on
a PR that touches the payment code, the suite's config, the lib's timeout
helpers or the lockfile, on every push to `main`, nightly, and on demand. Its
runs share no concurrency group.

**Why.** A red check on a PR should mean the PR broke something. `main` and the
nightly run still date a change on Relay's side to a day, though a failed
nightly run notifies only whoever last edited its `cron` line, so it is seen by
opening the Actions tab. A workflow of its own takes a `paths` filter and a
schedule without either applying to the rest of CI. The filter alone removes
almost all the overlap behind the 429s: every one recorded in #1049 came from a
PR that no longer runs the suite. A shared concurrency group was rejected:
GitHub holds one pending run per group, so a queued PR run would be dropped for
a later run on another ref, and the nightly run tests `main`, never that PR's
head. The 429s that remain are the suite's to handle (#1049).

## 2026-11-18 Streaming transfers are pulled over `postMessage`

**Context.** `uploadData` and `actUploadData` took only a `Uint8Array`, so a
caller read a whole file into memory and the iframe bridge copied it again
(#930, #523). Measured with the demo's `/safari-check` page on the #979
preview, 2026-11-17: desktop Safari 26.5.2 throws `DataCloneError` on a
transferred `ReadableStream`, while desktop Safari 27.2 and iOS 27.2 Safari
(simulator) transfer it. All three hand a 5 MB blob back from `Blob.stream()`
as one piece. The page re-runs both measurements, under Transport, in
whichever browser opens it, with no connection needed.

**Decision.** A `Blob`, `File` or `ReadableStream` crosses the bridge as
pieces of up to 256 KiB, one per pull from the receiving side, buffers
transferred; a `Blob` is read with `slice()`. `uploadFile`, `uploadFiles` and
`downloadFileStream` use the same transport, and a folder's files are pulled
one at a time, each pull naming its file. For a streamed input,
`requestOptions.timeout` bounds silence rather than the whole call, which
narrows "A per-call timeout bounds the whole round trip" below: the client
lets the proxy stay silent for it, at least 2 minutes by default, and the
proxy lets the source, or a download's reader, stay silent for at least 2
minutes or a longer `timeout`, then fails the transfer. An upload's source
gets 10 minutes at most whatever `timeout` asks; a download's reader has no
such ceiling. While the client reads the source it waits on the proxy's
deadline for it plus 10 seconds, so a proxy that has gone cannot leave the
call pending forever. `uploadFiles` gives its drive's write lock up at the
next file boundary once it has held it for 30 seconds, and queues for it again,
saying `requestQueued` as any write does, before the next file; the manifest
is written in the last session. A single file holds the lock for its whole
length. A file that cannot be read fails the folder with an error saying the
files before it were uploaded but no reference reaches them. The browser test
of all this runs on a workflow of its own, `streaming-transfer.yml`, filtered
to the streaming code, not inside the device suites' run. (#1043)

**Why.** One transport that works on every engine beats a fast path plus a
fallback for the Safari versions still without stream transfer, and a pull
costs under 0.25 ms against a node that takes milliseconds per chunk. Pulling
is the backpressure: nothing is read faster than the node takes chunks. A
whole-call bound cannot fit an upload of unknown length, so silence is what is
bounded. The source's own deadline exists because the upload holds the drive's
cross-tab write lock: without it, one app's stalled source blocks every writer
to that drive on the device, the identity UI included. For the same reason a
caller's long `timeout` does not lift it past 10 minutes: a source that silent
has stalled, and every other writer is waiting on it. A download's unread
stream holds no lock, so its caller's `timeout` stands. What a write queued
behind such an upload does is the entry below.

A folder streamed from disk can hold its drive for hours, and every other
write to that drive on the device, account sync and the identity UI included,
would wait the whole time. A file boundary is where the lock can go at no
cost: a file's reference is final once its tree is up, and the session that
ends validates the lease and publishes the partition state as any write does,
which is what makes the finished files' chunks durable. Thirty seconds keeps a
folder of small files in one session rather than paying a lock cycle and a
partition-state publish per file. Inside one file there is no such boundary:
yielding there would carry a half-built tree across sessions, so one huge file
holds the drive for as long as it takes. That is accepted: the lock is still
released when the file is done, and a stalled source still fails at its
deadline.

## 2026-11-18 A request's timeout does not count the wait for its drive

**Context.** Writes to one drive run one at a time, under its cross-tab lock
and its partition lease, and the client's timeout ran from the moment a
request was posted. A write behind a long upload therefore timed out while
nothing was wrong, and then ran anyway once the drive was free, spending
stamps for a caller already told it had failed.

**Decision.** Once a write has waited a second for its drive the proxy says
`requestQueued`, then on a 5-second beat; the client waits the longer of the
request's timeout and 90 seconds between beats, and `requestStarted`, said
only after `requestQueued`, resumes the timeout with what the write's active
time before the wait left of it: the timeout bounds the time a write is not
queued, however often it queues, and the client ignores a `requestStarted`
that follows no `requestQueued`. A write
that gets its drive within the second says neither. A request that expires on
that silence says so, and how long it waited. Nothing caps the queue, the
request's timeout included: a write's time queued behind another write on the
same drive is unbounded, and `requestOptions.signal` is how a caller caps it.
Only the waits themselves beat: the queue for the drive's cross-tab lock and
the sleeps between partition-slot scans, which end within 45 seconds. The
timeout still covers everything else: the work before the write queues (its
tag, ACT keys), that first second, and, resumed by `requestStarted`, the
drive's setup, the lease scan and the upload, so a hung step anywhere times
out.
On the local cluster an encrypted upload moves about 1.8 MiB a second, so a
file of a few GiB holds its drive for hours. Every request that expires on the
client is aborted in the proxy, and a write aborted while it queues for the
lock, or waits for a partition slot, stops waiting at once and claims none.
This narrows "A per-call timeout bounds the whole round trip" below. An
upload's progress is posted at most every 250 ms, the last report always.
(#1042)

**Why.** A lone write is most writes, and saying nothing for it costs no
messages and shows an older client, which knows neither, nothing it would
reject; a second is short enough that a caller's timeout does not run out
before the client hears the write is queued. The beat is what tells a long
queue from a proxy that has died: a dead one says nothing and is still caught
within 90 seconds, or the request's timeout when that is longer. A browser may
run a hidden page's repeating timers only once a minute, so a live proxy's
beats can arrive a minute apart: 90 seconds is that minute plus slack. No
fixed cap fits both a small write and one behind a multi-hour upload, and the
holder is ended by its own deadlines; a caller who will not wait passes
`requestOptions.signal`. A report per chunk is hundreds of thousands of
messages for a large file, each parsed on the dApp's main thread.

## 2026-11-18 Every upload builds its Merkle tree as the chunks are sent

**Context.** A plain upload and an encrypted one each had a pipeline of their
own. Both cut the whole input into chunks first and built the tree a level at
a time over every reference, so memory grew with the input, and a plain upload
sent its chunks one after another whatever `concurrency` said.

**Decision.** One pipeline serves both. It reads the input as a sequence of
pieces, sends each 4096-byte chunk through a window of at most `concurrency`
sends, and keeps one partial intermediate chunk per tree level, wrapping a
level the moment it is full. Plain uploads honour `concurrency`; left unset
they still go one at a time. References are unchanged. (#1041)

**Why.** A chunk's reference follows from its bytes, so the tree never has to
wait for the node, and what an upload holds is then bounded by the window
rather than by the input. That bound is what lets an input larger than memory
be uploaded at all, and waiting for a free slot in the window is the
backpressure such an input needs.

## 2026-11-18 Previews use production's signaling server; a PR that changes the server gets a Render instance

**Context.** The GitHub Pages builds (`main` and the per-PR previews) had no signaling
server: they were built without `PUBLIC_BUS_SIGNALING_URL`, and production's server admitted
only its own origin. A preview could not show anything that needs two devices, nor a change
to the server itself.

**Decision.** Production's server admits `https://swarm.snaha.net`, and every build there
uses it. A PR that touches `signaling/` deploys its head commit to one free Render web
service (`render.yaml`) and its preview is built against that instead.

**Why.** Production's server already tracks `main` on every push, with no cold start, so
nothing else has to be kept on `main`: a second server that also had to follow `main` went
stale on a push to `main`, on a failed restore, and on a PR that reverted its server change.
Preview traffic on production's relay is the accepted cost; rooms are per account. The
Render instance exists only because a PR's server cannot run in production's container
without restarting production. It is one shared instance (two open PRs that both change
the server take turns), it sleeps after 15 idle minutes, and an account open in such a PR's
preview and in another preview does not see itself live, since the two sit on different
servers.

## 2026-11-17 The local counter cache has one layout for every depth

**Context.** The IndexedDB rows were uint16 up to depth 31 and uint32 above. A dilute from
31 to 32 read the old rows under the new layout and got zeros (#463).

**Decision.** Rows are always uint32: 64 rows of 1024 counters. The cache version is bumped,
which drops existing rows; they re-derive on next use.

**Why.** Deleting the switch removes the crossing, where invalidating the cache at dilute
time would only handle it, and every device would have to notice the dilute. The cost is
128 KB more per batch in IndexedDB below depth 32.

## 2026-11-17 A late confirmation does not end a hold

**Context.** A holder that went `LEASE_STOP_MS` without a confirmed round trip with the
signaling server dropped its lane when the confirmation did arrive, and had to wait
`LEASE_WAIT_MS` to take it again. A tab whose main thread was busy for six seconds (an
upload preparing its chunks) lost its lane with nobody else asking for it.

**Decision.** An overdue holder still may not stamp, and leaves claims unanswered (a
starved tab wakes to the queued claims before the server's answer, and "free" there gave
the lane away). Once the same connection is confirmed again it carries on; a write or a
stamp that finds the confirmation overdue waits for it. A new connection holds nothing,
as before.

**Why.** A claimant takes a lane only from "free" answers and from peers absent from the
room for `LEASE_WAIT_MS`. A holder on the same connection was never absent, so only its own
"free" can have given the lane away. `models/bus-lease` holds `Exclusion` with this
(421,149 states).

## 2026-11-17 Partition state is published as SBU1 leaves, with no depth on the wire

**Context.** The counter was serialized as fixed uint16 or uint32 chunks chosen
from the batch depth: 32 or 64 chunks, all of which a spread-out upload
rewrote, and a layout that changed when a dilute crossed depth 31 to 32
(#463). #918 fixed this on the lock-based stack, which is not continued.

**Decision.** Taken over from #918: the counters are packed with the leaf
encoding of Nectar's SBU1 usage snapshot, a frame (base and bit width) chosen
per publish from the counters' spread, deltas packed to that width, outliers
as exceptions. The frame rides in the reference chunk under topic domain `v2`.
State under `v1` is not read. Not taken over: #918's changes to the local
cache rows, which were built for tabs sharing one partition. The holder keeps
its publish baseline in memory instead, as exactly the counter it last read or
published.

**Why.** Nothing published depends on the depth, and a takeover reads 8–24
chunks instead of 33 or 65. Not reading `v1` means a lane's first take under
`v2` resumes from zero; accepted while the version is `0.x`. The widest delta
is 23 bits, so that the frame, 128 exceptions and a reference per leaf fit one
chunk. The baseline lives in memory because each tab now holds its partition
alone and reads the published counter when it takes one, so there are no
shared rows to certify. The cache rows still depend on the depth, so a dilute
across 31 to 32 on a live drive is not handled by this change.

## 2026-11-17 Each tab holds a partition for itself

**Context.** The bus lease was decided with "several tabs of one device keep
coordinating as they do" (2026-11-16): tabs shared a held partition through a
record in local storage, and a reloaded tab took it up again at once. Wiring
the protocol showed this does not fit it. The model's participant is one
process with one connection, and its safety rests on a participant that
reconnects holding nothing. A tab that reconnects and reads the device's hold
from a shared record holds again without asking, while another device that
saw every tab of this one gone for the wait has taken the partition: both
write.

**Decision.** Every context (a tab, an iframe) is its own participant, named
by its current connection to the signaling server. It asks for a partition
like any other context and is handed one by whoever holds it and is not
writing, a tab of the same browser included. The local lease record and the
take-up on reload are removed. A new or reloaded context waits until it has
been in the room for 8 s before it writes. This reverses the tab sentence of
the 2026-11-16 entry and may be revisited.

**Why.** It is the protocol exactly as checked, with no state shared between
contexts to get wrong. The cost is the wait on every page load, and that two
tabs of one browser hand a partition back and forth when both write and the
other partition is taken. Sharing between tabs would need the model extended
with tabs first; one way is a single tab per browser speaking for the others,
which keeps the sharing but adds a hand-off when that tab closes. Revisit if
the wait or the hand-offs between tabs show up in use.

## 2026-11-17 Nothing on Swarm says who holds a partition

**Context.** With the lease on the bus (2026-11-16) and the state pointer
found by search (below), the lock chunk and the intent and occupancy beacons
have no reader left.

**Decision.** They are removed, with the refresh timer, the idle release, the
release sentinel and the lease messages that sped them up. A claim first asks
whether a partition is held at all, and only then asks a holder to hand over,
so a newcomer takes a free partition before it disturbs anyone. The signaling
server drops a room member that stops answering its ticks. A process without
a bus (a script, a test) cannot write a partitioned batch.

**Why.** Each removed piece was a write to a fixed address read through
caches, or a timer covering for one. Removing the beacons also closes the gap
the entry below left open: nothing is written to the reserved slot any more
that the publish cannot steer away from the pointer entries. A member that
answers nothing must go because a claimant waits for everyone present, and a
frozen tab's browser keeps its socket open.

## 2026-11-17 The state pointer is a numbered, write-once entry found by search

**Context.** The partition's state pointer was written at an address derived
from the current 30-second window and rewritten there by every publish and
every refresh tick. A taking-over device found it through the lock chunk's
`leasedUntil`. Rewriting an address is what proved unreliable for the lock
(#1017): a deferred upload loses the new content and a node that cached the
old content keeps serving it. The lock chunk is also going away (the partition
lease moves to the account bus), and its timestamp with it.

**Decision.** Each publish writes the pointer as the next numbered entry, at
an address computed from the number, and no address is written twice. A reader
searches for the highest number: the powers of 8, then 8-way splits. It starts
from the last entry the device knows, kept with the stamper's synced
reference. The search is fixed, so the entries any later search depends on are
a small computable set, and the writer keeps every chunk it places in the
reserved slot out of their buckets. An idle holder writes nothing. A holder
that does not know the newest entry for sure searches before it publishes. A
search with an unsettled read above its answer fails safe, also on a partition
nothing was published on.

**Why.** A fresh address per publish has no older version for a cache to
serve, and the lookup needs neither a clock nor the lock. Numbers and not
timestamps, because two devices whose clocks differ by more than a publish
interval would order states wrongly. The entries stay in the reserved slot and
do not move to a data slot, because a data slot would spend drive capacity on
every publish and wrap away on a scratch drive. The price is that a later
reserved-slot write can replace an entry, which is why the search must be
fixed and its entries protected. Measured on the public gateway, a read of an
absent chunk answers in about half a second, so the usual lookup is one such
round and a cold one over 10,000 entries about eight. Not solved here: the
intent and occupancy beacons sit at fixed addresses in the same slot and can
still replace an entry, until the bus lease removes them.

## 2026-11-16 A transport answers two liveness questions, at the server's pace

**Context.** The bus lease (next entry) needs to know whether this context's
own connection works and whether another device is gone. The signaling server
is the first service to answer that; Swarm's pub/sub (BPS, bee#5626, SWIP-60)
is a likely second, and it has no join or leave notices and no acknowledgement
of a publish.

**Decision.** A transport that crosses devices answers `confirmedAgoMs()` and
`absentExceptMs(deviceIds)`: how recently this context's connection was
confirmed, and for how long nobody but the named devices has been present.
The lease asks nothing else about liveness. Both must come from one
authority: a device shown absent over a span had no confirmation within it.
The second question is asked about everyone outside a set, so that a device
this context has never heard of counts too. On the signaling server the confirmation is a
`ping`/`pong` round trip, timed from when the ping was sent, and the server
asks for one with a `tick` every 2 s.

**Why.** `peer-left` is a fact about sockets on one server; a contract in its
terms could not be met by a broker that reports no departures. Stated as two
durations, the signaling server meets it from its room and BPS can meet it
from a context's own messages coming back in the broker's order. The server
sets the pace because a hidden page's timers are throttled to about one a
minute while its message events are not, and a holder that cannot confirm its
connection stops writing.

## 2026-11-16 The signaling server is a single instance

**Context.** With the lease on the bus, the server's room is what says a
device is absent.

**Decision.** One instance serves all rooms. If it is ever scaled out, an
account is routed to one instance by a value derived from its key.

**Why.** Two instances with a room each for one account would show two devices
each other's absence, and both could hold the same partition.

## 2026-11-16 The partition lease is held over the account bus

**Context.** The lease was a lock chunk overwritten in place on Swarm. That
depends on several Bee behaviours holding at once: uploads being direct, no
node or cache serving an older copy, a header browsers may not send (#1016,
#1017). A stack of PRs built further on it (#918 to #1007).

**Decision.** Devices agree on who holds a partition over the account bus,
following the protocol checked in `models/bus-lease`. A context writes only
while it holds the partition and its connection was confirmed recently; one
that cannot reach the signaling server is read-only. A context waits after
joining before it may treat a device it has not seen as absent; the starting
values are a 2 s tick and a 6 s limit on an unconfirmed holder, which makes
that wait 6 to 8 s. Several tabs of one device keep coordinating as they do.
The utilization state stays on Swarm, at a new address on each publish. The
stack is not continued: the work starts from `main` and takes from the stack
only what does not depend on the lock chunk.

**Why.** Mutual exclusion needs one answer to "who is here", and a chunk read
through caches does not give one. The wait is paid once per page load and
starts when the proxy loads, so it is mostly over before the first upload.
Read-only without the server is the simple rule, and the one the model was
checked with.

## 2026-11-13 SvelteKit 3, with `$lib` kept as an alias

**Context.** SvelteKit 2 carried two advisories fixed only in 3.0 and pinned
the apps to vite 7, whose dev-server advisories were accepted on the audit
list (#1020, #1021). SvelteKit 3 requires vite 8, vite-plugin-svelte 7 and
TypeScript 6, and no longer generates `$lib`: its replacement is the `#lib`
subpath import, which requires a file extension on every import.

**Decision.** The whole pinned toolchain moves at once: SvelteKit 3,
adapter-static 4, vite 8, vite-plugin-svelte 7, TypeScript 6 in every package.
The SvelteKit config lives in each app's `vite.config.ts`, and public
variables are declared in `src/env.ts`. `$lib` stays, through SvelteKit's
deprecated `alias` option.

**Why.** Moving everything together keeps one TypeScript and one vite across
the monorepo, which is what the pin is for. `$lib` stays because `#lib` would
rewrite some 800 import lines and add the extensions the import style omits;
that is its own change (#1025), due before SvelteKit drops `alias`. TypeScript 6
types a `Uint8Array` by its buffer, and neither a Web API nor a message schema
takes one that may sit on shared memory: the lib casts where it hands bytes to
either (`webBytes`), so the byte types it publishes stay as they were.

## 2026-11-12 The dApp session follows a drive's depth from the chain

**Context.** The proxy re-read each granted drive's lifetime from the chain
(#927) but kept the stored depth. A drive resized outside the app (another
device, another wallet) stayed at its old capacity in every dApp session until
the identity site was opened and wrote the new depth back (#1018).

**Decision.** The contract read that gives the lifetime also gives the depth;
the proxy keeps the deepest it has seen per batch in memory, lays it over the
stored record, and rebuilds a write path built shallower. Like the lifetime it
is never written back.

**Why.** A depth only grows on chain, so the deeper of the two is always the
truer, and a lagging RPC cannot shrink a drive. Writing back stays the identity
site's job: a proxy that published would have every open dApp session racing
to publish the same reading. The rebuild may abort an upload in flight, as a
resize arriving through storage already does.

## 2026-11-11 A dependency audit gates the release and the production deploys

**Context.** `pnpm audit` was run by hand, when someone thought of it, and its
findings went into `overrides`. Nothing stopped a release or a deploy from
shipping a dependency with a published advisory.

**Decision.** `pnpm audit` runs before the npm publish and before both
production deploys (DigitalOcean and the `main` build on GitHub Pages), and a
red run stops them. PR previews are not gated. It covers dev dependencies too,
at every severity. An advisory that is accepted is listed with its reason
under `auditConfig.ignoreGhsas` in `pnpm-workspace.yaml`. Each group names
the issue that clears it, and the audit fails on a listed advisory that is no
longer reported, so the list shrinks as fixes are taken.

**Why.** The exact pins and the release-age gate cover a release nobody has
reported yet; the audit covers one that has been. Dev dependencies are in
scope because the apps bundle theirs: `svelte` and `@sveltejs/kit` are
`devDependencies` of `ui/` and ship in every page, which `--prod` would skip.
No severity floor, because the list is what makes a clean run possible, and a
floor would hide the next moderate advisory in code that does ship. Previews
stay open so that a new advisory does not stop review of unrelated work.

## 2026-11-10 `useWebSocket` applies to every stamper upload

**Context.** Only encrypted uploads read the option; a plain upload took HTTP
without saying so. Bee's `/chunks/stream` defers a chunk exactly when the stream
has a tag, and has no pinning.

**Decision.** Plain uploads use the stream too, and a refused upgrade fails the
upload instead of falling back to HTTP. A direct stream goes untagged, and
`pin: true` or a `tag` without `deferred: true` is rejected before the write
lock is taken, wherever the upload goes to a stamper. A deferred stream the
node gives no tag for is rejected too, and tag 0 is no tag, as Bee reads it.
Subsidised mode keeps HTTP and rejects none of these. An ACT upload sends its
content over the stream as well. Single-chunk writes do not take the option in
their type.

**Why.** The transport has nothing to do with encryption, and the gateway
argument for skipping it applied equally to encrypted uploads, which already
fail there with an error naming the cause. An untagged direct stream keeps the
`deferred` contract of 2026-09-21, at the cost of Bee handling direct chunks one
at a time. A `tag` would defer the stream, so dropping it unannounced would be
the same silent difference as the dropped option, and an untagged deferred
stream would be a direct upload. A dApp cannot choose subsidised mode, and the
data still lands, so that case is documented on the option rather than
rejected: refusing there would make one call succeed or fail by the account's
drive. The stream carries only content-addressed chunks, and one chunk gains
nothing from it, so a single-chunk write offering the option would only drop it.

## 2026-11-09 Dependency versions are exact

**Context.** Dependencies were pinned once (#18); caret ranges crept back through
feature PRs, 35 of them, including `@ethersphere/bee-js: ^13.0.0` in four
packages. `@ethersphere/bee-js@13.3.0`, published 2026-11-09 with a malicious
`postinstall`, sits inside that range. In this repo three things stood in its
way: the lockfile, resolved to 13.0.0; pnpm's release-age gate, which refuses
a release under a day old on a fresh resolution; and `allowBuilds`, which does
not name bee-js, so its `postinstall` would not have run. An npm consumer of
`@snaha/swarm-id` has none of them: `0.8.0` shipped `^13.0.0`, so a fresh
install while 13.3.0 was up could resolve to it and run the script.

**Decision.** Every `package.json` names an exact version, `savePrefix: ''`
makes `pnpm add` write one, and a bump is a reviewed edit plus `pnpm install`.
pnpm's release-age gate stays at its default of one day; a release that must
ship younger than that is named in `minimumReleaseAgeExclude` in the same PR,
since a local override does not survive CI's frozen install. (#982, #984)

**Why.** A range lets the registry decide what a fresh resolution installs,
and a compromised release is pulled within hours of the first report, after
the installs it was aimed at. The published `package.json` is the only one of
these defences that travels to whoever installs the library, so the exact
version there is what protects them. In the repo it makes the diff the place
where an upgrade is seen; the age gate holds back any fresh release, whether a
range reaches it or a pin names it on purpose. Three days was considered for
the gate, to span a weekend; the default was kept because a takedown takes
hours, not days, and the exclude list already carries the deliberate
exceptions.

## 2026-09-21 Stamper-mode uploads honour the caller's `deferred`

**Context.** Every data and chunk upload in stamper mode forced
`deferred: false`, so a caller's `true` was silently dropped.

**Decision.** Stamper mode passes the caller's `deferred` through. (#784)

**Why.** Setting the flag from `getNodeInfo()` is the documented remedy for a
node that needs it, and dropping it made the upload time out anyway.

## 2026-09-17 A per-call timeout bounds the whole round trip

**Context.** `requestOptions.timeout` reached only the Bee request inside the
iframe, while the client's own round-trip timer kept the constructor default.

**Decision.** The per-call value bounds the client's round-trip timer as well
as the Bee request. (#775)

**Why.** A per-call value above the default still rejected at the default,
with the same message the caller was trying to escape.

## 2026-09-11 Balances are read through the chain's own endpoint

**Context.** #534 read balances through the wallet wherever it was on the
selected chain, for the figures the wallet itself shows.

**Decision.** Balances are read through the chain's own endpoint, never the
wallet. Reverses #534.

**Why.** Over WalletConnect every read is a relay round trip to the user's
phone, and a session left holding responses nobody is waiting for redelivers
them for the rest of its life.

## 2026-09-11 `AlreadyKnown` from a node is a success

**Context.** `AlreadyKnown` took the write retry's rethrow branch.

**Decision.** It counts as a successful broadcast: the node has the
transaction.

**Why.** Once a send reached any mempool, every resend of those bytes failed,
the user's Try again included, because the nonce and the payload do not change
on their own.

## 2026-09-04 One saved session per dApp origin

**Context.** Storage is partitioned by iframe origin and top-level site, and a
site ignores the subdomain, so two dApps under one site share a store. The
saved session lived under one fixed key.

**Decision.** The handover is saved under
`partitionSessionStorageKey(parentOrigin)`. (#671)

**Why.** The second dApp to connect overwrote the first one's session, and
both needed the popup again on every reload.

## 2026-09-04 A refused handover ends the connect attempt

**Context.** A payload that failed the schema left the proxy's spinner running
while the popup, which cannot tell it was refused, said "Connected!". It was
also rejected further on as coming from an unauthorized origin.

**Decision.** A refused handover ends the attempt it belongs to, and the log
names the schema failure. (#587, #678)

**Why.** A refused handover is the ordinary way a version-skewed identity
deployment fails, and it must not read as an origin bug. Only closing the
popup cleared the spinner, which the user had no reason to do.

## 2026-09-04 Lease lanes are per (batch, partition)

**Context.** One partition-lock namespace was shared across all of an account's
batches.

**Decision.** Lock, intent and occupancy addresses are derived per (batch,
partition), and a `lease-request` names its batch. (#589)

**Why.** A holder on one batch and a waiter on another contend for nothing.

## 2026-09-04 A connected app's membership merges on the fields that state it

**Context.** One clock bumped by every write ranked the entry, so a drive
picked on a stale copy outranked a revoke and restored the credential it had
cleared. A dApp-initiated Disconnect wrote `lastConnectedAt: 0`.

**Decision.** Membership merges on
`max(revokedAt, disconnectedAt, lastConnectedAt)`, and a Disconnect sets
`disconnectedAt`. (#681, #682)

**Why.** A zero loses every merge, so the entry's old timestamp came back on
the next fold and the Disconnect never reached a peer.

## 2026-09-03 Only a genuine sign-in re-activates a device

**Context.** `mergeDevices` stamped our own entry on every poll, and the
announce path read a tombstoned self as "not yet announced".

**Decision.** A poll touches neither `removedAt` nor `lastSignedInAt`.
Re-activation happens at `reactivateThisDevice`, the one seam that can tell a
user unlocking their account from a timer. A tombstoned self stands down.
(#337, #611, #652)

**Why.** Clearing the tombstone undid every removal on the next round, and
republishing without it resurrected the device on every peer. Stamping the
field made every fold a byte change, which a proxy holding a partition
answered with a bus delta and a stamped feed write.

## 2026-09-03 Device names and app grants have clocks of their own

**Context.** Three dApps on one Safari are three partition devices, and a
corrected label moves neither `lastSignedInAt` nor `removedAt`.

**Decision.** A device's name merges on its own `nameUpdatedAt`, and a
connected app's grant field by field on its own clocks. (#643, #663)

**Why.** Without a clock a corrected row ties with every stale copy of itself
and loses, so every other context keeps the stale name forever.

## 2026-09-01 A partitioned session survives a reload

**Context.** The handed-over session lived only in memory, so every page load
re-ran the connect popup. On Safari, where partitioned is the ordinary mode, a
plain reload was a logout.

**Decision.** The handover is persisted in the partition's own store, under
the same 30-day deadline as the unpartitioned path. A restored session comes
up at once and checks the account's Swarm state in the background. (#635)

**Why.** The deadline cannot see a revoke made while the tab was closed, and
persisting removes the re-handshake that caught it. Trusting local storage
first and learning of a remote revoke after is what the unpartitioned path
already does.

## 2026-09-01 A session requires the account projection

**Context.** A payload with no account built a "download-only" session with no
stamps and no `derivationKey`.

**Decision.** `AuthDataSchema` requires the projection, so such a payload is
refused. (#642)

**Why.** Without a `derivationKey` a session derives no bus topic, joins no
room and can never be told it was revoked. No session beats a session nothing
can reach.

## 2026-09-01 An endpoint that cannot be identified gets no bridged rail

**Context.** A genesis probe that blipped was routed like a proven dev chain.

**Decision.** "Not proven mainnet" is not "proven dev": an unidentified
endpoint gets no bridged rail.

**Why.** A wallet pointed at real Gnosis was offered a local rail that takes a
deposit on a chain the destination has never heard of.

## 2026-08-31 The auth transport follows the storage mode

**Context.** `connect()` picked its transport by user agent, so a partitioned
Chromium was put on the storage-event path while only WebKit got the handover.

**Decision.** The iframe's storage probe decides, and `proxyReady` reports it.
(#613, #630)

**Why.** A partitioned iframe can only be reached by the popup it opened
itself, and no user agent says which mode an iframe is in.

## 2026-08-31 A handover carries only what the grant names

**Context.** The partitioned handover shipped every stamp with its signer key.

**Decision.** The handover is limited to the stamps this app's grant names.
(#578)

**Why.** The session runs in a context embedded by an arbitrary dApp page. It
can only spend the drives it was granted, so the other signer keys are pure
exposure.

## 2026-08-31 The payment method is chosen before any balance read

**Context.** The funding seam was the only place to choose, and it is raised
only when the owner address is short.

**Decision.** The chooser precedes the balance read. (#619)

**Why.** An account holding funds from an earlier attempt was committed to the
built-in engine with no way to say otherwise, and a purchase that could not
reach the chain failed before the question was put.

## 2026-08-27 The signaling room topic travels in the `join` frame

**Context.** The topic travelled as `/?topic=<hex>`.

**Decision.** It goes in the first frame, and the URL form is refused. (#577)

**Why.** The topic is the room capability, and query strings are recorded by
every ingress and proxy access log.

## 2026-08-27 A device registry merge is saved when any field moves

**Context.** The refresh persisted a merge only when the list got longer.

**Decision.** A merge that moved any field is saved, `lastSignedInAt` and
tombstones included.

**Why.** `activeDeviceIds` prunes the rival set on those fields, so a peer the
roster shows as live could age out of the stored copy, miss the intent round
and dual-acquire.

## 2026-08-26 Bus channels are per account

**Context.** The local channel was one origin-wide constant, harmless while the
only traffic was batch-scoped counters.

**Decision.** The topic comes from `deriveBusContext`, the same value the
signaling transport uses as its room.

**Why.** `account-delta` carries `postageStamps[].signerKey`, so co-resident
accounts must not share an unencrypted channel.

## 2026-08-26 A `lease-request` ranks the holders

**Context.** One waiter's `lease-request` made every idle holder yield.

**Decision.** Every holder takes a rank from the request id, and holders
further down the order stand down on a claim. The schema drops an id that does
not parse to a rank. (#576)

**Why.** An id that parses to NaN or a negative puts every holder at rank 0,
which is the same stampede, silently.

## 2026-07-13 Plain Merkle trees use 128-ref intermediate chunks

**Context.** Plain uploads built intermediate chunks with a 64-ref fanout.

**Decision.** The plain Merkle layout matches what a stock node builds, 128
refs per intermediate chunk. (#417)

**Why.** Bee could not join trees built with a 64-ref fanout.

## 2026-07-04 Sync is wired app-wide in the root layout

**Context.** Publish and fold were wired only in `/dev`.

**Decision.** The root layout owns the publish hook. (#389)

**Why.** The shipping app never synced, and a partitioned dApp iframe learns
about a revoke no other way.

## 2026-07-03 The state pointer is a reserved-slot SOC

**Context.** The partition's state pointer was an epoch feed entry in a data
slot.

**Decision.** It is a reserved-slot SOC that overstamps the partition's
reserved slot, like the counter chunks.

**Why.** It consumes no data slot, so the snapshot has nothing to compensate
for.

## 2026-06-29 One kind of account, one nested document

**Context.** Accounts had distinct types (passkey, ethereum, agent), with flat
identity, app and stamp stores joined by pointers.

**Decision.** There is one BIP-39 seed account that owns its connected apps and
postage stamps inline. Access methods live in the device-local vault. (#377)

**Why.** The types were only different ways of protecting the seed.

## 2026-06-26 Device discovery is an append-only roster

**Context.** Devices shared one mutable registry document and one snapshot.

**Decision.** An append-only roster handles discovery, and each device
publishes its own state feed, folded on read.

**Why.** On a high-latency or caching gateway, read-merge-overwrite dropped a
peer's just-written entry.

## 2026-06-16 A release sentinel is generation-fenced

**Context.** A stale release could write a sentinel over a successor's claim.

**Decision.** The sentinel carries the generation of the claim it releases.
(#349)

**Why.** A fresh-generation sentinel reads back as a higher generation, which
is a false lost race and a spurious read-only session.

## 2026-06-12 The theme key is `swarm-id-theme`

**Context.** Earlier deployments auto-persisted the OS-resolved theme under
`swarm-ui-theme` on every first visit.

**Decision.** The preference lives under `swarm-id-theme`, and everyone starts
on `auto`.

**Why.** The old key's value cannot be told apart from an explicit user choice.
