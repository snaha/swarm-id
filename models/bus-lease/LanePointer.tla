---------------------------- MODULE LanePointer ----------------------------
(***************************************************************************)
(* The lane's state pointer on Swarm, on top of the lease of BusLease: the *)
(* numbered entries a holder publishes after each upload, and the entry    *)
(* the next holder resumes from (lane-state.ts, partition-state.ts).       *)
(* Issue #1169.                                                            *)
(*                                                                         *)
(* What is modelled                                                        *)
(*   - An entry is stamped while its device may write, reaches Swarm at    *)
(*     any later step or never (`Land`), and may stay unreadable for `Lag` *)
(*     ticks after that.                                                   *)
(*   - An upload is acknowledged only if its entry is on Swarm when the    *)
(*     write ends, and BusLease's `MayAck` holds.                          *)
(*   - A device that takes the lane reads the newest entry it can see      *)
(*     (`Resume`) before it writes, and not one below what it read or      *)
(*     wrote before (`known`).                                             *)
(*   - A "free" answer names the newest entry its sender knows (`FreeSeq`) *)
(*     and the claimant does not resume below it.                          *)
(*   - Whoever names an entry names the state it points at with it, not    *)
(*     only its number. A device told of an entry newer than any it has    *)
(*     read or written takes its state from there without reading the      *)
(*     entry, and reads only for entries after it (`Named`, `Resume`).     *)
(*   - A holder tells the room of each entry it has on Swarm (`Hear`). Its  *)
(*     upload is acknowledged only once a round trip with the server, made *)
(*     after the entry got there (`Fresh`), shows nobody in its view of    *)
(*     the room who has not heard of the entry (`Settle`), and a device    *)
(*     does not resume below what it heard (`RoomKnows`). A device keeps   *)
(*     what it heard for as long as it lives, across connections.          *)
(*   - A holder that hands over says so when the entry it names is the     *)
(*     newest there is: the one its counter stands at, with no entry of    *)
(*     this hold still on its way (`sure`). The claimant then resumes from *)
(*     it without reading Swarm at all (`Skips`; `exact` on `lane-free`).  *)
(*     A holder that has not read the lane's state yet does not hand over. *)
(*   - A device tells the room the newest entry it knows (`Tell`), which   *)
(*     the code does once on each connection. A holder that hears of an    *)
(*     entry above the one its counter stands at neither stamps nor        *)
(*     acknowledges (`Stale`): in the code it stops holding (#1172).       *)
(*   - Two entries with one number are one address and one stamp slot.     *)
(*     Bee keeps the later stamp (`StampOrder`), which is the later entry  *)
(*     only if the wall clocks of the two devices agree; without it,       *)
(*     either may be served.                                               *)
(*                                                                         *)
(* What is not modelled                                                    *)
(*   - A holder that publishes again while an entry of its own hold is     *)
(*     still on its way: both carry one device's stamps, and the later     *)
(*     one wins on Bee.                                                    *)
(*   - Reads that fail or time out: a device that cannot read does not     *)
(*     write, which is `Resume` not happening.                             *)
(*   - The search for the newest entry (state-pointer-search.ts): a read   *)
(*     here sees every entry old enough.                                   *)
(*                                                                         *)
(* An entry's `covers` stands for its counter: the uploads whose stamps    *)
(* the counter accounts for. Resuming from a counter that lacks an         *)
(* acknowledged upload stamps over that upload's slots.                    *)
(***************************************************************************)
EXTENDS BusLease

CONSTANTS
  \* @type: Int;
  MaxSeq,      \* highest entry number (bounds the model)
  \* @type: Int;
  MaxEntries,  \* entries stamped in a run (bounds the model)
  \* @type: Int;
  Lag,         \* ticks an entry on Swarm may stay unreadable
  \* @type: Bool;
  FreeSeq,     \* TRUE: a claimant does not resume below what "free" named
  \* @type: Bool;
  RoomKnows,   \* TRUE: no acknowledgment before the room has heard the entry
  \* @type: Bool;
  StampOrder   \* TRUE: of two entries at one number, the later stamp wins

ASSUME /\ MaxSeq \in Nat
       /\ MaxEntries \in Nat
       /\ Lag \in Nat
       /\ FreeSeq \in BOOLEAN
       /\ RoomKnows \in BOOLEAN
       /\ StampOrder \in BOOLEAN
       /\ MatchRound

VARIABLES
  \* @type: Set({seq: Int, t: Int, d: Int, r: Int, covers: Set(Int)});
  flight,  \* entries stamped and not yet on Swarm
  \* @type: Set({seq: Int, t: Int, d: Int, covers: Set(Int), age: Int});
  swarm,   \* entries on Swarm, each with the ticks since it got there
  \* @type: Int;
  stamps,  \* entries stamped so far; an entry's `t` is its place in that order
  \* @type: Int -> Bool;
  bound,   \* per device: it has read the lane's state in this hold
  \* @type: Int -> {seq: Int, covers: Set(Int)};
  ctr,     \* per device: the entry its counter stands at, [seq, covers]
  \* @type: Int -> Int;
  known,   \* per device: the newest entry it has read or written
  \* @type: Int -> Int;
  ptr,     \* per device: the entry its write in flight waits for, or 0
  \* @type: Int -> Bool;
  landed,  \* per device: that entry is on Swarm
  \* @type: <<Int, Int, Int>> -> {seq: Int, covers: Set(Int)};
  said,    \* per <<from, to, round>>: the entry a "free" answer named
  \* @type: Int -> {seq: Int, covers: Set(Int)};
  floor,   \* per device: the highest entry named for its current claim
  \* @type: Int -> {seq: Int, covers: Set(Int)};
  heard,   \* per device: the highest entry it heard a holder announce
           \* (those three as [seq, covers]: the number and the state)
  \* @type: <<Int, Int, Int>> -> Bool;
  sure,    \* per <<from, to, round>>: that answer named the newest there is
  \* @type: Int -> Bool;
  exact,   \* per device: the entry named for its claim is the newest there is
  \* @type: Int -> Bool;
  fresh,   \* per device: a round trip with the server since its entry landed
  \* @type: Int -> Bool;
  settled, \* per device: the room knew its entry when it last looked
  \* @type: Set(Int);
  acked    \* acknowledged uploads, by the `t` of their entries

pvars == <<flight, swarm, stamps, bound, ctr, known, ptr, landed, said, floor,
           heard, sure, exact, fresh, settled, acked>>

Keys == Devices \X Devices \X (0..MaxRound)

(* No entry, and the newer of two by number. Of two with one number the
   first is kept (`newest` in bus-lease.ts). *)
\* @type: {seq: Int, covers: Set(Int)};
None == [seq |-> 0, covers |-> {}]
\* @type: ({seq: Int, covers: Set(Int)}, {seq: Int, covers: Set(Int)}) => {seq: Int, covers: Set(Int)};
Newer(a, b) == IF b.seq > a.seq THEN b ELSE a

PInit ==
  /\ flight = {}
  /\ swarm = {}
  /\ stamps = 0
  /\ bound = [d \in Devices |-> FALSE]
  /\ ctr = [d \in Devices |-> [seq |-> 0, covers |-> {}]]
  /\ known = [d \in Devices |-> 0]
  /\ ptr = [d \in Devices |-> 0]
  /\ landed = [d \in Devices |-> FALSE]
  /\ said = [k \in Keys |-> None]
  /\ floor = [d \in Devices |-> None]
  /\ heard = [d \in Devices |-> None]
  /\ sure = [k \in Keys |-> FALSE]
  /\ exact = [d \in Devices |-> FALSE]
  /\ fresh = [d \in Devices |-> FALSE]
  /\ settled = [d \in Devices |-> FALSE]
  /\ acked = {}

-----------------------------------------------------------------------------
(* The lease's own steps, and what they mean for the pointer *)

Ended(d) == writing[d] # 0 /\ writing'[d] = 0

(* Handed over to a claimant, as opposed to stood down or disconnected. A
   handover that sends nothing new from a device with no answers of its own
   is the same step as a stand-down, and is left alone. *)
HandedOver(d) ==
  /\ mode[d] = "holding" /\ mode'[d] = "idle"
  /\ online'[d]
  /\ msgs' # msgs \/ acks'[d] # {}

Book ==
  \* A hold that ends takes the binding with it.
  /\ bound' = [d \in Devices |-> bound[d] /\ mode'[d] = "holding"]
  /\ \A d \in Devices :
       \* A write starts on a lane whose state was read...
       /\ (writing[d] = 0 /\ writing'[d] # 0) => bound[d]
       \* ...and a holder with a write in flight does not hand over, nor
       \* one that is still reading the lane's state.
       /\ HandedOver(d) => writing[d] = 0 /\ bound[d]
  \* A "free" answer names the newest entry its sender knows: the one its
  \* counter stands at, which is the newest it read or wrote, or one it heard.
  /\ said' = [k \in Keys |->
       IF [type |-> "free", from |-> k[1], to |-> k[2], r |-> k[3]]
            \in msgs' \ msgs
       THEN Newer(ctr[k[1]], IF RoomKnows THEN heard[k[1]] ELSE None)
       ELSE said[k]]
  /\ floor' = [d \in Devices |->
       IF round'[d] # round[d] THEN None
       ELSE LET new == {said[<<p, d, round[d]>>] : p \in acks'[d] \ acks[d]}
            IN IF new = {} THEN floor[d]
               ELSE Newer(floor[d],
                          CHOOSE x \in new : \A y \in new : y.seq <= x.seq)]
  \* Only the holder that hands over knows that nothing follows its entry.
  /\ sure' = [k \in Keys |->
       IF [type |-> "free", from |-> k[1], to |-> k[2], r |-> k[3]]
            \in msgs' \ msgs
       THEN /\ HandedOver(k[1])
            /\ ctr[k[1]].seq > 0
            /\ RoomKnows => ctr[k[1]].seq >= heard[k[1]].seq
            /\ \A f \in flight : ~(f.d = k[1] /\ f.r = round[k[1]])
       ELSE sure[k]]
  /\ exact' = [d \in Devices |->
       IF round'[d] # round[d] THEN FALSE
       ELSE LET new == acks'[d] \ acks[d]
            IN IF new = {} THEN exact[d]
               ELSE LET p == CHOOSE x \in new : \A y \in new :
                               said[<<y, d, round[d]>>].seq
                                 <= said[<<x, d, round[d]>>].seq
                        \* @type: <<Int, Int, Int>>;
                        k == <<p, d, round[d]>>
                    IN IF said[k].seq > floor[d].seq THEN sure[k]
                       ELSE IF said[k].seq = floor[d].seq
                            THEN exact[d] \/ sure[k]
                            ELSE exact[d]]
  /\ acked' = acked \cup
       {ptr[d] : d \in {e \in Devices :
          /\ Ended(e) /\ MayAck(e) /\ landed[e]
          /\ RoomKnows => settled[e] /\ heard[e].seq <= ctr[e].seq}}
  /\ ptr' = [d \in Devices |-> IF Ended(d) THEN 0 ELSE ptr[d]]
  /\ landed' = [d \in Devices |-> landed[d] /\ ~Ended(d)]
  /\ fresh' = [d \in Devices |-> fresh[d] /\ ~Ended(d)]
  /\ settled' = [d \in Devices |-> settled[d] /\ ~Ended(d)]
  /\ UNCHANGED <<flight, stamps, ctr, known, heard>>

(* Time passes for the entries on Swarm too, no faster than the slowest
   clock. *)
LeaseTick ==
  /\ Tick
  /\ UNCHANGED <<changed, writing>>
  /\ overlap' = [d \in Devices |->
       /\ writing'[d] # 0
       /\ \/ writing[d] # 0 /\ overlap[d]
          \/ \E e \in Others(d) : HoldsAfter(e)]
  /\ swarm' = {[e EXCEPT !.age = Min(e.age + RMin, Lag)] : e \in swarm}
  /\ Book

NoTimerUp ==
  \A d \in Devices :
    /\ since'[d] <= since[d]
    /\ age'[d] <= age[d]
    /\ \A p \in Devices : absent'[d][p] <= absent[d][p]

(* Every step of the lease but the passing of time. *)
LeaseOther ==
  /\ Next
  /\ NoTimerUp
  /\ UNCHANGED swarm
  /\ Book

-----------------------------------------------------------------------------
(* The pointer's own steps *)

\* @type: ({seq: Int, t: Int, d: Int, covers: Set(Int), age: Int}) => Bool;
Mature(e) == e.age >= Lag

(* An entry Bee no longer serves: a later stamp at its address has spread.
   One device's own entries are stamped by one clock. *)
\* @type: ({seq: Int, t: Int, d: Int, covers: Set(Int), age: Int}) => Bool;
Shadowed(e) ==
  \E g \in swarm :
    /\ g.seq = e.seq /\ g.t > e.t /\ Mature(g)
    /\ StampOrder \/ g.d = e.d

Served == {e \in swarm : ~Shadowed(e)}

(* What a read may find: an entry no older entry-number than any it must
   see, or nothing when there is none it must see. *)
Reads ==
  {[seq |-> e.seq, covers |-> e.covers] :
     e \in {c \in Served : \A g \in Served : Mature(g) => g.seq <= c.seq}}
  \cup (IF \A g \in Served : ~Mature(g)
        THEN {[seq |-> 0, covers |-> {}]} ELSE {})

(* The newest entry the room named for a device: in a "free" answer to its
   claim, or by a holder's announcement (`BusLane.floor`). *)
Named(d) ==
  Newer(IF FreeSeq THEN floor[d] ELSE None,
        IF RoomKnows THEN heard[d] ELSE None)

(* The device resumes from the entry it was named: one newer than any it has
   read or written, which no read serves it that or a later number above. *)
FromNamed(d) ==
  /\ Named(d).seq > known[d]
  /\ \A g \in Served : Mature(g) => g.seq <= Named(d).seq

(* The device read the lane's state before it heard of a newer entry. *)
Stale(d) == RoomKnows /\ heard[d].seq > ctr[d].seq

(* A device resumes without reading Swarm from the entry named for its
   claim by the holder that handed over, when that is no older than any it
   knows or heard of. *)
Skips(d) ==
  /\ FreeSeq /\ exact[d]
  /\ floor[d].seq > 0
  /\ floor[d].seq >= known[d]
  /\ RoomKnows => floor[d].seq >= heard[d].seq

(* A device that has taken the lane reads its state (`resume()`): from the
   entry it need not look beyond, or from an entry a read serves, not below
   any it knows of, or from the one it was named. *)
Resume(d) ==
  /\ Holds(d)
  /\ ~bound[d]
  /\ \E e \in Reads \cup {Named(d), floor[d]} :
       /\ IF Skips(d) THEN e = floor[d]
          ELSE /\ e \in Reads \cup (IF FromNamed(d) THEN {Named(d)} ELSE {})
               /\ e.seq >= known[d]
               /\ \/ e.seq > Named(d).seq
                  \/ Named(d).seq <= known[d]
                  \/ e = Named(d) /\ FromNamed(d)
       /\ bound' = [bound EXCEPT ![d] = TRUE]
       /\ ctr' = [ctr EXCEPT ![d] = e]
       /\ known' = [known EXCEPT ![d] = e.seq]
  /\ UNCHANGED <<vars, flight, swarm, stamps, ptr, landed, said, floor, heard, sure, exact,
                 fresh, settled, acked>>

(* The write in flight stamps its entry (`publish()`), one at a time. *)
PtrStamp(d) ==
  /\ Holds(d)
  /\ bound[d]
  /\ writing[d] = round[d]
  /\ ptr[d] = 0
  /\ ~Stale(d)
  /\ ctr[d].seq < MaxSeq
  /\ stamps < MaxEntries
  /\ \A f \in flight : ~(f.d = d /\ f.r = round[d])
  /\ flight' = flight \cup
       {[seq |-> ctr[d].seq + 1, t |-> stamps + 1, d |-> d, r |-> round[d],
         covers |-> ctr[d].covers \cup {stamps + 1}]}
  /\ ptr' = [ptr EXCEPT ![d] = stamps + 1]
  /\ stamps' = stamps + 1
  /\ UNCHANGED <<vars, swarm, bound, ctr, known, landed, said, floor, heard, sure, exact,
                 fresh, settled, acked>>

(* An entry reaches Swarm, however long after it was stamped. Its device
   learns of it only if it is still in the hold it stamped it in. *)
\* @type: ({seq: Int, t: Int, d: Int, r: Int, covers: Set(Int)}) => Bool;
Land(f) ==
  /\ f \in flight
  /\ flight' = flight \ {f}
  /\ swarm' = swarm \cup
       {[seq |-> f.seq, t |-> f.t, d |-> f.d, covers |-> f.covers, age |-> 0]}
  /\ IF bound[f.d] /\ round[f.d] = f.r
     THEN /\ ctr' = [ctr EXCEPT ![f.d] = [seq |-> f.seq, covers |-> f.covers]]
          /\ known' = [known EXCEPT ![f.d] = f.seq]
     ELSE UNCHANGED <<ctr, known>>
  /\ landed' = [d \in Devices |-> landed[d] \/ ptr[d] = f.t]
  /\ UNCHANGED <<vars, stamps, bound, ptr, said, floor, heard, sure, exact, fresh, settled,
                 acked>>

(* The entry a device's write in flight has on Swarm, and its number. *)
Waiting(d) == ptr[d] # 0 /\ landed[d]
EntryOf(d) == LET mine == CHOOSE e \in swarm : e.t = ptr[d]
              IN [seq |-> mine.seq, covers |-> mine.covers]
SeqOf(d) == EntryOf(d).seq

(* A device hears of the entry a holder has on Swarm, on whatever path
   messages take, and remembers it. Its answer to the holder is not a step:
   the holder acting on an answer it does not have is not a step it takes. *)
Hear(d, p) ==
  /\ Waiting(d)
  /\ heard[p].seq < SeqOf(d)
  /\ heard' = [heard EXCEPT ![p] = EntryOf(d)]
  /\ UNCHANGED <<vars, flight, swarm, stamps, bound, ctr, known, ptr, landed,
                 said, floor, sure, exact, fresh, settled, acked>>

(* A device tells another the newest entry it knows: the one its counter
   stands at, or one it heard. *)
Tell(p, d) ==
  /\ online[p] /\ online[d]
  /\ heard[d].seq < Newer(ctr[p], heard[p]).seq
  /\ heard' = [heard EXCEPT ![d] = Newer(ctr[p], heard[p])]
  /\ UNCHANGED <<vars, flight, swarm, stamps, bound, ctr, known, ptr, landed,
                 said, floor, sure, exact, fresh, settled, acked>>

(* A round trip with the server that began after the entry was on Swarm. *)
Fresh(d) ==
  /\ Waiting(d)
  /\ online[d] /\ link[d] = "up" /\ d \in room
  /\ ~fresh[d]
  /\ fresh' = [fresh EXCEPT ![d] = TRUE]
  /\ UNCHANGED <<vars, flight, swarm, stamps, bound, ctr, known, ptr, landed,
                 said, floor, heard, sure, exact, settled, acked>>

(* The holder finds nobody in its view of the room who has not heard. *)
Settle(d) ==
  /\ Waiting(d)
  /\ mode[d] = "holding"
  /\ fresh[d]
  /\ ~settled[d]
  /\ \A p \in view[d] \ {d} : heard[p].seq >= SeqOf(d)
  /\ settled' = [settled EXCEPT ![d] = TRUE]
  /\ UNCHANGED <<vars, flight, swarm, stamps, bound, ctr, known, ptr, landed,
                 said, floor, heard, sure, exact, fresh, acked>>

PNext ==
  \/ LeaseTick
  \/ LeaseOther
  \/ \E d \in Devices : Resume(d) \/ PtrStamp(d)
  \/ \E f \in flight : Land(f)
  \/ /\ RoomKnows
     /\ \E d \in Devices :
          Fresh(d) \/ Settle(d) \/ \E p \in Others(d) : Hear(d, p) \/ Tell(d, p)

PSpec == Init /\ PInit /\ [][PNext]_<<vars, pvars>>

-----------------------------------------------------------------------------

(* Every step here is a step of the lease, or leaves the lease alone: what
   BusLease proves holds here too. *)
LeaseRefined == [][Next]_vars

(* Safety: a device that may write has a counter that accounts for every
   acknowledged upload. *)
ResumeCoversAcked ==
  \A d \in Devices : (bound[d] /\ Holds(d)) => acked \subseteq ctr[d].covers

(* Safety, as Swarm sees it: once every entry there has spread, whatever a
   read of the newest number can be served accounts for every acknowledged
   upload. This fails as soon as the wrong entry is on Swarm, before any
   device has resumed from it. *)
SettledCoversAcked ==
  (\A e \in swarm : Mature(e)) =>
    \A e \in Served :
      (\A g \in Served : g.seq <= e.seq) => acked \subseteq e.covers

(* Not a requirement. Checking it as an invariant must FAIL, which shows
   that a device resumes a lane another device's upload was acknowledged
   on, and ResumeCoversAcked is not vacuously true. *)
NobodyResumesAnothersAck ==
  \A d \in Devices : bound[d] =>
    \A e \in swarm : e.t \in acked => e.d = d

=============================================================================
