---------------------------- MODULE BusLeaseLive ----------------------------
(***************************************************************************)
(* Liveness of the lease of BusLease: a lane somebody keeps asking for     *)
(* does not stay untaken. BusLease has safety properties only, and allows  *)
(* a run in which nothing ever happens. Issue #1169.                       *)
(*                                                                         *)
(* What is assumed (`Fair`)                                                *)
(*   - Time passes, and a device whose socket works keeps completing       *)
(*     heartbeats.                                                         *)
(*   - A dead socket is noticed, by the server and by its device.          *)
(*   - A message that was sent is delivered, again and again.              *)
(*   - A claimant that is allowed to take the lane again and again does.   *)
(*                                                                         *)
(* What is not assumed                                                     *)
(*   - That a socket stays up, that a holder hands over when asked, or     *)
(*     that anyone starts a claim.                                         *)
(*                                                                         *)
(* A claimant that gives up (`StandDown`: the coordinator's timeouts) and  *)
(* a holder that keeps its lane both satisfy `LaneTaken`: the property is  *)
(* about a lane nobody holds, not about who gets it.                       *)
(***************************************************************************)
EXTENDS BusLease

(* The steps of `Next` that fairness is asked of, each with what `Step` and
   `Next` leave unchanged or set around it. *)
Overlaps ==
  overlap' = [d \in Devices |->
    /\ writing'[d] # 0
    /\ \/ writing[d] # 0 /\ overlap[d]
       \/ \E e \in Others(d) : HoldsAfter(e)]

Timed == Tick /\ UNCHANGED <<changed, writing>> /\ Overlaps
Noticed(d) == ServerNotices(d) /\ UNCHANGED <<writing, age>> /\ Overlaps
Plain(A) == A /\ UNCHANGED <<writing, age, changed>> /\ Overlaps

Fair ==
  /\ WF_vars(Timed)
  /\ \A d \in Devices :
       /\ WF_vars(Plain(Heartbeat(d)))
       /\ WF_vars(Noticed(d))
       /\ WF_vars(Plain(DeviceNotices(d)))
       /\ SF_vars(Plain(Acquire(d)))
  /\ \A m \in Message :
       /\ WF_vars(Plain(HandleClaim(m)))
       /\ WF_vars(Plain(HandleFree(m)))

LiveSpec == Spec /\ Fair

(* The same with a claimant that takes the lane only if it is allowed to
   without a break. It is not: every tick without a heartbeat is a break. A
   claimant has to look when its connection is confirmed, which is when
   `BusLane` looks. Checking LaneTaken under this must FAIL. *)
FairButForAcquire ==
  /\ WF_vars(Timed)
  /\ \A d \in Devices :
       /\ WF_vars(Plain(Heartbeat(d)))
       /\ WF_vars(Noticed(d))
       /\ WF_vars(Plain(DeviceNotices(d)))
       /\ WF_vars(Plain(Acquire(d)))
  /\ \A m \in Message :
       /\ WF_vars(Plain(HandleClaim(m)))
       /\ WF_vars(Plain(HandleFree(m)))

WeakSpec == Spec /\ FairButForAcquire

(* Either the claims stop for good, or somebody holds the lane again and
   again. *)
LaneTaken ==
  \/ <>[](\A d \in Devices : mode[d] # "claiming")
  \/ []<>(\E d \in Devices : mode[d] = "holding")

=============================================================================
