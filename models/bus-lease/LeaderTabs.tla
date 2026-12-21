---------------------------- MODULE LeaderTabs ----------------------------
(***************************************************************************)
(* One tab per browser and batch leads: it claims a lane, assigns the      *)
(* slots and publishes the counter. The other tabs of the browser ask it   *)
(* for slots, then stamp and upload themselves (#1178).                    *)
(*                                                                         *)
(* What is modelled                                                        *)
(*   - The browser's lock on the batch, which only picks who claims. Any   *)
(*     tab may steal it at any moment, and the tab that lost it learns so  *)
(*     later or never. Safety must not depend on when a tab steals.        *)
(*   - Claims for several lanes at once, and the answers to them.          *)
(*   - Slots granted to a tab, which may use them for a limited time.      *)
(*   - A tab that is frozen, suspended, closed or crashed: it takes no     *)
(*     step from some point on, for a while or for good, while time goes   *)
(*     on. Every step here is optional, so that needs no step of its own.  *)
(*                                                                         *)
(* What is taken from BusLease.tla and not modelled again                  *)
(*   - The room, its view and the absence timers. There, a peer is ignored *)
(*     only once it has been out of contact with the server for `Wait` and *)
(*     cannot write again on that connection; here that is `Gone` and      *)
(*     `cut`. It is proved there for any number of participants, and a     *)
(*     participant is a tab.                                               *)
(*                                                                         *)
(* What is not modelled                                                    *)
(*   - Clocks at different rates.                                          *)
(*   - How an entry is published and found (LanePointer.tla): here a       *)
(*     counter is on Swarm at once, and whoever takes the lane reads it.   *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Tabs,          \* a set of naturals; the lower one wins a tie
  SecondDevice,  \* the tabs that are in another browser
  Lanes,
  TStop,         \* ticks without a heartbeat after which a tab stops writing
  Wait,          \* ticks without one after which a tab is ignored
  MaxRound,      \* claims per tab (bounds the model)
  Slots,         \* slots per lane (bounds the model)
  OwnRule,       \* TRUE: a claim from the same browser, for any lane, is
                 \*   treated as one for the lane this tab holds or wants
  OneWin,        \* TRUE: taking a lane drops the claims for the others
  WaitForGrants, \* TRUE: a lane is let go only when no slot granted on it
                 \*   can be used any more
  AgeFromAsk,    \* TRUE: a tab counts its time from when it asked,
                 \*   FALSE: from when the answer reached it
  SameHold       \* TRUE: an upload is acknowledged only by the hold that
                 \*   granted its slot

VARIABLES
  lock,      \* per browser: the tab that has its lock, 0 for none
  lead,      \* the tabs that believe they have it
  mode,      \* per tab: "idle", "claiming" or "holding"
  wants,     \* per tab: the lanes it claims
  lane,      \* per tab: the lanes it holds
  round,     \* per tab: number of its claim, and of the hold it led to
  acks,      \* per tab: <<peer, lane>> answered "free" in this round
  msgs,      \* claims and answers, deliverable at any later step
  since,     \* per tab: ticks since its last heartbeat round trip
  cut,       \* tabs whose connection the server has dropped for good
  counter,   \* per tab: the last slot it assigned on its lane
  out,       \* per tab: ticks until no slot it granted can be used
  published, \* per lane: the counter on Swarm
  up,        \* per tab: its upload, "none", "asked", "granted", "stamped"
  grant,     \* per tab: the slot it was granted
  age,       \* per tab: ticks on its own count of the grant's time
  last,      \* per lane and slot: the tab that stamped it last
  acked,     \* the <<lane, slot>> of acknowledged uploads
  damaged    \* an acknowledged upload lost its slot to another stamp

lease == <<mode, wants, lane, round, acks, msgs, since, cut>>
slots == <<counter, out, published, up, grant, age, last, acked, damaged>>
vars == <<lock, lead, lease, slots>>

Dev(t) == IF t \in SecondDevice THEN 2 ELSE 1
Others(t) == Tabs \ {t}
Min(a, b) == IF a < b THEN a ELSE b
NoGrant == [by |-> 0, r |-> 0, l |-> 0, s |-> 0, ttl |-> 0]

Holds(t) == mode[t] = "holding" /\ since[t] < TStop
Gone(t) == since[t] >= Wait

Init ==
  /\ lock = [d \in {1, 2} |-> 0]
  /\ lead = {}
  /\ mode = [t \in Tabs |-> "idle"]
  /\ wants = [t \in Tabs |-> {}]
  /\ lane = [t \in Tabs |-> {}]
  /\ round = [t \in Tabs |-> 0]
  /\ acks = [t \in Tabs |-> {}]
  /\ msgs = {}
  /\ since = [t \in Tabs |-> 0]
  /\ cut = {}
  /\ counter = [t \in Tabs |-> 0]
  /\ out = [t \in Tabs |-> 0]
  /\ published = [l \in Lanes |-> 0]
  /\ up = [t \in Tabs |-> "none"]
  /\ grant = [t \in Tabs |-> NoGrant]
  /\ age = [t \in Tabs |-> 0]
  /\ last = [l \in Lanes |-> [s \in 1..Slots |-> 0]]
  /\ acked = {}
  /\ damaged = FALSE

-----------------------------------------------------------------------------
(* The browser's lock *)

(* Taken when free, or stolen: nothing here tells the two apart. *)
TakeLock(t) ==
  /\ lock[Dev(t)] # t
  /\ lock' = [lock EXCEPT ![Dev(t)] = t]
  /\ lead' = lead \cup {t}
  /\ UNCHANGED <<lease, slots>>

(* The tab that lost it is told. What it holds it lets go by StandDown. *)
Notice(t) ==
  /\ t \in lead
  /\ lock[Dev(t)] # t
  /\ lead' = lead \ {t}
  /\ UNCHANGED <<lock, lease, slots>>

-----------------------------------------------------------------------------
(* Time and the connection *)

Tick ==
  /\ since' = [t \in Tabs |-> Min(since[t] + 1, Wait)]
  /\ age' = [t \in Tabs |-> Min(age[t] + 1, TStop)]
  /\ out' = [t \in Tabs |-> IF out[t] > 0 THEN out[t] - 1 ELSE 0]
  /\ UNCHANGED <<lock, lead, mode, wants, lane, round, acks, msgs, cut, counter,
                 published, up, grant, last, acked, damaged>>

Heartbeat(t) ==
  /\ t \notin cut
  /\ since[t] > 0
  /\ since' = [since EXCEPT ![t] = 0]
  /\ UNCHANGED <<lock, lead, mode, wants, lane, round, acks, msgs, cut, slots>>

(* A new connection holds and claims nothing. *)
Rejoin(t) ==
  /\ t \in cut
  /\ cut' = cut \ {t}
  /\ since' = [since EXCEPT ![t] = 0]
  /\ mode' = [mode EXCEPT ![t] = "idle"]
  /\ wants' = [wants EXCEPT ![t] = {}]
  /\ lane' = [lane EXCEPT ![t] = {}]
  /\ acks' = [acks EXCEPT ![t] = {}]
  /\ UNCHANGED <<lock, lead, round, msgs, slots>>

-----------------------------------------------------------------------------
(* Claiming *)

StartClaim(t, ls) ==
  /\ t \in lead
  /\ t \notin cut
  /\ since[t] < TStop
  /\ mode[t] = "idle"
  /\ round[t] < MaxRound
  /\ round' = [round EXCEPT ![t] = @ + 1]
  /\ mode' = [mode EXCEPT ![t] = "claiming"]
  /\ wants' = [wants EXCEPT ![t] = ls]
  /\ acks' = [acks EXCEPT ![t] = {}]
  /\ msgs' = msgs \cup
       {[type |-> "claim", from |-> t, to |-> p, l |-> l, r |-> round[t] + 1] :
          p \in Others(t), l \in ls}
  /\ UNCHANGED <<lock, lead, lane, since, cut, slots>>

(* No tab can still stamp on a slot `t` granted: each has used it, given
   up, or run out of time by t's own count. *)
GrantsDone(t) ==
  \/ ~WaitForGrants
  \/ out[t] = 0
  \/ \A f \in Tabs :
       ~(up[f] = "granted" /\ grant[f].by = t /\ grant[f].r = round[t])

Own(p, c) == OwnRule /\ Dev(p) = Dev(c)

HandleClaim(m) ==
  /\ m.type = "claim"
  /\ LET p == m.to
         c == m.from
         free == msgs \cup {[type |-> "free", from |-> p, to |-> c, l |-> m.l, r |-> m.r]}
     IN
     /\ p \notin cut
     /\ msgs' = free
     /\ \/ \* not asked for anything this tab holds or wants
           /\ m.l \notin lane[p] \cup wants[p]
           /\ Own(p, c) => mode[p] = "idle"
           /\ UNCHANGED <<mode, wants, lane, acks>>
        \/ \* both claiming: the lower id wins
           /\ mode[p] = "claiming"
           /\ c < p
           /\ m.l \in wants[p] \/ Own(p, c)
           /\ LET left == IF Own(p, c) THEN {} ELSE wants[p] \ {m.l}
              IN /\ wants' = [wants EXCEPT ![p] = left]
                 /\ mode' = [mode EXCEPT ![p] = IF left = {} THEN "idle" ELSE @]
           /\ acks' = [acks EXCEPT ![p] = {a \in @ : a[2] \in wants'[p]}]
           /\ UNCHANGED lane
        \/ \* holding: hand over
           /\ Holds(p)
           /\ m.l \in lane[p] \/ Own(p, c)
           /\ GrantsDone(p)
           /\ mode' = [mode EXCEPT ![p] = "idle"]
           /\ lane' = [lane EXCEPT ![p] = {}]
           /\ wants' = [wants EXCEPT ![p] = {}]
           /\ acks' = [acks EXCEPT ![p] = {}]
  /\ UNCHANGED <<lock, lead, round, since, cut, slots>>

HandleFree(m) ==
  /\ m.type = "free"
  /\ m.l \in wants[m.to]
  /\ m.r = round[m.to]
  /\ acks' = [acks EXCEPT ![m.to] = @ \cup {<<m.from, m.l>>}]
  /\ UNCHANGED <<lock, lead, mode, wants, lane, round, msgs, since, cut, slots>>

(* Every other tab has answered "free", or has been gone for `Wait`; such a
   tab does not come back on that connection. The lane's counter is read. *)
Acquire(t, l) ==
  /\ l \in wants[t]
  /\ t \notin cut
  /\ since[t] < TStop
  /\ \A p \in Others(t) : <<p, l>> \in acks[t] \/ Gone(p)
  /\ cut' = cut \cup {p \in Others(t) : <<p, l>> \notin acks[t]}
  /\ mode' = [mode EXCEPT ![t] = "holding"]
  /\ lane' = [lane EXCEPT ![t] = @ \cup {l}]
  /\ wants' = [wants EXCEPT ![t] = IF OneWin THEN {} ELSE @ \ {l}]
  /\ counter' = [counter EXCEPT ![t] = published[l]]
  /\ out' = [out EXCEPT ![t] = 0]
  /\ UNCHANGED <<lock, lead, round, acks, msgs, since, published, up, grant, age,
                 last, acked, damaged>>

StandDown(t) ==
  /\ mode[t] # "idle"
  /\ mode[t] = "holding" => GrantsDone(t)
  /\ mode' = [mode EXCEPT ![t] = "idle"]
  /\ lane' = [lane EXCEPT ![t] = {}]
  /\ wants' = [wants EXCEPT ![t] = {}]
  /\ acks' = [acks EXCEPT ![t] = {}]
  /\ UNCHANGED <<lock, lead, round, msgs, since, cut, slots>>

-----------------------------------------------------------------------------
(* Uploads, one slot each. The leader's own go the same way. *)

Ask(f) ==
  /\ up[f] = "none"
  /\ up' = [up EXCEPT ![f] = "asked"]
  /\ age' = [age EXCEPT ![f] = 0]
  /\ UNCHANGED <<lock, lead, lease, counter, out, published, grant, last, acked, damaged>>

(* The grant lasts as long as the leader itself may still write. *)
Grant(t, f) ==
  /\ t \in lead
  /\ Holds(t)
  /\ Dev(f) = Dev(t)
  /\ up[f] = "asked"
  /\ counter[t] < Slots
  /\ \E l \in lane[t] :
       grant' = [grant EXCEPT ![f] =
         [by |-> t, r |-> round[t], l |-> l, s |-> counter[t] + 1,
          ttl |-> TStop - since[t]]]
  /\ counter' = [counter EXCEPT ![t] = @ + 1]
  /\ out' = [out EXCEPT ![t] =
       IF TStop - since[t] > @ THEN TStop - since[t] ELSE @]
  /\ up' = [up EXCEPT ![f] = IF AgeFromAsk THEN "granted" ELSE "sent"]
  /\ UNCHANGED <<lock, lead, lease, published, age, last, acked, damaged>>

(* Only without AgeFromAsk: the answer arrives, and the time starts now. *)
Receive(f) ==
  /\ up[f] = "sent"
  /\ up' = [up EXCEPT ![f] = "granted"]
  /\ age' = [age EXCEPT ![f] = 0]
  /\ UNCHANGED <<lock, lead, lease, counter, out, published, grant, last, acked, damaged>>

Stamp(f) ==
  /\ up[f] = "granted"
  /\ age[f] < grant[f].ttl
  /\ last' = [last EXCEPT ![grant[f].l][grant[f].s] = f]
  /\ damaged' = (damaged \/ <<grant[f].l, grant[f].s>> \in acked)
  /\ up' = [up EXCEPT ![f] = "stamped"]
  /\ UNCHANGED <<lock, lead, lease, counter, out, published, grant, age, acked>>

(* The leader publishes its counter and, still holding, acknowledges. The
   counter covers every slot it assigned, also those still in use. *)
Commit(t, f) ==
  LET g == grant[f] IN
  /\ up[f] = "stamped"
  /\ Holds(t)
  /\ g.l \in lane[t]
  /\ SameHold => g.by = t /\ g.r = round[t]
  /\ published' = [published EXCEPT ![g.l] = counter[t]]
  /\ acked' = acked \cup {<<g.l, g.s>>}
  /\ damaged' = (damaged \/ last[g.l][g.s] # f)
  /\ up' = [up EXCEPT ![f] = "none"]
  /\ grant' = [grant EXCEPT ![f] = NoGrant]
  /\ UNCHANGED <<lock, lead, lease, counter, out, age, last>>

(* An upload fails, for whatever reason. Its slot is not given back. *)
Fail(f) ==
  /\ up[f] # "none"
  /\ up' = [up EXCEPT ![f] = "none"]
  /\ grant' = [grant EXCEPT ![f] = NoGrant]
  /\ UNCHANGED <<lock, lead, lease, counter, out, published, age, last, acked, damaged>>

-----------------------------------------------------------------------------

Next ==
  \/ Tick
  \/ \E t \in Tabs :
       \/ TakeLock(t) \/ Notice(t) \/ Heartbeat(t) \/ Rejoin(t) \/ StandDown(t)
       \/ \E ls \in (SUBSET Lanes) \ {{}} : StartClaim(t, ls)
       \/ \E l \in Lanes : Acquire(t, l)
       \/ Ask(t) \/ Receive(t) \/ Stamp(t) \/ Fail(t)
       \/ \E f \in Tabs : Grant(t, f) \/ Commit(t, f)
  \/ \E m \in msgs : HandleClaim(m) \/ HandleFree(m)

Spec == Init /\ [][Next]_vars

(* The goals *)

(* Two tabs never write on one lane at once. *)
Exclusion ==
  \A a, b \in Tabs : a # b => ~(Holds(a) /\ Holds(b) /\ lane[a] \cap lane[b] # {})

(* The tabs of one browser never write on two lanes at once. *)
OneLanePerBrowser ==
  /\ \A t \in Tabs : Cardinality(lane[t]) <= 1
  /\ \A a, b \in Tabs : a # b /\ Dev(a) = Dev(b) => ~(Holds(a) /\ Holds(b))

(* No stamp lands on the slot of an acknowledged upload. *)
AckedIntact == ~damaged

(* Not a goal: checking it must fail, which shows that a lane changes
   leader with an acknowledged upload on it. *)
NoSecondHold == ~\E t \in Tabs : /\ Holds(t) /\ t \in lead /\ acked # {}
                                 /\ \E u \in Others(t) : Dev(u) = Dev(t) /\ round[u] > 0 /\ u \in cut
=============================================================================
