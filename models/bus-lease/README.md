# Bus lease model

A TLA+ model of mutual exclusion on one batch partition when devices coordinate
over the account bus and a device without a live connection to the signaling
server is read-only. Background: [#1017](https://github.com/snaha/swarm-id/issues/1017).

**Status.** `Exclusion` and `AckedExclusive` are proved by an inductive
invariant (`IndInv.tla`, 2026-11-25) for two, three and four devices, every
`TStop >= 1` and every `Wait >= TStop`, and with clocks whose rates differ by up
to 4:3 for every `3 * Wait >= 4 * TStop`, in runs in which each device starts at
most three claims (four, for two devices); see "Proof by induction". The TLC
searches under "Running it" still run, as the counterexamples for the broken
variants. `check.sh` runs every check but `Safe3.cfg`, which TLC cannot finish,
and `Safe.cfg`, which the induction covers, and `Pointer.cfg`, which takes
hours (`FULL=1` adds both); CI runs it when anything under `models/` changes.

Two more modules build on `BusLease.tla`, both by TLC search only and at small
sizes (2026-12-10, [#1169](https://github.com/snaha/swarm-id/issues/1169)):
`LanePointer.tla` adds the state pointer on Swarm that the next holder resumes
from, and `BusLeaseLive.tla` a liveness property. See "The state pointer on
Swarm" and "Liveness".

`BusLeasePubSub.tla` is about a design that is not built yet: the room kept by
a Bee pub-sub broker in place of the signaling server
([#1117](https://github.com/snaha/swarm-id/issues/1117)). See "The room on Bee
pub-sub".

`LeaderTabs.tla` is about a design that is not built yet: one tab per browser
claims the lane and assigns the slots of all its tabs
([#1178](https://github.com/snaha/swarm-id/issues/1178)). See "One tab leads".

## The protocol being modelled

- A device may write only while it holds the partition **and** has completed a
  heartbeat round trip with the signaling server within the last `TStop` ticks.
- To claim, a device asks every peer. It may take the partition when each peer
  has either answered "free" for this claim round, or has been absent from the
  server's room, as reported to the claimant, for `Wait` ticks.
- A claimant takes nothing before it has itself been in the room for `Wait`
  ticks (`SessionAge`, since 2026-11-18): it cannot have seen anyone absent
  for longer than that.
- Two devices claiming at once: the lower device id wins, the other stands down.
- A holder that is asked and is idle hands over; a busy one refuses.
- A holder whose heartbeat is overdue answers no claim, and writes again once
  the same connection completes one (since 2026-11-17).
- A write takes time. It starts while its device may write, and is
  acknowledged only if, when it ends, the device still holds and may write,
  in the hold it started in (since 2026-11-25; `commit()` in
  `batch-write-coordinator.ts`). Otherwise it fails.

The signaling server only reports who is connected. It grants nothing and
stores nothing.

## What can go wrong in the model

- A device's socket dies and the server, the device, or both notice late.
- A device's stream from the server stalls and comes back on the same
  connection (`Stall`, since 2026-11-18): it hears of everyone who joined or
  left meanwhile only then, while messages between devices still reach it.
  This is two tabs of one browser, which also talk over `BroadcastChannel`.
  It is the case that needs `ResetOnContact` on every path a lane message
  arrives by.
- Clocks run at different rates, and not at a steady one: each tick of real
  time, a device's clock advances by anything from `RMin` to `RMax` (since
  2026-11-25). `RMin = RMax = 1` is a clock that keeps time.
- Any message between devices is lost, delayed, reordered or delivered twice,
  over the relay or a WebRTC DataChannel, with or without a live server socket.
  A sent message stays deliverable for good and may be delivered at any later
  step or never; "never" is a lost message, so the spec has no step that
  removes a message or sends one again. A refusal is not a message, because no
  rule reads it. With those three as explicit steps the same check took
  77,321,799 states and 19 minutes.

Not modelled in `BusLease.tla`: Swarm (finding and publishing the utilization
state, so what a failed write leaves behind for the next holder), which
`LanePointer.tla` adds.

In the implementation (`lib/src/sync/bus-lease.ts`) a "device" of the model is
one context: a tab or an iframe, for as long as its connection lasts. Tabs of
one browser are separate participants, of which only the leading one claims (see
"One tab leads"), and a context that reconnects is a new one. So several tabs of one device are several devices of the model, and
`Stall` is what tells them apart from devices: messages reach a tab over
`BroadcastChannel` while its view of the room is stale. What tabs of one
browser share beyond that is storage, where the stamper remembers the newest
pointer entry it read or wrote; `LanePointer.tla` has that per device (`known`)
and not shared, which only withholds a hint from the model's devices.

Partitions are independent instances of the protocol: no rule of one lane
reads the state of another, so more lanes add nothing to `Exclusion`. What
several lanes do add is the question of which lane a context asks for and
when it asks a holder to move (`claimAny` in `batch-write-coordinator.ts`).
That is the coordinator's and is not modelled; its tests cover it.

## Running it

Needs Java and `tla2tools.jar` from the
[TLA+ releases](https://github.com/tlaplus/tlaplus/releases).

```bash
cd models/bus-lease
java -cp /path/to/tla2tools.jar tlc2.TLC -config Safe.cfg BusLease.tla
```

Or every check but `Safe3.cfg`, `Safe.cfg` and `Pointer.cfg` at once, each
against the outcome it must have (about 20 minutes; `FULL=1` adds the last
two and the other long searches; Apalache from its
[releases](https://github.com/apalache-mc/apalache/releases)):

```bash
TLA2TOOLS=/path/to/tla2tools.jar APALACHE=/path/to/apalache/bin/apalache-mc ./check.sh
```

| Config               | Change from `Safe.cfg`                           | Result                                                                          |
| -------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------- |
| `Safe.cfg`           | none: `Wait = TStop`, every check on             | `Exclusion` and `AckedExclusive` hold: 10,209,522 states, depth 45 (3½ minutes) |
| `Reachable.cfg`      | checks `NobodyEverHolds` instead                 | fails in 6 steps, as intended (holding happens)                                 |
| `ShortWait.cfg`      | `Wait < TStop`                                   | `Exclusion` violated in 9 steps                                                 |
| `NoRoundMatch.cfg`   | a "free" answer counts for any claim round       | `Exclusion` violated in 15 steps                                                |
| `NoContactReset.cfg` | hearing from a peer does not restart its timer   | `Exclusion` violated in 16 steps                                                |
| `DriftShort.cfg`     | clocks at 3 to 4 per tick, `Wait = TStop = 4`    | `Exclusion` violated in 13 steps                                                |
| `NoAckCheck.cfg`     | a write is acknowledged if it began in this hold | `AckedExclusive` violated in 14 steps                                           |

The failing variants finish within seconds; each removes one rule, to show
that the rule is needed and that the checker can find the fault. A search
covers only its own sizes; the proof below covers the rest.

## Proof by induction

`IndInv.tla` states an invariant `Inv` with three properties, which Apalache
checks (`ApaInd.tla`, `check.sh`):

- `Init` satisfies `Inv`;
- `Inv` implies `Exclusion` and `AckedExclusive` (`Goals`);
- from **any** state satisfying `Inv`, reachable or not, every step of `Next`
  leads to a state satisfying `Inv`.

Together they prove both for every run, however long, in which each device
starts at most `MaxRound` claims, without searching the runs. `TStop` and
`Wait` are symbolic, so one check covers every `TStop >= 1` with
`Wait >= TStop`, and with clocks at 3 to 4 per tick every
`3 * Wait >= 4 * TStop`. That is the margin `LEASE_WAIT_MS / LEASE_STOP_MS =
8000 / 6000` gives the code: one clock may run up to a third faster than
another. Bounded are the devices (two, three and four, with and without drift,
each with all three properties and both non-vacuity checks) and the claim
rounds: `MaxRound` is three, and four for two devices, which shows the result
does not hang on the bound. Only the rounds' equality matters to the protocol,
and the code's nonces are random, so a bound on them is no bound on how long a
run is.

What `Inv` says, in short:

- **The views are honest.** A device with a working socket sees the room
  exactly; a stalled one is wrong only about peers it has been told changed;
  a running absence timer means the peer is out of view.
- **Absence timers are honest (`Backed`).** If `b` has seen `a` absent for `k`
  ticks, then `a` is offline; or it left the room and has had no heartbeat
  for at least as long; or it joined while `b` was stalled, so its session
  is younger than `b`'s own silence. "As long" is across two clocks
  (`NotLonger`): `RMin * k <= RMax * since[a]`.
- **Answers stay true (`Claims`).** If `c` answered "free" to `p`'s current
  round, `c`'s timer for `p` restarted then, so it cannot run to `Wait` while
  `c` can still write; the two did not both answer each other's current
  rounds; and `c` does not hold while `p` can still take the lane on its word.
- **No two potent holders (`PotentExclusion`).** No two devices are holding and
  able to write, now or after a heartbeat on the same session. An overdue
  holder still in the room counts, since it writes again after a heartbeat.
- **An overlapped write is lost (`Writes`).** If another device held while a
  write was in flight, its device is out of the room with its heartbeat
  overdue for as long as it stays in that hold, so the write cannot be
  acknowledged.

The variants that break one rule (`Wait < TStop`, a wait short of the drift
margin, no `MatchRound`, no `ResetOnContact`, no `SessionAge`) each make `Inv`
fail to be inductive; without the check at the end of a write, `Inv` no longer
implies `AckedExclusive`. That shows `Inv` relies on each rule, not that the
protocol needs it: the TLC counterexamples above show that for all but
`SessionAge`, which has none.

`AckedExclusive` is about other devices that hold while a write is in flight.
A write still in flight from a device's earlier hold is not counted as an
overlap, and what a failed write leaves on Swarm is outside the model.

The proof is of the model, not of `lib/src/sync/bus-lease.ts`.

## The state pointer on Swarm

`LanePointer.tla` extends the lease with what the code keeps on Swarm
(`lib/src/sync/lane-state.ts`): the numbered pointer entries a holder
publishes after each upload, and the entry the next holder reads when it takes
the lane. An entry's `covers` stands for its counter: the uploads whose stamps
the counter accounts for. The property is `ResumeCoversAcked`: a device that
may write has a counter that accounts for every acknowledged upload.
`SettledCoversAcked` says the same of what Swarm would serve a reader, and
fails before anybody has resumed from the wrong entry.

Two delays are separate in it. An entry is stamped while its device may write
and reaches Swarm at any later step or never. Once there, it may stay
unreadable for `Lag` ticks. The first delay cannot make a device resume too
low: an upload is acknowledged only if its entry is on Swarm while the device
still holds. The second can, and so can two entries at one number.

| Config                   | What it changes                                            | Result                                                                                                                  |
| ------------------------ | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `Pointer.cfg`            | none: `Lag = Wait - TStop + 1`, every rule on              | both hold: 236,550,940 states (6 h 22 min on 14 threads, 2026-12-12; `FULL=1`)                                          |
| `PointerReachable.cfg`   | checks `NobodyResumesAnothersAck` instead                  | fails in 20 steps, as intended (a lane with an acknowledged upload changes hands)                                       |
| `PointerNoFreeSeq.cfg`   | a "free" answer does not name the sender's newest entry    | `ResumeCoversAcked` violated in 24 steps: a lane handed over, read before `Lag` ends                                    |
| `PointerLongLag.cfg`     | `Lag` one tick longer                                      | `ResumeCoversAcked` violated in 20 steps: a lane taken unanswered by a device that joined late                          |
| `PointerNoRoomKnows.cfg` | `TStop = Wait = 2`, `Lag = 2`, one entry; no `RoomKnows`   | `ResumeCoversAcked` violated in 20 steps: the holder's socket died before its last acknowledgment                       |
| `PointerRoomKnows.cfg`   | the same sizes, `RoomKnows` on                             | both hold: 75,369,892 states (an hour and a half; `FULL=1`)                                                             |
| `PointerSkew.cfg`        | of two entries at one number, either may be served         | `SettledCoversAcked` violated in 25 steps: the old holder's entry lands late                                            |
| `PointerStall.cfg`       | stalled connections (`Stall`), two claim rounds per device | not searched to the end: 8,509,745 random traces of up to 70 steps in three hours (`-simulate -depth 70`), no violation |

At two devices, `TStop = Wait = 1` unless the table says otherwise, one claim
round per device, two entries and clocks that keep time. They are searches of those sizes and no
more. The two long ones ran before a holder that has not read the lane's
state stopped handing over, a rule that only removes steps. What they say
about the code:

- **A lane that is handed over** depends on no delay, because the "free" answer
  names the newest entry its sender knows (`seq` on `lane-free`) and the
  claimant does not resume below it. Without that, one tick of `Lag` is enough
  to fail.
- **A lane taken unanswered** from a holder whose socket died used to need an
  acknowledged entry to be readable within `Wait - TStop`: the holder could
  acknowledge for `TStop` after its last round trip, and nobody told the
  claimant the entry's number. `PointerNoRoomKnows.cfg` is that fault, at
  `TStop = Wait = 2` and `Lag = 2`. With `RoomKnows` an upload is acknowledged
  only after a round trip with the server made once its entry is on Swarm
  (`Fresh`), with nobody in the holder's view of the room who has not heard
  of the entry (`Settle`); and no device resumes below what it heard
  (`lane-seq`, `lane-seq-known` and `BusLane.settle` in the code).
- **The state travels with the number.** Whoever names an entry names the
  state it points at (`referenceHex` on `lane-seq` and `lane-free`), and a
  device named an entry newer than any it knows resumes from that state
  without reading the entry (`Named`). For safety this adds one thing a read
  could not do: resuming from a named entry that Bee no longer serves,
  because a later stamp took its address.
- **A holder that hands over is believed that nothing follows its entry**
  (`sure`, `exact`; `exact` on `lane-free` in the code): the entry is the one
  its counter stands at, no entry of that hold is still on its way, and it
  heard of none newer. The claimant then resumes from it without a read
  (`Skips`), whatever Swarm would serve. An answer from a device that does
  not hold the lane never says so.
- **A device says what it knows** (`Tell`; in the code once on each
  connection), and a holder that hears of an entry above the one its counter
  stands at neither stamps nor acknowledges (`Stale`; in the code it stops
  holding and claims again, #1172). A stale holder that stays holding is the
  model's wider version of that: it can do nothing the code's can.
- **What is left to Swarm** is a device that joins after the acknowledgment
  and finds nobody who knows the entry. The entry has then been on Swarm for
  at least `Wait` when that device reads. `PointerLongLag.cfg` is the run in
  which `Lag` is longer than that. In the code `Wait` is `LEASE_WAIT_MS`,
  eight seconds, and nothing enforces that it is enough. Not checked with
  drifting clocks, where the lease itself has no slack at `8000 / 6000`.
- **An entry that lands late**, from a holder that lost the lane with the
  request on its way, meets the new holder's entry at one address and one
  stamp slot. Bee's reserve keeps the later stamp (`StampOrder`), which is the
  new holder's as long as the two devices' wall clocks do not disagree by more
  than the time between the stamps. `PointerSkew.cfg` is the run in which they
  do.

One part is proved by induction (`ApaPointer.tla`, Apalache): every entry a
device names, hears of or resumes from is on Swarm, and so is the entry of
every acknowledged upload (`PInv`). It holds in the initial state and is kept
by every step from any state that satisfies it, for two devices, any `TStop`,
`Wait` and `Lag`, any setting of the rule switches and no assumption about
the lease's own state; the states it starts from hold up to two entries in
flight, two on Swarm and two distinct pointers. That is the bookkeeping the
reference relies on: a state a device is told to read was published.
`ResumeCoversAcked` is not proved this way. It depends on how long an entry
has been on Swarm against the lease's timers, and an invariant that says so
is not written.

One case of it is (`ApaHandover.tla`): the handover that reads nothing. For
two devices, the entry a claimant resumes from without a read accounts for
every acknowledged upload (`SkipCovers`), for any `TStop`, any long enough
`Wait`, clocks that drift by up to 4:3, stalled connections, any `Lag` and
any number of claim rounds up to three. The invariant (`HInv`) says that
while a claimant can still take the lane on an answer that named the newest
entry, and has not read the lane's state, nothing is acknowledged that the
entry lacks: the device that answered cannot write (the lease's `Claims`),
and the claimant does not before it reads. It builds on the lease's `Inv`
and on `PInv`, and has the same bound on the states it starts from. Two
limits:

- Every step keeps it from a state in which `ResumeCoversAcked` holds, and a
  resume that skips the read keeps `ResumeCoversAcked`. So such a resume is
  never the first step to break it; that no other step is, is TLC's search
  above and no proof.
- With three devices `HInv` is not inductive: a third device may take the
  lane and have an upload acknowledged while the claimant still waits. The
  claimant has then heard of that entry (`RoomKnows`) and reads, which
  nothing here proves or searches.

It needed one rule the model lacked: a holder that has not yet read the
lane's state does not hand over (`Book`; in the code `isBusy` while
`resuming`). Without it a holder that took the lane unanswered could call an
entry from an earlier hold the newest, which takes three devices to go
wrong and so no search here had met.

Not modelled: a holder that publishes again while an entry of its own hold is
still on its way (one device, one clock: the later stamp wins), reads that
fail or time out (a device that cannot read does not write), the search
for the newest entry (`state-pointer-search.ts`), and what the reference is
for: a read here may serve an entry as soon as it is on Swarm, so resuming
from a named entry that no read serves yet is no new behaviour, and nothing
here says that a handover does not wait for Swarm.

## Liveness

`BusLease.tla` has safety properties only: a run in which nothing ever happens
satisfies them. `BusLeaseLive.tla` adds fairness (time passes, heartbeats
complete on a working socket, a dead socket is noticed, a sent message is
delivered, a claimant that may take the lane again and again does) and checks
`LaneTaken`: either the claims stop for good, or somebody holds the lane again
and again. It does not assume that a socket stays up, that a holder hands over,
or that anybody starts a claim.

| Config         | What it changes                                              | Result                                            |
| -------------- | ------------------------------------------------------------ | ------------------------------------------------- |
| `Live.cfg`     | none                                                         | `LaneTaken` holds: 126,770 states (half a minute) |
| `LiveWeak.cfg` | a claimant takes the lane only if allowed to without a break | `LaneTaken` violated: a lasso of 9 states         |

Both at two devices, `TStop = Wait = 1` and one claim round per device.
`LiveWeak.cfg` is the reason `BusLane` looks at every confirmation of its
connection: between two confirmations there is a moment at which it may not
take the lane, so a claimant that looked only at such moments would wait for
good.

A claimant that gives up and a holder that keeps its lane both satisfy
`LaneTaken`, so it says nothing about who gets the lane or how soon. Whether
a context that gave a lane back (its state could not be read) writes on its
next attempt is the coordinator's, and a test of
`batch-write-coordinator.test.ts` covers it.

## The room on Bee pub-sub

`BusLeasePubSub.tla` is about a design that is not built yet: the room is kept
by a Bee pub-sub broker in place of the signaling server
([#1117](https://github.com/snaha/swarm-id/issues/1117)). The lease protocol is
the same; what differs is where the room comes from:

- `room` is the roster the broker holds, `Join` a device writing itself onto
  it, and `view` the roster as last delivered to a device.
- `Heartbeat` is a device hearing one of its own messages come back from the
  broker. A device that is off the roster hears none.
- The broker removes nobody by itself. A device is removed by another one
  writing the roster without it (`Evict`), whether or not its connection works,
  and the broker then closes its streams.

`Evict` is `LinkDown` followed by `ServerNotices` in one step, so it adds no
reachable state: `Exclusion` and `AckedExclusive` carry over, with their proof,
and whoever removes a device need not be right about it. `PubSub.cfg` runs the
search with it all the same.

What is new is liveness. No server notices a device that stopped, and
`BusLeaseLive.tla` has no such device: every one of its devices goes on
answering. So this module adds one (`Stop`: a closed or frozen tab, which takes
no step of its own from then on) and asks, in place of a server that notices,
only that a claimant removes a peer that has not answered its claim.

| Config                  | What it changes         | Result                                                                          |
| ----------------------- | ----------------------- | ------------------------------------------------------------------------------- |
| `PubSub.cfg`            | `Safe.cfg` with `Evict` | `Exclusion` and `AckedExclusive` hold: 40,838,088 states, depth 43 (28 minutes) |
| `PubSubLive.cfg`        | `Live.cfg` with `Stop`  | `LaneTakenPS` holds: 507,080 states (under two minutes)                         |
| `PubSubLiveNoEvict.cfg` | nobody removes anybody  | `LaneTakenPS` violated: a claimant waits for a stopped device                   |

`LaneTakenPS` is `LaneTaken` among the devices that still run. One assumption
is added for it: what a stopped device sent before it was removed is not heard
after. `BusLease.tla` delivers a message any number of times, and one old claim
delivered for ever would restart the wait for its sender for ever; a broker
delivers nothing of a removed device.

Not modelled: the broker itself (that it orders the roster and the messages the
same for everyone, and that two writers of one roster index cannot both win,
are taken from its code and a test against a local one), and a broker that
restarts, which is every device's `LinkDown` and `ServerNotices` at once.

## One tab leads

In what `LeaderTabs.tla` models (#1178), one tab per browser and batch leads. It
alone claims a lane, assigns slots and publishes the counter.
The other tabs ask it for slots, then stamp and upload themselves.

The model takes the lease itself from `BusLease.tla`: a tab that has been out of
contact for `Wait` is ignored, and cannot write again on that connection. What
it adds is the browser's lock, claims for several lanes at once, and slots that
one tab grants and another uses.

Its rules, each with the switch that turns it off:

- **The lock only picks who claims.** Any tab may take it from another at any
  moment, and the tab that lost it learns so later or never. The goals hold
  whatever the timing, so when to steal the lock is a question of waiting, not
  of safety.
- **One browser, one lane (`OwnRule`).** A claim from the same browser, for any
  lane of the batch, is treated as a claim for the lane the tab holds or wants.
- **One win (`OneWin`).** Taking a lane drops the claims for the others in the
  same step.
- **A lane is let go only when its grants are over (`WaitForGrants`).** Every
  slot granted on it has been used, given up or is past its time.
- **A grant's time runs from the question (`AgeFromAsk`).** A tab counts it from
  when it asked, not from when the answer arrived. The grant lasts as long as
  the leader may itself still write.
- **Acknowledged by the hold that granted (`SameHold`).** The leader publishes
  its counter and acknowledges an upload only in the hold its slot came from.

Three goals are checked: two tabs never write on one lane (`Exclusion`), the
tabs of one browser never write on two lanes (`OneLanePerBrowser`), and no
stamp lands on the slot of an acknowledged upload (`AckedIntact`).

The first two count a tab as writing only while it holds, and a tab that does
not hold stamps on a slot it was granted. `GrantedUnderItsHold` says that
directly: while a slot may still be stamped on, nobody has its lane but the hold
that granted it. It is checked with the goals in the configurations that pass
and have slots (`TabsTwoLanes.cfg` has none), and is violated without
`WaitForGrants` and without `AgeFromAsk`.

| Config                    | What it changes                                         | Result                                                     |
| ------------------------- | ------------------------------------------------------- | ---------------------------------------------------------- |
| `Tabs.cfg`                | none: two tabs, one lane, two claims each, two slots    | all hold: 151,384 states (23 seconds)                      |
| `TabsThree.cfg`           | two tabs and a second browser, one claim each, one slot | all hold: 176,540 states (29 seconds)                      |
| `TabsTwoDevices.cfg`      | two browsers, two lanes, one claim each, one slot       | all hold: 2,435,473 states (3 minutes)                     |
| `TabsTwoLanes.cfg`        | two tabs, two lanes, two claims each, no uploads        | all hold: 32,923,712 states (14 minutes; `FULL=1`)         |
| `TabsReachable.cfg`       | checks `NoSecondHold` instead                           | fails, as intended (a lane changes leader after an upload) |
| `TabsNoOwnRule.cfg`       | no `OwnRule`                                            | `OneLanePerBrowser` violated, trace of 12 states           |
| `TabsTwoWins.cfg`         | no `OneWin`                                             | `OneLanePerBrowser` violated, trace of 5 states            |
| `TabsNoWaitForGrants.cfg` | no `WaitForGrants`                                      | `AckedIntact` violated, trace of 14 states                 |
| `TabsAgeFromReceipt.cfg`  | no `AgeFromAsk`                                         | `AckedIntact` violated, trace of 18 states                 |
| `TabsAnyHold.cfg`         | no `SameHold`                                           | `AckedIntact` violated, trace of 13 states                 |

All at `TStop = Wait = 1` and clocks that keep time, on 2026-12-17
(`TabsTwoLanes.cfg` on 2026-12-16). They are
searches of those sizes and no more; the proof below covers longer runs.

A tab that is frozen, suspended, closed or crashed needs no step of its own:
every step is optional, so a run in which a tab does nothing while time passes
is one of those searched.

Not modelled: clocks at different rates, how an entry is published and found
(`LanePointer.tla`; here a counter is on Swarm at once), and whether an upload
ends.

**Smaller searches (`Lean`).** The configs with one lane leave out what cannot
change a verdict; the comment at `Lean` in the spec gives the argument for each
cut. Without it `Tabs.cfg` visited 111,789,988 states in 85 minutes with the
same verdict, and `TabsThree.cfg` did not finish. The variants that drop a rule
fail with it as they do without. The argument is by hand, not checked by a tool.
A cut that is wrong can hide a violation, so a new one needs the same care as a
new rule.

### A new leader takes over the uploads of the one before it

With `Continue`, an upload does not have to fail when its leader goes. Each tab
with an upload tells the new leader which slots it used, and the new leader
starts above them. Nothing is stored in the browser. An upload that does not
report before the new leader grants its first slot fails.

The new leader may do so only if nobody else has held the lane in between. It
knows that because taking a lane needs an answer from everyone in the room, and
it was there throughout:

- **It heard the old leader say that it holds the lane**, in answer to a
  question of its own, on the connection it still has (`SameLink`) and not
  while others may not yet know that it is in the room (`Settled`).
- **No claim it ever answered "free" for the lane can still be open
  (`OpenAnswers`)**, also one answered before the old leader had the lane: the
  claimant may use that answer once the old leader is gone.
- **An answer is forgotten only when it cannot have been used (`Untaken`).** The
  claimant says when its claim is over. If that claim never took the lane, the
  answer no longer matters. If it did, or if the claimant has been gone for
  `Wait`, it stops mattering when the tab next hears its own leader say that it
  holds the lane.
- **It has not held the lane since (`ForgetOld`).** Taking a lane replaces the
  hold it remembers.
- **It starts above every reported slot (`Reports`).**

`TabsTakeover.tla` starts where a tab has stamped on its leader's slot, with and
without a claim of another device open, and with and without that tab's
connection just dropped. Two tabs of one browser and a second browser, one lane,
two slots, one claim each unless noted. Longer runs, and runs from the initial
state, are covered by the proof below.

| Config                          | What it changes                    | Result                                                    |
| ------------------------------- | ---------------------------------- | --------------------------------------------------------- |
| `TabsTakeover.cfg`              | none                               | all hold: 6,947,174 states (9 minutes; `FULL=1`)          |
| `TabsTakeoverReachable.cfg`     | checks `NoUploadCarriedOn` instead | fails, as intended (an upload goes on under a new leader) |
| `TabsTakeoverNoOpenAnswers.cfg` | no `OpenAnswers`                   | `AckedIntact` violated, trace of 11 states                |
| `TabsTakeoverNoSameLink.cfg`    | no `SameLink`                      | `AckedIntact` violated, trace of 12 states                |
| `TabsTakeoverNoSettled.cfg`     | no `Settled`                       | `AckedIntact` violated, trace of 13 states                |
| `TabsTakeoverNoUntaken.cfg`     | no `Untaken`, two claims each      | `AckedIntact` violated, trace of 12 states                |
| `TabsTakeoverNoForgetOld.cfg`   | no `ForgetOld`, two claims each    | `AckedIntact` violated, trace of 11 states                |
| `TabsTakeoverNoReport.cfg`      | no `Reports`                       | `AckedIntact` violated, trace of 8 states                 |

**Proved by induction (`ApaTabs.tla`, Apalache).** The invariant `Inv` holds at
the start, implies the three goals, and is kept by every step from any state that
satisfies it. So the goals hold in every run, however long. It covers takeovers
and all the rules of this section, with two lanes, every `TStop >= 1` with
`Wait >= TStop`, and every way to spread the tabs over two browsers. It does not
use `Lean`. The bounds:

| Tabs | Claims each | Slots per lane | Result                        |
| ---- | ----------- | -------------- | ----------------------------- |
| 2    | 2           | 2              | proved (2 minutes)            |
| 3    | 2           | 2              | proved (6 minutes)            |
| 3    | 3           | 3              | proved (8 minutes; `FULL=1`)  |
| 4    | 2           | 2              | proved (16 minutes; `FULL=1`) |

What `Inv` says about a takeover: while a tab may still continue the hold it
knows of, nobody else has held the lane since, nobody can take it without asking
this tab, and no stamp of that hold has been overwritten or acknowledged. Without
any one of the rules in either list (`AgeFromAsk` was not tried), or with `Wait < TStop`, `Inv` is not inductive.

In the model the tabs that report do so in the step that takes the lane, and the
answer to the question comes at once. The code must ignore an answer to any but
its last question. The instant answer hides a second duty: the tab may forget
only the claims it knew to be over when it asked (`HoldQuestion.over`). A claim
it hears is over while the answer is on its way may have taken the lane after
the leader answered, acknowledged an upload and let go; forgetting it, the tab
would continue a hold that is no longer the last.

## Three devices

`ShortWait3.cfg` (`Wait < TStop`, one claim round per device) is violated in
10 steps, within seconds (2026-11-23). The safe configuration (`Safe3.cfg`) is
much larger. With one claim round per device, TLC ran for 2 hours
on 10 cores (2026-11-13) and stopped at its time limit: 464 million distinct
states to depth 21, no violation, 162 million states still queued. So three
devices is a bounded check by TLC: every sequence of up to about 20 steps is
safe. The proof by induction above covers every sequence. The run wrote 56 GB
of state files; point `-metadir` at a disk with room.

## Names in the spec and what they stand for

| Spec                 | In the system                                                 |
| -------------------- | ------------------------------------------------------------- |
| `room`, `view`       | the signaling server's room and its `peer-joined`/`peer-left` |
| `link`, `online`     | whether a WebSocket works, and whether the device thinks so   |
| `Heartbeat`, `since` | a round trip with the server, and the time since the last one |
| `claim` / `free`     | `lane-claim`, `lane-free` on the bus                          |
| `round`              | a per-claim nonce                                             |
| `TStop`              | how long a holder may write without hearing from the server   |
| `Wait`               | how long a claimant waits after `peer-left`                   |
| `RMin`, `RMax`       | how far a device's clock may run slow or fast                 |
| `writing`, `MayAck`  | an upload in flight, and `commit()` acknowledging it          |
| `flight`, `swarm`    | pointer entries on their way to Swarm, and there              |
| `Resume`, `known`    | `LaneState.resume()`, and the entry it will not go below      |
| `said`, `floor`      | `seq` on `lane-free`, and `BusLane.floorSeq`                  |
| `lock`, `lead`       | the `swarm-write-<batchId>` Web Lock, and who thinks it leads |
| `Grant`, `out`       | slots a leader assigns to a tab, and until when they count    |
| `Lag`                | how long an entry on Swarm can stay unreadable                |
