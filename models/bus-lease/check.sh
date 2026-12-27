#!/usr/bin/env bash
# The bus lease model's checks, each against the outcome it must have. All but
# Safe3.cfg, which TLC cannot finish (see the README).
#
#   TLA2TOOLS=/path/to/tla2tools.jar APALACHE=/path/to/apalache-mc ./check.sh
#
# Add FULL=1 for TLC's search of Safe.cfg (a few minutes; the induction
# covers it) and of Pointer.cfg (the README says how long).
set -uo pipefail
cd "$(dirname "$0")"

: "${TLA2TOOLS:?set TLA2TOOLS to tla2tools.jar}"
: "${APALACHE:?set APALACHE to the apalache-mc script}"

out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
failures=0

# expect <pass|fail> <name> <command...>
expect() {
  local want=$1 name=$2
  shift 2
  local start=$SECONDS
  "$@" >"$out/$name.log" 2>&1
  local code=$?
  local got=pass
  # 12 is a violated invariant for both tools and 13 a violated temporal
  # property for TLC; anything else is a broken run.
  if [ $code -eq 12 ] || [ $code -eq 13 ]; then got=fail
  elif [ $code -ne 0 ]; then got=error; fi
  if [ "$got" = "$want" ]; then
    printf 'ok    %-28s %s as expected (%ss)\n' "$name" "$got" $((SECONDS - start))
  else
    printf 'FAIL  %-28s wanted %s, got %s\n' "$name" "$want" "$got"
    tail -30 "$out/$name.log"
    failures=$((failures + 1))
  fi
}

# tlc <config> [module]
tlc() { java -XX:+UseParallelGC -cp "$TLA2TOOLS" tlc2.TLC -workers auto \
  -metadir "$out/tlc-$1" -config "$1.cfg" "${2:-BusLease}.tla"; }

# One step from any state satisfying Inv, under the constants `$1`.
induct() { "$APALACHE" check --out-dir="$out/apa" --cinit="$1" --init=IndInit \
  --next=Next --inv="${2:-Inv}" --length=1 ApaInd.tla; }

# Breadth-first search of the reachable states, as in the README's table:
# each variant that drops a rule has a real counterexample.
if [ "${FULL:-}" = 1 ]; then expect pass Safe tlc Safe; fi
expect fail Reachable tlc Reachable
expect fail ShortWait tlc ShortWait
expect fail NoRoundMatch tlc NoRoundMatch
expect fail NoContactReset tlc NoContactReset
expect fail ShortWait3 tlc ShortWait3
expect fail DriftShort tlc DriftShort
expect fail NoAckCheck tlc NoAckCheck

# The state pointer on Swarm (LanePointer.tla): the entry the next holder
# resumes from accounts for every acknowledged upload.
if [ "${FULL:-}" = 1 ]; then expect pass Pointer tlc Pointer LanePointer; fi
expect fail PointerReachable tlc PointerReachable LanePointer
expect fail PointerNoFreeSeq tlc PointerNoFreeSeq LanePointer
expect fail PointerLongLag tlc PointerLongLag LanePointer
expect fail PointerNoRoomKnows tlc PointerNoRoomKnows LanePointer
if [ "${FULL:-}" = 1 ]; then expect pass PointerRoomKnows tlc PointerRoomKnows LanePointer; fi
expect fail PointerSkew tlc PointerSkew LanePointer

# The pointer's bookkeeping, by induction (ApaPointer.tla): what devices name,
# hear and resume from is on Swarm, and so is every acknowledged entry.
pointer() { "$APALACHE" check --out-dir="$out/apa" --no-deadlock --cinit=PTwo \
  --init="$1" --next=PNext --inv="$2" --length="$3" ApaPointer.tla; }
expect pass pointer-base-case pointer PInit0 PInv 0
expect pass pointer-induction pointer PIndInit PInv 1
expect fail pointer-non-vacuous pointer PIndInit NothingAcked 1

# The handover that reads nothing, by induction (ApaHandover.tla), for two
# devices: the invariant holds at the start and is kept by every step from a
# state where ResumeCoversAcked holds, it implies that the entry such a
# claimant resumes from accounts for every acknowledged upload, a resume that
# skips the read keeps ResumeCoversAcked, and such a claimant exists.
handover() { "$APALACHE" check --out-dir="$out/apa" --no-deadlock --cinit="$1" \
  --init="$2" --next="$3" --inv="$4" --length="$5" ApaHandover.tla; }
for c in HTwo HTwoDrift; do
  expect pass "handover-base-case-$c" handover $c PInit0 PNext HInv 0
  expect pass "handover-induction-$c" handover $c HIndInit PNext HInv 1
  expect pass "handover-goal-$c" handover $c HIndInit PNext SkipCovers 0
  expect pass "handover-skip-$c" handover $c HIndInit SkipNext ResumeCoversAcked 1
  expect fail "handover-non-vacuous-$c" handover $c HIndInit PNext NobodySkips 0
done
# Not for three devices: a third one's acknowledgment breaks the invariant.
expect fail handover-three-devices handover HThree HIndInit AckNext Covered 1

# Liveness (BusLeaseLive.tla): a lane somebody keeps asking for is taken.
expect pass Live tlc Live BusLeaseLive
expect fail LiveWeak tlc LiveWeak BusLeaseLive

# The room on a Bee pub-sub broker (BusLeasePubSub.tla): a device is removed
# by another one, and a claimant that removes a stopped peer gets the lane.
if [ "${FULL:-}" = 1 ]; then expect pass PubSub tlc PubSub BusLeasePubSub; fi
expect pass PubSubLive tlc PubSubLive BusLeasePubSub
expect fail PubSubLiveNoEvict tlc PubSubLiveNoEvict BusLeasePubSub

# One tab per browser leads (LeaderTabs.tla): the design, and each variant that
# drops one of its rules.
expect pass Tabs tlc Tabs LeaderTabs
expect pass TabsThree tlc TabsThree LeaderTabs
if [ "${FULL:-}" = 1 ]; then expect pass TabsTwoLanes tlc TabsTwoLanes LeaderTabs; fi
expect pass TabsTwoDevices tlc TabsTwoDevices LeaderTabs
expect fail TabsReachable tlc TabsReachable LeaderTabs
expect fail TabsNoOwnRule tlc TabsNoOwnRule LeaderTabs
expect fail TabsTwoWins tlc TabsTwoWins LeaderTabs
expect fail TabsNoWaitForGrants tlc TabsNoWaitForGrants LeaderTabs
expect fail TabsAgeFromReceipt tlc TabsAgeFromReceipt LeaderTabs
expect fail TabsAnyHold tlc TabsAnyHold LeaderTabs

# A new leader takes over the uploads of the one before it (TabsTakeover.tla).
if [ "${FULL:-}" = 1 ]; then expect pass TabsTakeover tlc TabsTakeover TabsTakeover; fi
for c in Reachable NoReport NoOpenAnswers NoSameLink NoSettled NoUntaken NoForgetOld; do
  expect fail "TabsTakeover$c" tlc "TabsTakeover$c" TabsTakeover
done

# The same by induction (ApaTabs.tla), for runs of any length.
tabs() { "$APALACHE" check --out-dir="$out/apa" --no-deadlock --cinit="$1" \
  --init="$2" --next=Next --inv="$3" --length="$4" ApaTabs.tla; }
for c in TabsTwo TabsThree; do
  expect pass "tabs-base-case-$c" tabs $c Init Inv 0
  expect pass "tabs-strong-enough-$c" tabs $c IndInit Goals 0
  expect pass "tabs-induction-$c" tabs $c IndInit Inv 1
  expect fail "tabs-non-vacuous-$c" tabs $c IndInit NothingToLose 0
done
if [ "${FULL:-}" = 1 ]; then
  for c in TabsFour TabsThreeRound3; do
    expect pass "tabs-base-case-$c" tabs $c Init Inv 0
    expect pass "tabs-strong-enough-$c" tabs $c IndInit Goals 0
    expect pass "tabs-induction-$c" tabs $c IndInit Inv 1
  done
fi
for rule in Wait OwnRule OneWin WaitForGrants SameHold OpenAnswers SameLink Settled Untaken ForgetOld Reports; do
  expect fail "tabs-induction-No$rule" tabs "No$rule" IndInit Inv 1
done

# Does Inv imply the goals (Exclusion, AckedExclusive) under `$1`?
goals() { "$APALACHE" check --out-dir="$out/apa" --cinit="$1" --init=IndInit \
  --inv=Goals --length=0 ApaInd.tla; }

# Induction, for each device count, round bound and drift: Init satisfies
# Inv, Inv implies the goals, Next keeps Inv, and Inv admits a holder and an
# acknowledged write (so neither goal is vacuous).
for c in Two TwoRound4 Three Four TwoDrift ThreeDrift FourDrift; do
  expect pass "base-case-$c" "$APALACHE" check --out-dir="$out/apa" --cinit=$c \
    --init=Init --inv=Inv --length=0 ApaInd.tla
  expect pass "strong-enough-$c" goals $c
  expect pass "induction-$c" induct $c
  expect fail "non-vacuous-$c" induct $c NobodyPotent
  expect fail "non-vacuous-ack-$c" induct $c NobodyAcks
done
expect fail induction-ShortWait induct ShortWait
expect fail induction-ShortWaitDrift induct ShortWaitDrift
expect fail strong-enough-NoAckCheck goals NoAckCheck
expect fail induction-NoRoundMatch induct NoRoundMatch
expect fail induction-NoContactReset induct NoContactReset
expect fail induction-NoSessionAge induct NoSessionAge

if [ $failures -gt 0 ]; then
  echo "$failures check(s) did not have the expected outcome"
  exit 1
fi
