---------------------------- MODULE TabsTakeover ----------------------------
(* From the moment a tab has stamped on its leader's slot: searched from there
   the whole takeover is in reach. Tab 1 leads, tab 2 uploads, tab 3 is another
   device, which may have a claim open that tab 2 answered before tab 1 had
   the lane. Or the server has dropped tab 2 and it is about to come back. *)
EXTENDS LeaderTabs
StartInit ==
  /\ cut \in {{}, {2}}
  /\ lead = Tabs
  /\ lock = [d \in {1, 2} |-> IF d = 1 THEN 1 ELSE 3]
  /\ \E waiting \in BOOLEAN :
     /\ mode = [t \in Tabs |-> IF t = 1 THEN "holding" ELSE IF t = 3 /\ waiting THEN "claiming" ELSE "idle"]
     /\ wants = [t \in Tabs |-> IF t = 3 /\ waiting THEN {1} ELSE {}]
     /\ round = [t \in Tabs |-> IF t = 1 \/ (t = 3 /\ waiting) THEN 1 ELSE 0]
     /\ acks = [t \in Tabs |-> IF t = 3 /\ waiting /\ cut = {} THEN {<<2, 1>>} ELSE {}]
     /\ msgs = IF waiting THEN {[type |-> "claim", from |-> 3, to |-> 1, l |-> 1, r |-> 1]} ELSE {}
     /\ told = [t \in Tabs |-> IF t = 2 /\ waiting /\ cut = {} /\ OpenAnswers THEN {<<1, 3, 1>>} ELSE {}]
  /\ lane = [t \in Tabs |-> IF t = 1 THEN {1} ELSE {}]
  /\ since = [t \in Tabs |-> IF t \in cut THEN Wait ELSE 0]
  /\ counter = [t \in Tabs |-> IF t = 1 THEN 1 ELSE 0]
  /\ out = [t \in Tabs |-> IF t = 1 THEN TStop ELSE 0]
  /\ published = [l \in Lanes |-> 0]
  /\ up = [t \in Tabs |-> IF t = 2 THEN "stamped" ELSE "none"]
  /\ grant = [t \in Tabs |-> IF t = 2 THEN [by |-> 1, r |-> 1, l |-> 1, s |-> 1, ttl |-> TStop] ELSE NoGrant]
  /\ age = [t \in Tabs |-> 0]
  /\ last = [l \in Lanes |-> [s \in 1..Slots |-> IF s = 1 THEN 2 ELSE 0]]
  /\ acked = {}
  /\ damaged = FALSE
  /\ know = [t \in Tabs |-> [l \in Lanes |-> IF t \in {1, 2} THEN <<1, 1>> ELSE NoHold]]
  /\ taken = {<<1, 1, 1>>}
  /\ fresh = {}
StartSpec == StartInit /\ [][Next]_vars
=============================================================================
