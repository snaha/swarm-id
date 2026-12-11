----------------------------- MODULE ApaPointer -----------------------------
(***************************************************************************)
(* Apalache harness for an inductive invariant of LanePointer: what the    *)
(* devices name, hear and resume from is on Swarm, and so is the entry of  *)
(* every acknowledged upload. Checked in one step from any state that      *)
(* satisfies it with up to `Size` entries in flight and on Swarm, for any  *)
(* timing, any `Lag` and any setting of the rule switches.                 *)
(*                                                                         *)
(* It is not the safety property. `ResumeCoversAcked` depends on how long  *)
(* an entry has been on Swarm against the lease's timers, and no invariant *)
(* here says that: it is searched by TLC (Pointer.cfg).                    *)
(***************************************************************************)
EXTENDS LanePointer, Integers, Apalache

Size == 2

(* Every constant but the device set, the round bound and the clock rates
   is the solver's to pick. The invariant leans on no rule of the lease, so
   none is fixed. *)
Params(devices, maxRound, rmin, rmax) ==
  /\ Devices = devices
  /\ MaxRound = maxRound
  /\ RMin = rmin
  /\ RMax = rmax
  /\ TStop \in Int /\ TStop >= 1
  /\ Wait \in Int /\ Wait >= 0
  /\ MatchRound = TRUE
  /\ ResetOnContact \in BOOLEAN
  /\ SessionAge \in BOOLEAN
  /\ Stall \in BOOLEAN
  /\ AckCheck \in BOOLEAN
  /\ MaxSeq \in Int /\ MaxSeq >= 0
  /\ MaxEntries \in Int /\ MaxEntries >= 0
  /\ Lag \in Int /\ Lag >= 0
  /\ FreeSeq \in BOOLEAN
  /\ RoomKnows \in BOOLEAN
  /\ StampOrder \in BOOLEAN

PTwo == Params({1, 2}, 3, 1, 1)
PThree == Params({1, 2, 3}, 3, 1, 1)
PTwoDrift == Params({1, 2}, 3, 3, 4)

(* A pointer names nothing, or an entry that is on Swarm. *)
OnSwarm(x) == x = None \/ \E e \in swarm : e.seq = x.seq /\ e.covers = x.covers

EntryOK(seq, t, covers) ==
  /\ seq >= 1
  /\ t >= 1 /\ t <= stamps
  /\ t \in covers
  /\ \A x \in covers : x >= 1 /\ x <= stamps

PInv ==
  /\ stamps >= 0
  /\ \A f \in flight : EntryOK(f.seq, f.t, f.covers)
  /\ \A e \in swarm : EntryOK(e.seq, e.t, e.covers)
  /\ \A d \in Devices :
       /\ OnSwarm(ctr[d]) /\ OnSwarm(heard[d]) /\ OnSwarm(floor[d])
       /\ known[d] = ctr[d].seq
       /\ ptr[d] >= 0 /\ ptr[d] <= stamps
       /\ landed[d] => \E e \in swarm : e.t = ptr[d]
  /\ \A k \in Keys : OnSwarm(said[k])
  /\ \A t \in acked : \E e \in swarm : e.t = t

\* @type: Set({seq: Int, covers: Set(Int)});
SomePointers == Gen(Size)

(* Any state at all that satisfies PInv: the lease's variables are free, and
   the pointers are any `Size` and none. *)
PIndInit ==
  /\ mode \in [Devices -> {"idle", "claiming", "holding"}]
  /\ link \in [Devices -> {"up", "down"}]
  /\ online \in [Devices -> BOOLEAN]
  /\ room \in SUBSET Devices
  /\ view \in [Devices -> SUBSET Devices]
  /\ since \in [Devices -> Int]
  /\ \E f \in [Devices \X Devices -> Int] :
       absent = [d \in Devices |-> [p \in Devices |-> f[<<d, p>>]]]
  /\ round \in [Devices -> 0..MaxRound]
  /\ acks \in [Devices -> SUBSET Devices]
  /\ msgs \in SUBSET Message
  /\ age \in [Devices -> Int]
  /\ changed \in [Devices -> SUBSET Devices]
  /\ writing \in [Devices -> 0..MaxRound]
  /\ overlap \in [Devices -> BOOLEAN]
  /\ flight = Gen(Size)
  /\ swarm = Gen(Size)
  /\ stamps \in Int
  /\ bound \in [Devices -> BOOLEAN]
  /\ \E pool \in {SomePointers \cup {None}} :
       /\ ctr \in [Devices -> pool]
       /\ said \in [Keys -> pool]
       /\ floor \in [Devices -> pool]
       /\ heard \in [Devices -> pool]
  /\ known \in [Devices -> Int]
  /\ ptr \in [Devices -> Int]
  /\ landed \in [Devices -> BOOLEAN]
  /\ sure \in [Keys -> BOOLEAN]
  /\ exact \in [Devices -> BOOLEAN]
  /\ fresh \in [Devices -> BOOLEAN]
  /\ settled \in [Devices -> BOOLEAN]
  /\ acked = Gen(Size)
  /\ PInv

PInit0 == Init /\ PInit

\* Must FAIL: shows PInv admits an acknowledged upload, so it is not vacuous.
NothingAcked == acked = {}
=============================================================================
