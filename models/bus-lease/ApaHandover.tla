----------------------------- MODULE ApaHandover -----------------------------
(***************************************************************************)
(* Apalache harness for the handover that reads nothing (`exact` on        *)
(* `lane-free`, `Skips` in LanePointer): the entry a claimant resumes from *)
(* without reading Swarm accounts for every acknowledged upload.           *)
(*                                                                         *)
(* Proved for two devices, by induction from any state, for any timing     *)
(* with a long enough wait, stalled connections and any `Lag`, on top of   *)
(* the lease's own invariant (IndInv) and the pointer's (ApaPointer):      *)
(*   - `HInv` holds at the start, and every step keeps it from a state     *)
(*     where `ResumeCoversAcked` holds;                                    *)
(*   - `HInv` implies `SkipCovers`;                                        *)
(*   - a resume that skips the read keeps `ResumeCoversAcked`.             *)
(* So a resume that skips the read is never the first step to break        *)
(* `ResumeCoversAcked`. That every other resume keeps it is not proved     *)
(* here: TLC searches it (Pointer.cfg).                                    *)
(*                                                                         *)
(* With three devices `Covered` is not an invariant: a third device may    *)
(* take the lane and have an upload acknowledged while the claimant still  *)
(* waits. The claimant then hears of that entry (`RoomKnows`) and reads.   *)
(* Nothing here proves that.                                               *)
(***************************************************************************)
EXTENDS IndInv, ApaPointer

HParams(devices, maxRound, rmin, rmax) ==
  /\ Devices = devices
  /\ MaxRound = maxRound
  /\ RMin = rmin
  /\ RMax = rmax
  /\ TStop \in Int /\ TStop >= 1
  /\ Wait \in Int /\ Wait >= 0
  /\ RMin * Wait >= RMax * TStop
  /\ MatchRound = TRUE
  /\ ResetOnContact = TRUE
  /\ SessionAge = TRUE
  /\ Stall = TRUE
  /\ AckCheck = TRUE
  /\ MaxSeq \in Int /\ MaxSeq >= 0
  /\ MaxEntries \in Int /\ MaxEntries >= 0
  /\ Lag \in Int /\ Lag >= 0
  /\ FreeSeq \in BOOLEAN
  /\ RoomKnows \in BOOLEAN
  /\ StampOrder \in BOOLEAN

HTwo == HParams({1, 2}, 3, 1, 1)
HTwoDrift == HParams({1, 2}, 3, 3, 4)
HThree == HParams({1, 2, 3}, 3, 1, 1)

\* p's answer to d's current claim.
\* @type: (Int, Int) => <<Int, Int, Int>>;
Key(p, d) == <<p, d, round[d]>>

(* An answer that says nothing follows its entry was sent. *)
Sent ==
  \A k \in Keys : sure[k] => k[1] # k[2] /\ Free(k[1], k[2], k[3]) \in msgs

(* Only a holder has read the lane's state. *)
BoundHolds == \A d \in Devices : bound[d] => mode[d] = "holding"

(* A write of this hold began after the lane's state was read. *)
ReadFirst ==
  \A d \in Devices :
    writing[d] # 0 /\ writing[d] = round[d] /\ mode[d] = "holding" => bound[d]

(* A claim nobody answered was named nothing. *)
Unasked ==
  \A d \in Devices :
    mode[d] # "idle" /\ acks[d] = {} => floor[d] = None /\ ~exact[d]

(* The entry a claimant need not look beyond is the one its answer named. *)
Linked ==
  \A d \in Devices :
    mode[d] # "idle" /\ exact[d] /\ floor[d].seq > 0 =>
      \E p \in Others(d) : sure[Key(p, d)] /\ floor[d] = said[Key(p, d)]

(* While the claimant can still take the lane on that answer and has not
   read its state, nothing is acknowledged that the named entry lacks: the
   holder that answered cannot write (the lease's `Claims`), and the
   claimant does not before it reads. *)
Covered ==
  \A d \in Devices : \A p \in Others(d) :
    sure[Key(p, d)] /\ mode[d] # "idle" /\ ~bound[d] /\ Alive(d) =>
      acked \subseteq said[Key(p, d)].covers

HInv == Sent /\ BoundHolds /\ ReadFirst /\ Unasked /\ Linked /\ Covered

(* The goal. *)
SkipCovers ==
  \A d \in Devices :
    Holds(d) /\ ~bound[d] /\ Skips(d) => acked \subseteq floor[d].covers

(* Any state that satisfies all three invariants and the safety property. *)
HIndInit == PIndInit /\ Inv /\ HInv /\ ResumeCoversAcked

SkipNext == \E d \in Devices : Skips(d) /\ Resume(d)

\* A write ends. Under HThree this step must FAIL to keep `Covered`: the
\* note on three devices above.
AckNext == LeaseOther /\ \E d \in Devices : writing[d] # 0 /\ writing'[d] = 0

\* Must FAIL: shows the invariants admit a claimant about to skip the read
\* of a lane with an acknowledged upload, so SkipCovers is not vacuous.
NobodySkips ==
  \A d \in Devices : ~(Holds(d) /\ ~bound[d] /\ Skips(d) /\ acked # {})
=============================================================================
