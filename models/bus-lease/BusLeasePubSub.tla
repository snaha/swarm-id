--------------------------- MODULE BusLeasePubSub ---------------------------
(***************************************************************************)
(* The lease of BusLease with a room kept by a Bee pub-sub broker in place *)
(* of the signaling server. Issue #1117.                                   *)
(*                                                                         *)
(* How the broker maps onto BusLease                                       *)
(*   - `room` is the roster the broker holds. `Join` is a device writing   *)
(*     itself onto it, and `view` the roster as last delivered to a device.*)
(*   - `Heartbeat` is a device hearing one of its own messages come back   *)
(*     from the broker. A device that is off the roster hears none.        *)
(*   - The broker removes nobody by itself. A device is removed by another *)
(*     one writing the roster without it (`Evict`), whether or not its     *)
(*     connection works: the broker then closes its streams, which is      *)
(*     `LinkDown` and `ServerNotices` in one step.                         *)
(*                                                                         *)
(* So `Evict` adds no reachable state, and `Exclusion` and                 *)
(* `AckedExclusive` carry over with their proof. What is new is liveness:  *)
(* nobody notices a device that stopped unless a device does. BusLeaseLive *)
(* has no such device, every one of its devices goes on answering, so this *)
(* module adds one (`Stop`: a closed or frozen tab). `FairPS` asks only    *)
(* that a claimant removes a peer that has not answered it; `LaneTakenPS`  *)
(* holds under it, and fails when nobody removes anybody (`FairNoEvict`).  *)
(***************************************************************************)
EXTENDS BusLeaseLive

VARIABLE
  \* @type: Set(Int);
  stopped  \* devices that do nothing any more, and do not know it

varsPS == <<vars, stopped>>

(* Some device writes the roster without `d`. Any time, for any reason:
   safety does not depend on the remover being right about `d`. *)
Evict(d) ==
  /\ d \in room
  /\ link' = [link EXCEPT ![d] = "down"]
  /\ room' = room \ {d}
  /\ view' = [e \in Devices |->
                IF e # d /\ link[e] = "up" THEN view[e] \ {d} ELSE view[e]]
  /\ changed' = [e \in Devices |->
                   IF e # d /\ link[e] = "down" /\ online[e]
                   THEN changed[e] \cup {d} ELSE changed[e]]
  /\ UNCHANGED <<mode, online, since, absent, round, acks, msgs, writing, age, stopped>>
  /\ Overlaps

(* A claimant on the roster removes a peer that has not answered its claim. *)
EvictBy(c, d) ==
  /\ c # d
  /\ c \notin stopped
  /\ mode[c] = "claiming"
  /\ link[c] = "up"
  /\ c \in room
  /\ d \notin acks[c]
  /\ Evict(d)

(* A tab is closed or frozen. Nothing tells anybody. *)
Stop(d) ==
  /\ d \notin stopped
  /\ stopped' = stopped \cup {d}
  /\ UNCHANGED vars

InitPS == Init /\ stopped = {}

(* A device that stopped takes no step of its own: it does not connect,
   claim, take, give up, write or answer. *)
StoppedStay ==
  /\ \A d \in stopped :
       /\ mode'[d] = mode[d] /\ online'[d] = online[d] /\ round'[d] = round[d]
       /\ acks'[d] = acks[d] /\ writing'[d] = writing[d]
       /\ link'[d] = "up" => link[d] = "up"
  /\ \A m \in msgs' \ msgs : m.from \notin stopped
  \* What it sent before it was removed is not heard after: the broker
  \* delivers nothing of a removed device, and it sends nothing new. BusLease
  \* delivers a message any number of times, which would let one old claim
  \* restart the wait for its sender for ever.
  /\ \A p \in Devices, c \in stopped \ room :
       (online'[p] = online[p] /\ link'[p] = link[p]) => absent'[p][c] >= absent[p][c]

NextPS ==
  \/ Next /\ StoppedStay /\ UNCHANGED stopped
  \/ \E d \in Devices : Evict(d) \/ Stop(d)

SpecPS == InitPS /\ [][NextPS]_varsPS

(* A step of a device that still runs. *)
Running(d, A) == d \notin stopped /\ A /\ UNCHANGED stopped

(* `Fair` without a server that notices a dead socket, and with nothing
   asked of a device that stopped. *)
FairNoEvict ==
  /\ WF_varsPS(Timed /\ UNCHANGED stopped)
  /\ \A d \in Devices :
       /\ WF_varsPS(Running(d, Plain(Heartbeat(d))))
       /\ WF_varsPS(Running(d, Plain(DeviceNotices(d))))
       /\ SF_varsPS(Running(d, Plain(Acquire(d))))
  /\ \A m \in Message :
       /\ WF_varsPS(Running(m.to, Plain(HandleClaim(m))))
       /\ WF_varsPS(Running(m.to, Plain(HandleFree(m))))

FairPS == FairNoEvict /\ \A c, d \in Devices : WF_varsPS(EvictBy(c, d))

LiveSpecPS == SpecPS /\ FairPS

NoEvictSpecPS == SpecPS /\ FairNoEvict

(* `LaneTaken` among the devices that still run. *)
LaneTakenPS ==
  \/ <>[](\A d \in Devices \ stopped : mode[d] # "claiming")
  \/ []<>(\E d \in Devices \ stopped : mode[d] = "holding")

=============================================================================
