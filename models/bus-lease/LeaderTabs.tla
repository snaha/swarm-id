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
  \* @type: Set(Int);
  Tabs,          \* a set of naturals; the lower one wins a tie
  \* @type: Set(Int);
  SecondDevice,  \* the tabs that are in another browser
  \* @type: Set(Int);
  Lanes,
  \* @type: Int;
  TStop,         \* ticks without a heartbeat after which a tab stops writing
  \* @type: Int;
  Wait,          \* ticks without one after which a tab is ignored
  \* @type: Int;
  MaxRound,      \* claims per tab (bounds the model)
  \* @type: Int;
  Slots,         \* slots per lane (bounds the model)
  \* @type: Bool;
  OwnRule,       \* TRUE: a claim from the same browser, for any lane, is
                 \*   treated as one for the lane this tab holds or wants
  \* @type: Bool;
  OneWin,        \* TRUE: taking a lane drops the claims for the others
  \* @type: Bool;
  WaitForGrants, \* TRUE: a lane is let go only when no slot granted on it
                 \*   can be used any more
  \* @type: Bool;
  AgeFromAsk,    \* TRUE: a tab counts its time from when it asked,
                 \*   FALSE: from when the answer reached it
  \* @type: Bool;
  SameHold,      \* TRUE: an upload is acknowledged only by the hold that
                 \*   granted its slot
  \* @type: Bool;
  Continue,      \* TRUE: a new leader may take over the uploads of the hold
                 \*   before it, which report the slots they used
  \* @type: Bool;
  OpenAnswers,   \* TRUE: not while a claim that this tab answered "free" may
                 \*   still be open, FALSE: only answers given since the tab
                 \*   heard of the hold count
  \* @type: Bool;
  SameLink,      \* TRUE: nor if the tab has reconnected since it heard of it
  \* @type: Bool;
  Settled,       \* TRUE: a tab that has just joined the room, so that others
                 \*   may not have seen it yet, does not count as having heard
  \* @type: Bool;
  Untaken,       \* TRUE: an answer is forgotten when its claim is over only if
                 \*   that claim never took the lane
  \* @type: Bool;
  ForgetOld,     \* TRUE: taking a lane replaces the hold the tab knew of
  \* @type: Bool;
  Lean,          \* TRUE: leave out what cannot change a verdict (`Lean` below)
  \* @type: Bool;
  Reports        \* TRUE: the new leader starts above every reported slot

VARIABLES
  \* @type: Int -> Int;
  lock,      \* per browser: the tab that has its lock, 0 for none
  \* @type: Set(Int);
  lead,      \* the tabs that believe they have it
  \* @type: Int -> Str;
  mode,      \* per tab: "idle", "claiming" or "holding"
  \* @type: Int -> Set(Int);
  wants,     \* per tab: the lanes it claims
  \* @type: Int -> Set(Int);
  lane,      \* per tab: the lanes it holds
  \* @type: Int -> Int;
  round,     \* per tab: number of its claim, and of the hold it led to
  \* @type: Int -> Set(<<Int, Int>>);
  acks,      \* per tab: <<peer, lane>> answered "free" in this round
  \* @type: Set({type: Str, from: Int, to: Int, l: Int, r: Int});
  msgs,      \* claims and answers, deliverable at any later step
  \* @type: Int -> Int;
  since,     \* per tab: ticks since its last heartbeat round trip
  \* @type: Set(Int);
  cut,       \* tabs whose connection the server has dropped for good
  \* @type: Int -> Int;
  counter,   \* per tab: the last slot it assigned on its lane
  \* @type: Int -> Int;
  out,       \* per tab: ticks until no slot it granted can be used
  \* @type: Int -> Int;
  published, \* per lane: the counter on Swarm
  \* @type: Int -> Str;
  up,        \* per tab: its upload, "none", "asked", "granted", "stamped"
  \* @type: Int -> {by: Int, r: Int, l: Int, s: Int, ttl: Int};
  grant,     \* per tab: the slot it was granted
  \* @type: Int -> Int;
  age,       \* per tab: ticks on its own count of the grant's time
  \* @type: Int -> (Int -> Int);
  last,      \* per lane and slot: the tab that stamped it last
  \* @type: Set(<<Int, Int>>);
  acked,     \* the <<lane, slot>> of acknowledged uploads
  \* @type: Int -> (Int -> <<Int, Int>>);
  know,      \* per tab and lane: the hold it heard its leader still has
  \* @type: Int -> Set(<<Int, Int, Int>>);
  told,      \* per tab: the claims it answered "free", as <<lane, tab, round>>
  \* @type: Set(<<Int, Int, Int>>);
  taken,     \* the claims that took a lane, as <<tab, round, lane>>
  \* @type: Set(<<Int, Int>>);
  fresh,     \* <<t, u>>: t joined the room so lately that u may not know
  \* @type: Bool;
  damaged    \* an acknowledged upload lost its slot to another stamp

lease == <<mode, wants, lane, round, acks, msgs, since, cut>>
slots == <<counter, out, published, up, grant, age, last, acked, damaged>>
memo == <<know, told, taken, fresh>>
vars == <<lock, lead, lease, slots, memo>>

Dev(t) == IF t \in SecondDevice THEN 2 ELSE 1
Others(t) == Tabs \ {t}
(* With `Lean` a search skips states that differ only in what no later step
   depends on, or that another state covers:
   - Every tab may lead at any moment. `lead` only ever permits a step, so this
     adds behaviours and drops the lock's own states.
   - The messages of a claim that is over are gone. An answer to it is ignored.
     The claim itself could still make a tab stand down, which a tab may do at
     any moment, or add to `told`, which only forbids. For one lane only: with
     more, a tab can drop one claim and keep another.
   - Nobody waits for a slot. A grant then counts its time from the moment it is
     made, the longest it can last when the time runs from the question.
   - What a tab keeps of a hold or a claim that is over is reset. *)
\* @type: (Int, Set({type: Str, from: Int, to: Int, l: Int, r: Int})) => Set({type: Str, from: Int, to: Int, l: Int, r: Int});
Over(t, ms) ==
  IF Lean THEN {m \in ms : ~((m.type = "claim" /\ m.from = t) \/ (m.type = "free" /\ m.to = t))}
          ELSE ms
JustJoined(t) == \E u \in Tabs : <<t, u>> \in fresh
Min(a, b) == IF a < b THEN a ELSE b
\* @type: <<Int, Int>>;
NoHold == <<0, 0>>
NoGrant == [by |-> 0, r |-> 0, l |-> 0, s |-> 0, ttl |-> 0]

Holds(t) == mode[t] = "holding" /\ since[t] < TStop
Gone(t) == since[t] >= Wait

Init ==
  /\ lock = [d \in {1, 2} |-> 0]
  /\ lead = IF Lean THEN Tabs ELSE {}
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
  /\ know = [t \in Tabs |-> [l \in Lanes |-> NoHold]]
  /\ told = [t \in Tabs |-> {}]
  /\ taken = {}
  /\ fresh = {}

-----------------------------------------------------------------------------
(* The browser's lock *)

(* Taken when free, or stolen: nothing here tells the two apart. *)
TakeLock(t) ==
  /\ ~Lean
  /\ lock[Dev(t)] # t
  /\ lock' = [lock EXCEPT ![Dev(t)] = t]
  /\ lead' = lead \cup {t}
  /\ UNCHANGED memo
  /\ UNCHANGED <<lease, slots>>

(* The tab that lost it is told. What it holds it lets go by StandDown. *)
Notice(t) ==
  /\ ~Lean
  /\ t \in lead
  /\ lock[Dev(t)] # t
  /\ lead' = lead \ {t}
  /\ UNCHANGED memo
  /\ UNCHANGED <<lock, lease, slots>>

-----------------------------------------------------------------------------
(* Time and the connection *)

Tick ==
  /\ since' = [t \in Tabs |-> Min(since[t] + 1, Wait)]
  /\ age' = [t \in Tabs |-> Min(age[t] + 1, TStop)]
  /\ out' = [t \in Tabs |-> IF out[t] > 0 THEN out[t] - 1 ELSE 0]
  /\ fresh' = {}
  /\ UNCHANGED <<know, told, taken>>
  /\ UNCHANGED <<lock, lead, mode, wants, lane, round, acks, msgs, cut, counter,
                 published, up, grant, last, acked, damaged>>

Heartbeat(t) ==
  /\ t \notin cut
  /\ since[t] > 0
  /\ since' = [since EXCEPT ![t] = 0]
  /\ UNCHANGED memo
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
  /\ fresh' = IF Continue THEN fresh \cup {<<t, u>> : u \in Others(t)} ELSE {}
  /\ know' = IF SameLink THEN [know EXCEPT ![t] = [l \in Lanes |-> NoHold]] ELSE know
  /\ UNCHANGED <<told, taken>>
  /\ msgs' = Over(t, msgs)
  /\ UNCHANGED <<lock, lead, round, slots>>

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
  /\ msgs' = Over(t, msgs) \cup
       {[type |-> "claim", from |-> t, to |-> p, l |-> l, r |-> round[t] + 1] :
          p \in Others(t), l \in ls}
  /\ UNCHANGED memo
  /\ UNCHANGED <<lock, lead, lane, since, cut, slots>>

(* No tab can still stamp on a slot `t` granted: each has used it, given
   up, or run out of time by t's own count. *)
GrantsDone(t) ==
  \/ ~WaitForGrants
  \/ out[t] = 0
  \/ \A f \in Tabs :
       ~(up[f] = "granted" /\ grant[f].by = t /\ grant[f].r = round[t])

Own(p, c) == OwnRule /\ Dev(p) = Dev(c)

\* @type: ({type: Str, from: Int, to: Int, l: Int, r: Int}) => Bool;
HandleClaim(m) ==
  /\ m.type = "claim"
  /\ LET p == m.to
         c == m.from
         free == msgs \cup {[type |-> "free", from |-> p, to |-> c, l |-> m.l, r |-> m.r]}
     IN
     /\ p \notin cut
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
     /\ msgs' = IF mode'[p] = "idle" THEN Over(p, free) ELSE free
  /\ told' = IF Continue
               THEN [told EXCEPT ![m.to] = @ \cup {<<m.l, m.from, m.r>>}]
               ELSE told
  \* A claim made on the present connection tells whoever hears it.
  /\ fresh' = IF m.r = round[m.from] /\ mode[m.from] # "idle"
                THEN fresh \ {<<m.from, m.to>>} ELSE fresh
  /\ UNCHANGED <<know, taken>>
  /\ UNCHANGED <<lock, lead, round, since, cut, slots>>

\* @type: ({type: Str, from: Int, to: Int, l: Int, r: Int}) => Bool;
HandleFree(m) ==
  /\ m.type = "free"
  /\ m.l \in wants[m.to]
  /\ m.r = round[m.to]
  /\ msgs' = IF Lean THEN msgs \ {m} ELSE msgs
  /\ acks' = [acks EXCEPT ![m.to] = @ \cup {<<m.from, m.l>>}]
  /\ UNCHANGED memo
  /\ UNCHANGED <<lock, lead, mode, wants, lane, round, since, cut, slots>>

(* The claim of an answer `x` is over: given up, or the lane was taken with it.
   It stays over, so a tab may act on hearing so, however late. *)
\* @type: (<<Int, Int, Int>>) => Bool;
ClaimOver(x) ==
  \/ x[2] \in cut
  \/ mode[x[2]] # "claiming"
  \/ round[x[2]] # x[3]
  \/ x[1] \notin wants[x[2]]

(* A tab asks who leads, and the leader answers while it holds. The answer
   counts only for the last question, so it may as well come at once: what the
   tab tells others in between is in `told`. Nobody else holds the lane now, so
   answers to claims that are over no longer matter, nor do those to a tab that
   has been gone for `Wait`, which does not come back on that connection. *)
Learn(t, a) ==
  /\ Continue
  /\ a # t
  /\ Dev(a) = Dev(t)
  /\ a \in lead
  /\ Holds(a)
  /\ Settled => ~JustJoined(t)
  /\ \E l \in lane[a] :
       /\ know' = [know EXCEPT ![t][l] = <<a, round[a]>>]
       /\ told' = [told EXCEPT ![t] =
            IF OpenAnswers THEN {x \in @ : ~(x[1] = l /\ (ClaimOver(x) \/ Gone(x[2])))}
                           ELSE {x \in @ : x[1] # l}]
       /\ cut' = cut \cup {x[2] : x \in {y \in told[t] : y[1] = l /\ Gone(y[2])}}
  /\ <<know', told'>> # <<know, told>>
  /\ UNCHANGED <<lock, lead, mode, wants, lane, round, acks, msgs, since, slots,
                 taken, fresh>>

(* The claimant says that its claim is over and never took the lane. *)
Withdrawn(t) ==
  \E x \in told[t] :
    /\ ClaimOver(x)
    /\ Untaken => <<x[2], x[3], x[1]>> \notin taken
    /\ told' = [told EXCEPT ![t] = @ \ {x}]
    /\ UNCHANGED <<lock, lead, lease, slots, know, taken, fresh>>

(* Nobody has held the lane since the hold `t` knows of: to take it, a tab
   needs an answer from everyone in the room, and `t` was there throughout. *)
MayContinue(t, l) ==
  /\ Continue
  /\ know[t][l] # NoHold
  /\ \A x \in told[t] : x[1] # l

(* An upload that has stamped in that hold reports its slot. One that was
   granted a slot and has not used it asks for another. *)
Reporting(t, l) ==
  {f \in Tabs : /\ Dev(f) = Dev(t)
                 /\ up[f] = "stamped"
                 /\ grant[f].l = l
                 /\ <<grant[f].by, grant[f].r>> = know[t][l]}

Max(ns) == CHOOSE n \in ns : \A x \in ns : n >= x

(* Every other tab has answered "free", or has been gone for `Wait`; such a
   tab does not come back on that connection. The lane's counter is read. *)
Acquire(t, l) ==
  \E moved \in SUBSET (IF MayContinue(t, l) THEN Reporting(t, l) ELSE {}) :
  /\ l \in wants[t]
  /\ t \notin cut
  /\ ~JustJoined(t)
  /\ since[t] < TStop
  /\ \A p \in Others(t) : <<p, l>> \in acks[t] \/ Gone(p) \/ <<p, t>> \in fresh
  /\ cut' = cut \cup {p \in Others(t) : <<p, l>> \notin acks[t] /\ <<p, t>> \notin fresh}
  /\ mode' = [mode EXCEPT ![t] = "holding"]
  /\ lane' = [lane EXCEPT ![t] = @ \cup {l}]
  /\ wants' = [wants EXCEPT ![t] = IF OneWin THEN {} ELSE @ \ {l}]
  /\ counter' = [counter EXCEPT ![t] =
       IF Reports THEN Max({published[l]} \cup {grant[f].s : f \in moved})
                  ELSE published[l]]
  \* Those that did not report in time are not among its uploads.
  /\ grant' = [f \in Tabs |-> IF f \in moved
       THEN [grant[f] EXCEPT !.by = t, !.r = round[t], !.ttl = 0] ELSE grant[f]]
  /\ out' = [out EXCEPT ![t] = 0]
  /\ know' = IF Continue THEN [know EXCEPT ![t][l] =
                                IF ForgetOld THEN <<t, round[t]>> ELSE @]
                         ELSE know
  /\ taken' = IF Continue THEN taken \cup {<<t, round[t], l>>} ELSE taken
  /\ UNCHANGED <<told, fresh>>
  /\ acks' = IF Lean THEN [acks EXCEPT ![t] = {}] ELSE acks
  /\ msgs' = Over(t, msgs)
  /\ UNCHANGED <<lock, lead, round, since, published, up, age,
                 last, acked, damaged>>

StandDown(t) ==
  /\ mode[t] # "idle"
  /\ mode[t] = "holding" => GrantsDone(t)
  /\ mode' = [mode EXCEPT ![t] = "idle"]
  /\ lane' = [lane EXCEPT ![t] = {}]
  /\ wants' = [wants EXCEPT ![t] = {}]
  /\ acks' = [acks EXCEPT ![t] = {}]
  /\ UNCHANGED memo
  /\ msgs' = Over(t, msgs)
  /\ UNCHANGED <<lock, lead, round, since, cut, slots>>

-----------------------------------------------------------------------------
(* Uploads, one slot each. The leader's own go the same way. *)

Ask(f) ==
  /\ ~(Lean /\ AgeFromAsk)
  /\ up[f] = "none"
  /\ up' = [up EXCEPT ![f] = "asked"]
  /\ age' = [age EXCEPT ![f] = 0]
  /\ UNCHANGED memo
  /\ UNCHANGED <<lock, lead, lease, counter, out, published, grant, last, acked, damaged>>

(* The grant lasts as long as the leader itself may still write. *)
Grant(t, f) ==
  /\ t \in lead
  /\ Holds(t)
  /\ Dev(f) = Dev(t)
  /\ up[f] = IF Lean /\ AgeFromAsk THEN "none" ELSE "asked"
  /\ counter[t] < Slots
  /\ \E l \in lane[t] :
       grant' = [grant EXCEPT ![f] =
         [by |-> t, r |-> round[t], l |-> l, s |-> counter[t] + 1,
          ttl |-> TStop - since[t]]]
  /\ counter' = [counter EXCEPT ![t] = @ + 1]
  /\ out' = [out EXCEPT ![t] =
       IF TStop - since[t] > @ THEN TStop - since[t] ELSE @]
  /\ up' = [up EXCEPT ![f] = IF AgeFromAsk THEN "granted" ELSE "sent"]
  /\ age' = IF Lean /\ AgeFromAsk THEN [age EXCEPT ![f] = 0] ELSE age
  /\ UNCHANGED memo
  /\ UNCHANGED <<lock, lead, lease, published, last, acked, damaged>>

(* Only without AgeFromAsk: the answer arrives, and the time starts now. *)
Receive(f) ==
  /\ up[f] = "sent"
  /\ up' = [up EXCEPT ![f] = "granted"]
  /\ age' = [age EXCEPT ![f] = 0]
  /\ UNCHANGED memo
  /\ UNCHANGED <<lock, lead, lease, counter, out, published, grant, last, acked, damaged>>

Stamp(f) ==
  /\ up[f] = "granted"
  /\ age[f] < grant[f].ttl
  /\ last' = [last EXCEPT ![grant[f].l][grant[f].s] = f]
  /\ damaged' = (damaged \/ <<grant[f].l, grant[f].s>> \in acked)
  /\ up' = [up EXCEPT ![f] = "stamped"]
  /\ UNCHANGED memo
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
  /\ UNCHANGED memo
  /\ UNCHANGED <<lock, lead, lease, counter, out, age, last>>

(* An upload fails, for whatever reason. Its slot is not given back. *)
Fail(f) ==
  /\ up[f] # "none"
  /\ up' = [up EXCEPT ![f] = "none"]
  /\ grant' = [grant EXCEPT ![f] = NoGrant]
  /\ UNCHANGED memo
  /\ UNCHANGED <<lock, lead, lease, counter, out, published, age, last, acked, damaged>>

-----------------------------------------------------------------------------

Next ==
  \/ Tick
  \/ \E t \in Tabs :
       \/ TakeLock(t) \/ Notice(t) \/ Heartbeat(t) \/ Rejoin(t) \/ StandDown(t)
       \/ \E ls \in (SUBSET Lanes) \ {{}} : StartClaim(t, ls)
       \/ \E l \in Lanes : Acquire(t, l)
       \/ Ask(t) \/ Receive(t) \/ Stamp(t) \/ Fail(t)
       \/ Withdrawn(t)
       \/ \E f \in Tabs : Grant(t, f) \/ Commit(t, f) \/ Learn(t, f)
  \/ \E m \in msgs : HandleClaim(m) \/ HandleFree(m)

Spec == Init /\ [][Next]_vars

(* The state, with `Lean` only as far as a later step or a goal depends on it. *)
View ==
  LET using(f) == up[f] \in {"asked", "sent", "granted"}
      ours(f, l, n) == up[f] = "stamped" /\ grant[f].l = l /\ grant[f].s = n
      \* @type: (<<Int, Int>>) => Bool;
      live(h) == \/ \E f \in Tabs : up[f] # "none" /\ <<grant[f].by, grant[f].r>> = h
                 \/ h[1] # 0 /\ mode[h[1]] = "holding" /\ round[h[1]] = h[2]
  IN <<lock, lead, lease, published, up, acked, damaged, told, taken, fresh,
       [t \in Tabs |-> IF Lean /\ mode[t] # "holding" THEN 0 ELSE counter[t]],
       [t \in Tabs |-> IF Lean /\ mode[t] # "holding" THEN 0 ELSE out[t]],
       [f \in Tabs |-> IF Lean /\ ~using(f) THEN 0 ELSE age[f]],
       [f \in Tabs |-> IF Lean /\ up[f] = "stamped" /\ grant[f].ttl > 0
                        THEN [grant[f] EXCEPT !.ttl = 1] ELSE grant[f]],
       [l \in Lanes |-> [n \in 1..Slots |->
          IF Lean /\ ~(last[l][n] # 0 /\ ours(last[l][n], l, n)) THEN 0 ELSE last[l][n]]],
       [t \in Tabs |-> [l \in Lanes |->
          IF Lean /\ ~live(know[t][l]) THEN NoHold ELSE know[t][l]]]>>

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

(* A tab that does not hold stamps too, on a slot it was granted. While it may,
   nobody has the slot's lane but the hold that granted it. *)
GrantedUnderItsHold ==
  \A f, t \in Tabs :
    /\ up[f] = "granted" /\ age[f] < grant[f].ttl
    /\ Holds(t) /\ grant[f].l \in lane[t]
    => t = grant[f].by /\ round[t] = grant[f].r

(* Not a goal: checking it must fail, which shows that a lane changes
   leader with an acknowledged upload on it. *)
NoSecondHold == ~\E t \in Tabs : /\ Holds(t) /\ t \in lead /\ acked # {}
                                 /\ \E u \in Others(t) : Dev(u) = Dev(t) /\ round[u] > 0 /\ u \in cut

(* Not a goal either: an upload goes on under a leader that came after the
   one that granted its slot. `ttl` is 0 only for those. *)
NoUploadCarriedOn == ~\E f \in Tabs : grant[f].s > 0 /\ grant[f].ttl = 0
=============================================================================
