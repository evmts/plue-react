/-!
Formal model of shared in-flight request coalescing, ref-counted waiter
attachment/detachment, patient-waiter isolation, post-settle detach safety,
and orphan abort tracking in:
- `packages/smithers/build/build-cli/src/internal/RemoteCacheTransport.ts`
  (`createSharedOperationGroup`)

Establishes waiter reference-count conservation, zero attached waiters when
aborted, non-abort isolation for shared operations with remaining waiters,
and post-settlement detach immunity.
-/
namespace OperationGroup

inductive EventOutcome where
  | entered
  | coalesced
  | preAborted
  | preBudgetExceeded
  | resolved
  | cancelled
  | detachedOrphan
  | settled
  | noop
  deriving DecidableEq, Repr

def outcomeRank : EventOutcome → Nat
  | .entered => 0
  | .coalesced => 1
  | .preAborted => 2
  | .preBudgetExceeded => 3
  | .resolved => 4
  | .cancelled => 5
  | .detachedOrphan => 6
  | .settled => 7
  | .noop => 8

structure State where
  hasEntry : Bool := false
  settled : Bool := false
  aborted : Bool := false
  waiters : Nat := 0
  detachedCount : Nat := 0
  totalStarted : Nat := 0
  totalCoalesced : Nat := 0
  lastOutcome : EventOutcome := .noop
  deriving DecidableEq, Repr

def initial : State := {}

inductive Action where
  | join (preAborted : Bool) (preBudgetExpired : Bool)
  | waiterDetach
  | promiseSettle
  | waiterResolve
  | drainDetached
  deriving DecidableEq, Repr

def stepJoin (s : State) (preAborted preBudgetExpired : Bool) : State :=
  if preAborted then { s with lastOutcome := .preAborted }
  else if preBudgetExpired then { s with lastOutcome := .preBudgetExceeded }
  else if !s.hasEntry then
    { s with
      hasEntry := true
      settled := false
      aborted := false
      waiters := 1
      totalStarted := s.totalStarted + 1
      lastOutcome := .entered }
  else
    { s with
      waiters := s.waiters + 1
      totalCoalesced := s.totalCoalesced + 1
      lastOutcome := .coalesced }

def stepWaiterDetach (s : State) : State :=
  if s.waiters == 0 then { s with lastOutcome := .noop }
  else
    let rem := s.waiters - 1
    if rem == 0 && s.hasEntry && !s.settled then
      { s with
        hasEntry := false
        aborted := true
        waiters := 0
        detachedCount := s.detachedCount + 1
        lastOutcome := .detachedOrphan }
    else
      { s with waiters := rem, lastOutcome := .cancelled }

def stepPromiseSettle (s : State) : State :=
  if !s.hasEntry && !s.aborted then s
  else
    { s with
      hasEntry := false
      settled := true
      detachedCount := if s.aborted then 0 else s.detachedCount
      lastOutcome := .settled }

def stepWaiterResolve (s : State) : State :=
  if !s.settled || s.waiters == 0 then { s with lastOutcome := .noop }
  else { s with waiters := s.waiters - 1, lastOutcome := .resolved }

def step (s : State) : Action → State
  | .join pa pb => stepJoin s pa pb
  | .waiterDetach => stepWaiterDetach s
  | .promiseSettle => stepPromiseSettle s
  | .waiterResolve => stepWaiterResolve s
  | .drainDetached => { s with detachedCount := 0, lastOutcome := .noop }

def run (s : State) (acts : List Action) : State :=
  acts.foldl step s

def WellFormed (s : State) : Prop :=
  (s.hasEntry = true → s.settled = false ∧ s.aborted = false ∧ s.waiters ≥ 1) ∧
  (s.aborted = true → s.hasEntry = false ∧ s.waiters = 0) ∧
  (s.settled = false → s.hasEntry = false → s.waiters = 0) ∧
  (s.totalCoalesced > 0 → s.totalStarted ≥ 1) ∧
  (s.hasEntry = true → s.totalStarted ≥ 1)

theorem initial_wellFormed : WellFormed initial := by
  simp [WellFormed, initial]

theorem step_preserves_wellFormed (s : State) (hw : WellFormed s) (a : Action) :
    WellFormed (step s a) := by
  rcases hw with ⟨hActive, hAbort, hNoEntry, hCoal, hStarted⟩
  cases a with
  | join pa pb =>
    dsimp only [step]
    unfold stepJoin
    by_cases ha : pa = true
    · simp only [ha, ↓reduceIte]
      exact ⟨hActive, hAbort, hNoEntry, hCoal, hStarted⟩
    · simp only [ha, Bool.false_eq_true, ↓reduceIte]
      by_cases hb : pb = true
      · simp only [hb, ↓reduceIte]
        exact ⟨hActive, hAbort, hNoEntry, hCoal, hStarted⟩
      · simp only [hb, Bool.false_eq_true, ↓reduceIte]
        by_cases he : s.hasEntry = true
        · simp only [he, Bool.not_true, Bool.false_eq_true, ↓reduceIte]
          have hSpec := hActive he
          have hStart := hStarted he
          have hWPos : s.waiters + 1 ≥ 1 := by omega
          refine ⟨(fun _ => ⟨hSpec.1, hSpec.2.1, hWPos⟩),
            (fun h => absurd h (by simp [hSpec.2.1])),
            (fun _ h => by cases h),
            (fun _ => hStart),
            (fun _ => hStart)⟩
        · have hne : s.hasEntry = false := by cases x : s.hasEntry <;> simp_all
          simp only [hne, Bool.not_false, ↓reduceIte]
          refine ⟨(fun _ => ⟨rfl, rfl, (by dsimp only; decide)⟩),
            (fun h => by cases h),
            (fun _ h => by cases h),
            (fun _ => (by dsimp only; omega)),
            (fun _ => (by dsimp only; omega))⟩
  | waiterDetach =>
    dsimp only [step]
    unfold stepWaiterDetach
    by_cases hw0 : s.waiters = 0
    · have hbeq : (s.waiters == 0) = true := by simp [hw0]
      simp only [hbeq, ↓reduceIte]
      exact ⟨hActive, hAbort, hNoEntry, hCoal, hStarted⟩
    · have hwPos : s.waiters ≥ 1 := Nat.pos_of_ne_zero hw0
      have hne0 : (s.waiters == 0) = false := beq_false_of_ne hw0
      simp only [hne0, Bool.false_eq_true, ↓reduceIte]
      by_cases hOrph : (s.waiters - 1 == 0 && s.hasEntry && !s.settled) = true
      · simp only [hOrph, ↓reduceIte]
        refine ⟨(fun h => by cases h), (fun _ => ⟨rfl, rfl⟩), (fun _ _ => rfl), hCoal, (fun h => by cases h)⟩
      · simp only [hOrph, Bool.false_eq_true, ↓reduceIte]
        simp only [Bool.and_eq_true, Bool.not_eq_true', beq_iff_eq, not_and] at hOrph
        refine ⟨?_, ?_, ?_, hCoal, hStarted⟩
        · intro he
          have hSpec := hActive he
          have hNeOne : s.waiters - 1 ≠ 0 := fun hz => hOrph ⟨hz, he⟩ hSpec.1
          have hRemPos : s.waiters - 1 ≥ 1 := Nat.pos_of_ne_zero hNeOne
          exact ⟨hSpec.1, hSpec.2.1, hRemPos⟩
        · intro hab
          exact absurd (hAbort hab).2 hw0
        · intro hs hne
          exact absurd (hNoEntry hs hne) hw0
  | promiseSettle =>
    dsimp only [step]
    unfold stepPromiseSettle
    by_cases hc : (!s.hasEntry && !s.aborted) = true
    · simp only [hc, ↓reduceIte]
      exact ⟨hActive, hAbort, hNoEntry, hCoal, hStarted⟩
    · simp only [hc, Bool.false_eq_true, ↓reduceIte]
      refine ⟨(fun h => by cases h), (fun hab => ⟨rfl, (hAbort hab).2⟩), (fun h => by cases h), hCoal, (fun h => by cases h)⟩
  | waiterResolve =>
    dsimp only [step]
    unfold stepWaiterResolve
    by_cases hc : (!s.settled || s.waiters == 0) = true
    · simp only [hc, ↓reduceIte]
      exact ⟨hActive, hAbort, hNoEntry, hCoal, hStarted⟩
    · simp only [hc, Bool.false_eq_true, ↓reduceIte]
      have hsTrue : s.settled = true := by
        cases x : s.settled <;> simp_all
      have hwNe : s.waiters ≠ 0 := by
        intro h
        simp [h] at hc
      have hNotEntry : s.hasEntry = false := by
        cases hh : s.hasEntry
        · rfl
        · exact absurd (hActive hh).1 (by simp [hsTrue])
      have hNotAborted : s.aborted = false := by
        cases ha : s.aborted
        · rfl
        · exact absurd (hAbort ha).2 hwNe
      refine ⟨(fun he => absurd he (by simp [hNotEntry])),
        (fun ha => absurd ha (by simp [hNotAborted])),
        (fun hs => absurd hs (by simp [hsTrue])),
        hCoal,
        (fun he => absurd he (by simp [hNotEntry]))⟩
  | drainDetached =>
    exact ⟨hActive, hAbort, hNoEntry, hCoal, hStarted⟩

theorem run_preserves_wellFormed (s : State) (hw : WellFormed s) (acts : List Action) :
    WellFormed (run s acts) := by
  induction acts generalizing s with
  | nil => exact hw
  | cons a rest ih => exact ih (step s a) (step_preserves_wellFormed s hw a)

theorem trace_wellFormed (acts : List Action) :
    WellFormed (run initial acts) :=
  run_preserves_wellFormed initial initial_wellFormed acts

theorem patient_waiter_never_aborted_by_sibling (s : State) (hw : WellFormed s)
    (he : s.hasEntry = true) (hTwo : s.waiters ≥ 2) :
    (step s .waiterDetach).aborted = false ∧
    (step s .waiterDetach).hasEntry = true ∧
    (step s .waiterDetach).waiters = s.waiters - 1 := by
  have hw0 : (s.waiters == 0) = false := beq_false_of_ne (by omega)
  have hRem : (s.waiters - 1 == 0) = false := beq_false_of_ne (by omega)
  have hSpec := hw.1 he
  dsimp only [step]
  unfold stepWaiterDetach
  dsimp only
  rw [hw0, hRem]
  simp [hSpec.2.1, he]

theorem last_waiter_abort_orphans_and_aborts (s : State) (hw : WellFormed s)
    (he : s.hasEntry = true) (hOne : s.waiters = 1) :
    (step s .waiterDetach).aborted = true ∧
    (step s .waiterDetach).hasEntry = false ∧
    (step s .waiterDetach).waiters = 0 ∧
    (step s .waiterDetach).detachedCount = s.detachedCount + 1 := by
  have hSpec := hw.1 he
  simp [step, stepWaiterDetach, hOne, he, hSpec.1]

theorem settled_detach_never_aborts (s : State) (hs : s.settled = true) (hna : s.aborted = false) :
    (step s .waiterDetach).aborted = false := by
  unfold step stepWaiterDetach
  by_cases hw0 : (s.waiters == 0) = true
  · simp [hw0, hna]
  · simp [hw0, hs, hna]

theorem pre_aborted_or_expired_never_starts (s : State) :
    (step s (.join true false)).hasEntry = s.hasEntry ∧
    (step s (.join true false)).waiters = s.waiters ∧
    (step s (.join false true)).hasEntry = s.hasEntry ∧
    (step s (.join false true)).waiters = s.waiters := by
  simp [step, stepJoin]

def observe (s : State) : List Int :=
  [ if s.hasEntry then 1 else 0
  , if s.settled then 1 else 0
  , if s.aborted then 1 else 0
  , Int.ofNat s.waiters
  , Int.ofNat s.detachedCount
  , Int.ofNat s.totalStarted
  , Int.ofNat s.totalCoalesced
  , outcomeRank s.lastOutcome
  ]

def runObserved (acts : List Action) : List Int :=
  (acts.foldl (fun (acc : State × List Int) a =>
    let next := step acc.1 a
    (next, acc.2 ++ observe next)) (initial, [])).2

def traceCoalesceAndPatientWaiter : List Action :=
  [ .join false true
  , .join true false
  , .join false false
  , .join false false
  , .waiterDetach
  , .promiseSettle
  , .waiterDetach
  , .waiterResolve
  ]

def traceLastWaiterOrphanAbortAndRejoin : List Action :=
  [ .join false false
  , .join false false
  , .waiterDetach
  , .waiterDetach
  , .join false false
  , .promiseSettle
  , .waiterResolve
  , .drainDetached
  ]

def vectors : List Int :=
  runObserved traceCoalesceAndPatientWaiter ++
  runObserved traceLastWaiterOrphanAbortAndRejoin

theorem promise_settle_idempotent (s : State) :
    step (step s .promiseSettle) .promiseSettle = step s .promiseSettle := by
  cases he : s.hasEntry <;> cases ha : s.aborted <;>
    simp [step, stepPromiseSettle, he, ha]

end OperationGroup
