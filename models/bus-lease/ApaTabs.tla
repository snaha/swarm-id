------------------------------ MODULE ApaTabs ------------------------------
(***************************************************************************)
(* An inductive invariant of LeaderTabs, with the takeover of uploads, and *)
(* its Apalache harness. Checked from every state that satisfies it, so    *)
(* the result covers runs of any length. Without `Lean`: the proof does    *)
(* not rest on what that leaves out.                                       *)
(*                                                                         *)
(* Symbolic: TStop and Wait, and which tabs are in the second browser.     *)
(***************************************************************************)
EXTENDS LeaderTabs, Integers

\* May write now, or again after a heartbeat on this connection.
Potent(t) == mode[t] = "holding" /\ t \notin cut

\* Two lanes that two tabs may not both write on.
Clash(a, la, b, lb) == la = lb \/ Dev(a) = Dev(b)

\* `c` answered the claim that `p` still makes for `l`, or holds it by.
Word(c, p, l) ==
  /\ mode[p] # "idle"
  /\ p \notin cut
  /\ l \in wants[p] \cup lane[p]
  /\ [type |-> "free", from |-> c, to |-> p, l |-> l, r |-> round[p]] \in msgs

\* The hold that `t` is in.
\* @type: (Int, <<Int, Int>>) => Bool;
Current(t, h) == mode[t] = "holding" /\ h = <<t, round[t]>>
\* @type: (Int) => <<Int, Int>>;
HoldOf(f) == <<grant[f].by, grant[f].r>>
Uses(f) == up[f] \in {"granted", "stamped"}

\* Nobody has taken the lane since the hold `t` knows of: no claim that `t`
\* answered did. With no answer left at all, `t` may continue that hold.
Kept(t, l) ==
  /\ t \notin cut
  /\ know[t][l] # NoHold
  /\ \A x \in told[t] : x[1] = l => <<x[2], x[3], l>> \notin taken

Taken ==
  /\ \A x \in taken : 1 <= x[2] /\ x[2] <= round[x[1]]
  /\ \A t \in Tabs : \A l \in Lanes :
       /\ mode[t] = "claiming" => <<t, round[t], l>> \notin taken
       /\ mode[t] = "holding" /\ l \in lane[t] => <<t, round[t], l>> \in taken

Struct ==
  \A t \in Tabs :
    /\ t \in cut => since[t] = Wait
    /\ mode[t] = "idle" => wants[t] = {} /\ lane[t] = {}
    /\ mode[t] # "idle" => round[t] >= 1
    /\ mode[t] = "claiming" => lane[t] = {}
    /\ mode[t] = "holding" => wants[t] = {} /\ \E l \in Lanes : lane[t] = {l}

\* A tab that others may not know yet holds nothing, and nobody who does not
\* know it has answered its claim.
Joining ==
  \A x \in fresh :
    /\ x[1] # x[2]
    /\ x[1] \notin cut
    /\ since[x[1]] = 0
    /\ mode[x[1]] # "holding"
    /\ \A l \in Lanes : know[x[1]][l] = NoHold /\ ~Word(x[2], x[1], l)

Msgs ==
  /\ \A m \in msgs : m.from # m.to /\ 1 <= m.r
       /\ m.r <= (IF m.type = "claim" THEN round[m.from] ELSE round[m.to])
  /\ \A t \in Tabs : mode[t] = "claiming" => \A a \in acks[t] :
       a[1] # t /\ [type |-> "free", from |-> a[1], to |-> t, l |-> a[2], r |-> round[t]] \in msgs

\* An answer stays true for as long as it can be used.
Claims ==
  \A c, p \in Tabs : c # p => \A l, k \in Lanes :
    Word(c, p, l) /\ Clash(c, k, p, l) =>
      /\ ~(Potent(c) /\ k \in lane[c])
      /\ ~Word(p, c, k)

OneWriter ==
  \A a, b \in Tabs : a # b /\ Potent(a) /\ Potent(b) =>
    \A l \in lane[a], k \in lane[b] : ~Clash(a, l, b, k)

Counters ==
  /\ \A x \in acked : x[2] <= published[x[1]]
  /\ \A t \in Tabs : Potent(t) => \A l \in lane[t] : published[l] <= counter[t]

Grants ==
  \A f \in Tabs :
    LET g == grant[f]
        t == grant[f].by IN
    /\ ~Uses(f) => g = NoGrant
    /\ Uses(f) =>
         /\ t \in Tabs /\ g.l \in Lanes /\ 1 <= g.s /\ g.s <= Slots
         /\ 1 <= g.r /\ g.r <= round[t]
         /\ g.r = round[t] => mode[t] # "claiming"
         /\ Current(t, HoldOf(f)) =>
              /\ g.l \in lane[t]
              /\ t \notin cut => /\ g.s <= counter[t]
                                 /\ <<g.l, g.s>> \notin acked
                                 /\ up[f] = "stamped" => last[g.l][g.s] = f
         \* no two uploads of a hold share a slot
         /\ \A e \in Tabs \ {f} :
              Uses(e) /\ HoldOf(e) = HoldOf(f) /\ grant[e].l = g.l => grant[e].s # g.s
    \* a slot can still be used only while the tab that granted it may write
    /\ up[f] = "granted" /\ age[f] < g.ttl =>
         /\ Current(t, HoldOf(f))
         /\ t \notin cut
         /\ g.ttl - age[f] <= out[t]
         /\ g.ttl - age[f] <= TStop - since[t]

Known ==
  \A t \in Tabs : \A l \in Lanes :
    LET h == know[t][l] IN
    /\ h # NoHold =>
         /\ h[1] \in Tabs
         /\ 1 <= h[2] /\ h[2] <= round[h[1]]
         /\ h[2] = round[h[1]] => mode[h[1]] # "claiming"
         /\ Current(h[1], h) => l \in lane[h[1]]
    /\ \A p \in Tabs : mode[p] = "claiming" /\ Word(t, p, l) =>
         <<l, p, round[p]>> \in told[t]
    /\ \A x \in told[t] : x[3] <= round[x[2]]
    \* what `t` may continue is still the last hold of the lane, and no stamp
    \* of it has been overwritten or acknowledged
    /\ Kept(t, l) =>
         /\ \A p \in Tabs : Potent(p) /\ l \in lane[p] => h = <<p, round[p]>>
         /\ \A f \in Tabs : up[f] = "stamped" /\ HoldOf(f) = h /\ grant[f].l = l =>
              /\ <<l, grant[f].s>> \notin acked
              /\ last[l][grant[f].s] = f

Bounds ==
  /\ \A t \in Tabs :
       /\ 0 <= since[t] /\ since[t] <= Wait
       /\ 0 <= age[t] /\ age[t] <= TStop
       /\ 0 <= out[t] /\ out[t] <= TStop
       /\ 0 <= counter[t] /\ counter[t] <= Slots
       /\ 0 <= grant[t].ttl /\ grant[t].ttl <= TStop
  /\ \A l \in Lanes : 0 <= published[l] /\ published[l] <= Slots

Inv == /\ Bounds /\ Struct /\ Joining /\ Msgs /\ Claims /\ OneWriter
       /\ Counters /\ Grants /\ Taken /\ Known /\ ~damaged

Goals == Exclusion /\ OneLanePerBrowser /\ AckedIntact

-----------------------------------------------------------------------------

Message == [type : {"claim", "free"}, from : Tabs, to : Tabs, l : Lanes, r : 1..MaxRound]

(* Any state at all that satisfies Inv. *)
IndInit ==
  /\ lock \in [{1, 2} -> Tabs \cup {0}]
  /\ lead \in SUBSET Tabs
  /\ mode \in [Tabs -> {"idle", "claiming", "holding"}]
  /\ wants \in [Tabs -> SUBSET Lanes]
  /\ lane \in [Tabs -> SUBSET Lanes]
  /\ round \in [Tabs -> 0..MaxRound]
  /\ acks \in [Tabs -> SUBSET (Tabs \X Lanes)]
  /\ msgs \in SUBSET Message
  /\ since \in [Tabs -> Int]
  /\ cut \in SUBSET Tabs
  /\ counter \in [Tabs -> Int]
  /\ out \in [Tabs -> Int]
  /\ published \in [Lanes -> Int]
  /\ up \in [Tabs -> {"none", "asked", "granted", "stamped"}]
  /\ \E by \in [Tabs -> Tabs \cup {0}], r \in [Tabs -> 0..MaxRound],
        l \in [Tabs -> Lanes \cup {0}], s \in [Tabs -> 0..Slots], ttl \in [Tabs -> Int] :
       grant = [f \in Tabs |-> [by |-> by[f], r |-> r[f], l |-> l[f], s |-> s[f], ttl |-> ttl[f]]]
  /\ age \in [Tabs -> Int]
  /\ \E f \in [Lanes \X (1..Slots) -> Tabs \cup {0}] :
       last = [l \in Lanes |-> [s \in 1..Slots |-> f[<<l, s>>]]]
  /\ acked \in SUBSET (Lanes \X (1..Slots))
  /\ \E a \in [Tabs \X Lanes -> Tabs \cup {0}], b \in [Tabs \X Lanes -> 0..MaxRound] :
       know = [t \in Tabs |-> [l \in Lanes |-> <<a[<<t, l>>], b[<<t, l>>]>>]]
  /\ told \in [Tabs -> SUBSET (Lanes \X Tabs \X (1..MaxRound))]
  /\ taken \in SUBSET (Tabs \X (1..MaxRound) \X Lanes)
  /\ fresh \in SUBSET (Tabs \X Tabs)
  /\ damaged = FALSE
  /\ Inv

(* Every rule on, but the one named `without`. *)
\* @type: (Set(Int), Set(Int), Int, Int, Str) => Bool;
Params(tabs, lanes, maxRound, slotCount, without) ==
  /\ Tabs = tabs
  /\ SecondDevice \in SUBSET tabs
  /\ Lanes = lanes
  /\ TStop \in Int /\ TStop >= 1
  /\ Wait \in Int
  /\ IF without = "Wait" THEN Wait >= 1 /\ Wait < TStop ELSE Wait >= TStop
  /\ MaxRound = maxRound
  /\ Slots = slotCount
  /\ OwnRule = (without # "OwnRule")
  /\ OneWin = (without # "OneWin")
  /\ WaitForGrants = (without # "WaitForGrants")
  /\ AgeFromAsk = TRUE
  /\ SameHold = (without # "SameHold")
  /\ Continue = TRUE
  /\ OpenAnswers = (without # "OpenAnswers")
  /\ SameLink = (without # "SameLink")
  /\ Settled = (without # "Settled")
  /\ Untaken = (without # "Untaken")
  /\ ForgetOld = (without # "ForgetOld")
  /\ Lean = FALSE
  /\ Reports = (without # "Reports")

TabsTwo == Params({1, 2}, {1, 2}, 2, 2, "")
TabsThree == Params({1, 2, 3}, {1, 2}, 2, 2, "")
TabsThreeRound3 == Params({1, 2, 3}, {1, 2}, 3, 3, "")
TabsFour == Params({1, 2, 3, 4}, {1, 2}, 2, 2, "")

NoWait == Params({1, 2, 3}, {1, 2}, 2, 2, "Wait")
NoOwnRule == Params({1, 2, 3}, {1, 2}, 2, 2, "OwnRule")
NoOneWin == Params({1, 2, 3}, {1, 2}, 2, 2, "OneWin")
NoWaitForGrants == Params({1, 2, 3}, {1, 2}, 2, 2, "WaitForGrants")
NoSameHold == Params({1, 2, 3}, {1, 2}, 2, 2, "SameHold")
NoOpenAnswers == Params({1, 2, 3}, {1, 2}, 2, 2, "OpenAnswers")
NoSameLink == Params({1, 2, 3}, {1, 2}, 2, 2, "SameLink")
NoSettled == Params({1, 2, 3}, {1, 2}, 2, 2, "Settled")
NoUntaken == Params({1, 2, 3}, {1, 2}, 2, 2, "Untaken")
NoForgetOld == Params({1, 2, 3}, {1, 2}, 2, 2, "ForgetOld")
NoReports == Params({1, 2, 3}, {1, 2}, 2, 2, "Reports")

\* Must FAIL: shows Inv admits an acknowledged upload next to a live slot.
NothingToLose == ~(acked # {} /\ \E f \in Tabs : up[f] = "granted" /\ age[f] < grant[f].ttl)
=============================================================================
