/-!
Formal model of the RemoteStore circuit breaker, read/write credential separation,
`findMissing` consecutive-timeout latching, and `hydrate` sibling cancellation in:
- `packages/smithers/build/build-cli/src/internal/RemoteCacheCircuit.ts`
- `packages/smithers/build/build-cli/src/Cache.ts` (`RemoteStore`)

Verifies irreversible circuit-breaker latching, read preservation on write 401/403
denial, 412/409/429/404 non-degradation, bounded findMissing timeouts, bounded
single-emission warnings, and unconditional hydrate sibling cancellation under degrade.
-/
namespace RemoteCircuit

def findMissingTimeoutLimit : Nat := 3

inductive Outcome where
  | ok
  | skippedMissing
  | degradedSkip
  | deniedSkip
  | leaseLost
  | busy
  | conflict
  | slowSkip
  deriving DecidableEq, Repr

inductive PutStatus where
  | ok200
  | conflict409
  | precondition412
  | denied401
  | denied403
  | busy429
  | error5xx
  deriving DecidableEq, Repr

structure State where
  splitCreds : Bool := false
  hasWriteTok : Bool := true
  degraded : Bool := false
  publishDenied : Bool := false
  findMissingTimeouts : Nat := 0
  hydrating : Bool := false
  siblingActive : Nat := 0
  siblingAborted : Bool := false
  degradeWarnings : Nat := 0
  deniedWarnings : Nat := 0
  busyWarnings : Nat := 0
  slowWarnings : Nat := 0
  conflictWarnings : Nat := 0
  lastOutcome : Outcome := .ok
  deriving DecidableEq, Repr

def initial : State := {}

def initialWithCreds (splitCreds hasWriteTok : Bool) : State :=
  { initial with splitCreds := splitCreds, hasWriteTok := hasWriteTok }

def canRead (s : State) : Bool := !s.degraded

def canPublish (s : State) : Bool := !s.degraded && !s.publishDenied

def outcomeRank : Outcome → Nat
  | .ok => 0
  | .skippedMissing => 1
  | .degradedSkip => 2
  | .deniedSkip => 3
  | .leaseLost => 4
  | .busy => 5
  | .conflict => 6
  | .slowSkip => 7

inductive Action where
  | configureCreds (splitCreds hasWriteTok : Bool)
  | getMetadataOk
  | getMetadataMiss
  | getMetadataBusy
  | getMetadataError
  | beginHydrate (siblings : Nat)
  | downloadOk
  | downloadMiss
  | downloadBusy
  | downloadDegrade
  | endHydrate
  | findMissingOk
  | findMissingTimeout
  | findMissingBusy
  | findMissingDenied
  | findMissingError
  | blobUploadOk
  | blobUploadBusy
  | blobUploadDenied
  | blobUploadError
  | putEntry (status : PutStatus) (withCobuildLease : Bool)
  deriving DecidableEq, Repr

def markDegrade (s : State) : State :=
  if s.degraded then { s with lastOutcome := .degradedSkip }
  else { s with degraded := true, degradeWarnings := 1, lastOutcome := .degradedSkip }

def markDenied (s : State) : State :=
  if s.publishDenied then { s with lastOutcome := .deniedSkip }
  else { s with publishDenied := true, deniedWarnings := 1, lastOutcome := .deniedSkip }

def markBusy (s : State) : State :=
  { s with busyWarnings := 1, lastOutcome := .busy }

def markSlow (s : State) : State :=
  { s with slowWarnings := 1, lastOutcome := .slowSkip }

def markConflict (s : State) : State :=
  { s with conflictWarnings := 1, lastOutcome := .conflict }

def abortHydrateSiblings (s : State) : State :=
  if s.hydrating then { s with siblingActive := 0, siblingAborted := true } else s

def step (s : State) : Action → State
  | .configureCreds split hasTok =>
    { s with splitCreds := split, hasWriteTok := hasTok, lastOutcome := .ok }
  | .getMetadataOk =>
    if s.degraded then { s with lastOutcome := .degradedSkip }
    else { s with lastOutcome := .ok }
  | .getMetadataMiss =>
    if s.degraded then { s with lastOutcome := .degradedSkip }
    else { s with lastOutcome := .skippedMissing }
  | .getMetadataBusy =>
    if s.degraded then { s with lastOutcome := .degradedSkip }
    else markBusy s
  | .getMetadataError =>
    if s.degraded then { s with lastOutcome := .degradedSkip }
    else markDegrade s
  | .beginHydrate siblings =>
    if s.degraded then { s with lastOutcome := .degradedSkip }
    else if s.hydrating then s
    else { s with hydrating := true, siblingActive := siblings, siblingAborted := false, lastOutcome := .ok }
  | .downloadOk =>
    if !s.hydrating then
      if s.degraded then { s with lastOutcome := .degradedSkip } else s
    else
      { s with
        siblingActive := if s.siblingActive == 0 then 0 else s.siblingActive - 1
        lastOutcome := .ok }
  | .downloadMiss =>
    if !s.hydrating then
      if s.degraded then { s with lastOutcome := .degradedSkip } else { s with lastOutcome := .skippedMissing }
    else
      abortHydrateSiblings { s with lastOutcome := .skippedMissing }
  | .downloadBusy =>
    if !s.hydrating then
      if s.degraded then { s with lastOutcome := .degradedSkip } else markBusy s
    else
      abortHydrateSiblings (markBusy s)
  | .downloadDegrade =>
    if !s.hydrating then markDegrade s
    else abortHydrateSiblings (markDegrade s)
  | .endHydrate =>
    { s with hydrating := false, siblingActive := 0 }
  | .findMissingOk =>
    if s.degraded then { s with lastOutcome := .degradedSkip }
    else if s.publishDenied then { s with lastOutcome := .deniedSkip }
    else if s.splitCreds && !s.hasWriteTok then { s with lastOutcome := .deniedSkip }
    else { s with findMissingTimeouts := 0, lastOutcome := .ok }
  | .findMissingTimeout =>
    if s.degraded then { s with lastOutcome := .degradedSkip }
    else if s.publishDenied then { s with lastOutcome := .deniedSkip }
    else if s.splitCreds && !s.hasWriteTok then { s with lastOutcome := .deniedSkip }
    else
      let next := s.findMissingTimeouts + 1
      if next >= findMissingTimeoutLimit then
        markDegrade { s with findMissingTimeouts := next }
      else
        markSlow { s with findMissingTimeouts := next }
  | .findMissingBusy =>
    if s.degraded then { s with lastOutcome := .degradedSkip }
    else if s.publishDenied then { s with lastOutcome := .deniedSkip }
    else if s.splitCreds && !s.hasWriteTok then { s with lastOutcome := .deniedSkip }
    else markBusy s
  | .findMissingDenied =>
    if s.degraded then { s with lastOutcome := .degradedSkip }
    else if s.publishDenied then { s with lastOutcome := .deniedSkip }
    else if s.splitCreds && !s.hasWriteTok then { s with lastOutcome := .deniedSkip }
    else markDenied s
  | .findMissingError =>
    if s.degraded then { s with lastOutcome := .degradedSkip }
    else if s.publishDenied then { s with lastOutcome := .deniedSkip }
    else if s.splitCreds && !s.hasWriteTok then { s with lastOutcome := .deniedSkip }
    else markDegrade s
  | .blobUploadOk =>
    if s.degraded then { s with lastOutcome := .degradedSkip }
    else if s.publishDenied then { s with lastOutcome := .deniedSkip }
    else if s.splitCreds && !s.hasWriteTok then { s with lastOutcome := .deniedSkip }
    else { s with lastOutcome := .ok }
  | .blobUploadBusy =>
    if s.degraded then { s with lastOutcome := .degradedSkip }
    else if s.publishDenied then { s with lastOutcome := .deniedSkip }
    else if s.splitCreds && !s.hasWriteTok then { s with lastOutcome := .deniedSkip }
    else markBusy s
  | .blobUploadDenied =>
    if s.degraded then { s with lastOutcome := .degradedSkip }
    else if s.publishDenied then { s with lastOutcome := .deniedSkip }
    else if s.splitCreds && !s.hasWriteTok then { s with lastOutcome := .deniedSkip }
    else markDenied s
  | .blobUploadError =>
    if s.degraded then { s with lastOutcome := .degradedSkip }
    else if s.publishDenied then { s with lastOutcome := .deniedSkip }
    else if s.splitCreds && !s.hasWriteTok then { s with lastOutcome := .deniedSkip }
    else markDegrade s
  | .putEntry status withCobuildLease =>
    if s.degraded then { s with lastOutcome := .degradedSkip }
    else if s.publishDenied then { s with lastOutcome := .deniedSkip }
    else if s.splitCreds && !s.hasWriteTok then { s with lastOutcome := .deniedSkip }
    else
      match status with
      | .ok200 => { s with lastOutcome := .ok }
      | .precondition412 =>
        if withCobuildLease then { s with lastOutcome := .leaseLost } else markDegrade s
      | .conflict409 => markConflict s
      | .denied401 => markDenied s
      | .denied403 => markDenied s
      | .busy429 => markBusy s
      | .error5xx => markDegrade s

def run (s : State) (acts : List Action) : State :=
  acts.foldl step s

def WellFormed (s : State) : Prop :=
  (s.degraded = false → s.findMissingTimeouts < findMissingTimeoutLimit) ∧
  (s.hydrating = false → s.siblingActive = 0) ∧
  (s.degradeWarnings ≤ 1) ∧
  (s.degraded = true ↔ s.degradeWarnings = 1) ∧
  (s.deniedWarnings ≤ 1) ∧
  (s.publishDenied = true ↔ s.deniedWarnings = 1) ∧
  (s.busyWarnings ≤ 1) ∧
  (s.slowWarnings ≤ 1) ∧
  (s.conflictWarnings ≤ 1)

theorem initial_wellFormed : WellFormed initial := by
  simp [WellFormed, initial, findMissingTimeoutLimit]

theorem markDegrade_wellFormed (s : State) (hw : WellFormed s) :
    WellFormed (markDegrade s) := by
  rcases hw with ⟨hFmt, hHyd, hDw, hD, hPn, hP, hB, hS, hC⟩
  unfold markDegrade
  by_cases hd : s.degraded = true
  · rw [if_pos hd]
    exact ⟨hFmt, hHyd, hDw, hD, hPn, hP, hB, hS, hC⟩
  · rw [if_neg hd]
    exact ⟨(fun h => by cases h), hHyd, (by dsimp only; decide), (by simp), hPn, hP, hB, hS, hC⟩

theorem markDenied_wellFormed (s : State) (hw : WellFormed s) :
    WellFormed (markDenied s) := by
  rcases hw with ⟨hFmt, hHyd, hDw, hD, hPn, hP, hB, hS, hC⟩
  unfold markDenied
  by_cases hp : s.publishDenied = true
  · rw [if_pos hp]
    exact ⟨hFmt, hHyd, hDw, hD, hPn, hP, hB, hS, hC⟩
  · rw [if_neg hp]
    exact ⟨hFmt, hHyd, hDw, hD, (by dsimp only; decide), (by simp), hB, hS, hC⟩

theorem markBusy_wellFormed (s : State) (hw : WellFormed s) :
    WellFormed (markBusy s) := by
  rcases hw with ⟨hFmt, hHyd, hDw, hD, hPn, hP, _, hS, hC⟩
  exact ⟨hFmt, hHyd, hDw, hD, hPn, hP, (by dsimp only [markBusy]; decide), hS, hC⟩

theorem markConflict_wellFormed (s : State) (hw : WellFormed s) :
    WellFormed (markConflict s) := by
  rcases hw with ⟨hFmt, hHyd, hDw, hD, hPn, hP, hB, hS, _⟩
  exact ⟨hFmt, hHyd, hDw, hD, hPn, hP, hB, hS, (by dsimp only [markConflict]; decide)⟩

theorem abortHydrateSiblings_wellFormed (s : State) (hw : WellFormed s) :
    WellFormed (abortHydrateSiblings s) := by
  rcases hw with ⟨hFmt, hHyd, hDw, hD, hPn, hP, hB, hS, hC⟩
  unfold abortHydrateSiblings
  by_cases hh : s.hydrating = true
  · rw [if_pos hh]
    exact ⟨hFmt, (fun _ => rfl), hDw, hD, hPn, hP, hB, hS, hC⟩
  · rw [if_neg hh]
    exact ⟨hFmt, hHyd, hDw, hD, hPn, hP, hB, hS, hC⟩

theorem step_preserves_wellFormed (s : State) (hw : WellFormed s) (a : Action) :
    WellFormed (step s a) := by
  have hCopy := hw
  rcases hw with ⟨hFmt, hHyd, hDw, hD, hPn, hP, hB, hS, hC⟩
  cases a with
  | configureCreds _ _ => exact hCopy
  | getMetadataOk =>
    dsimp only [step]
    by_cases hd : s.degraded = true
    · rw [if_pos hd]; exact hCopy
    · rw [if_neg hd]; exact hCopy
  | getMetadataMiss =>
    dsimp only [step]
    by_cases hd : s.degraded = true
    · rw [if_pos hd]; exact hCopy
    · rw [if_neg hd]; exact hCopy
  | getMetadataBusy =>
    dsimp only [step]
    by_cases hd : s.degraded = true
    · rw [if_pos hd]; exact hCopy
    · rw [if_neg hd]; exact markBusy_wellFormed s hCopy
  | getMetadataError =>
    dsimp only [step]
    by_cases hd : s.degraded = true
    · rw [if_pos hd]; exact hCopy
    · rw [if_neg hd]; exact markDegrade_wellFormed s hCopy
  | beginHydrate siblings =>
    dsimp only [step]
    by_cases hd : s.degraded = true
    · rw [if_pos hd]; exact hCopy
    · rw [if_neg hd]
      by_cases hh : s.hydrating = true
      · rw [if_pos hh]; exact hCopy
      · rw [if_neg hh]
        exact ⟨hFmt, (fun h => by cases h), hDw, hD, hPn, hP, hB, hS, hC⟩
  | downloadOk =>
    dsimp only [step]
    by_cases hh : s.hydrating = true
    · have hnh : (!s.hydrating) = false := by simp [hh]
      rw [if_neg (by simp [hnh])]
      exact ⟨hFmt, (fun h => absurd h (by simp [hh])), hDw, hD, hPn, hP, hB, hS, hC⟩
    · have hnh : (!s.hydrating) = true := by cases x : s.hydrating <;> simp_all
      rw [if_pos hnh]
      by_cases hd : s.degraded = true
      · rw [if_pos hd]; exact hCopy
      · rw [if_neg hd]; exact hCopy
  | downloadMiss =>
    dsimp only [step]
    by_cases hh : s.hydrating = true
    · have hnh : (!s.hydrating) = false := by simp [hh]
      rw [if_neg (by simp [hnh])]
      exact abortHydrateSiblings_wellFormed { s with lastOutcome := .skippedMissing } hCopy
    · have hnh : (!s.hydrating) = true := by cases x : s.hydrating <;> simp_all
      rw [if_pos hnh]
      by_cases hd : s.degraded = true
      · rw [if_pos hd]; exact hCopy
      · rw [if_neg hd]; exact hCopy
  | downloadBusy =>
    dsimp only [step]
    by_cases hh : s.hydrating = true
    · have hnh : (!s.hydrating) = false := by simp [hh]
      rw [if_neg (by simp [hnh])]
      exact abortHydrateSiblings_wellFormed (markBusy s) (markBusy_wellFormed s hCopy)
    · have hnh : (!s.hydrating) = true := by cases x : s.hydrating <;> simp_all
      rw [if_pos hnh]
      by_cases hd : s.degraded = true
      · rw [if_pos hd]; exact hCopy
      · rw [if_neg hd]; exact markBusy_wellFormed s hCopy
  | downloadDegrade =>
    dsimp only [step]
    by_cases hh : s.hydrating = true
    · have hnh : (!s.hydrating) = false := by simp [hh]
      rw [if_neg (by simp [hnh])]
      exact abortHydrateSiblings_wellFormed (markDegrade s) (markDegrade_wellFormed s hCopy)
    · have hnh : (!s.hydrating) = true := by cases x : s.hydrating <;> simp_all
      rw [if_pos hnh]
      exact markDegrade_wellFormed s hCopy
  | endHydrate =>
    exact ⟨hFmt, (fun _ => rfl), hDw, hD, hPn, hP, hB, hS, hC⟩
  | findMissingOk =>
    dsimp only [step]
    by_cases hd : s.degraded = true
    · rw [if_pos hd]; exact hCopy
    · rw [if_neg hd]
      by_cases hp : s.publishDenied = true
      · rw [if_pos hp]; exact hCopy
      · rw [if_neg hp]
        by_cases hc : (s.splitCreds && !s.hasWriteTok) = true
        · rw [if_pos hc]; exact hCopy
        · rw [if_neg hc]
          exact ⟨(fun _ => (by dsimp only [findMissingTimeoutLimit]; decide)), hHyd, hDw, hD, hPn, hP, hB, hS, hC⟩
  | findMissingTimeout =>
    dsimp only [step]
    by_cases hd : s.degraded = true
    · rw [if_pos hd]; exact hCopy
    · rw [if_neg hd]
      by_cases hp : s.publishDenied = true
      · rw [if_pos hp]; exact hCopy
      · rw [if_neg hp]
        by_cases hc : (s.splitCreds && !s.hasWriteTok) = true
        · rw [if_pos hc]; exact hCopy
        · rw [if_neg hc]
          by_cases hlim : s.findMissingTimeouts + 1 ≥ findMissingTimeoutLimit
          · rw [if_pos hlim]
            unfold markDegrade
            rw [if_neg hd]
            exact ⟨(fun h => by cases h), hHyd, (by dsimp only; decide), (by simp), hPn, hP, hB, hS, hC⟩
          · rw [if_neg hlim]
            unfold markSlow
            exact ⟨(fun _ => (by dsimp only; omega)), hHyd, hDw, hD, hPn, hP, hB, (by dsimp only; decide), hC⟩
  | findMissingBusy =>
    dsimp only [step]
    by_cases hd : s.degraded = true
    · rw [if_pos hd]; exact hCopy
    · rw [if_neg hd]
      by_cases hp : s.publishDenied = true
      · rw [if_pos hp]; exact hCopy
      · rw [if_neg hp]
        by_cases hc : (s.splitCreds && !s.hasWriteTok) = true
        · rw [if_pos hc]; exact hCopy
        · rw [if_neg hc]; exact markBusy_wellFormed s hCopy
  | findMissingDenied =>
    dsimp only [step]
    by_cases hd : s.degraded = true
    · rw [if_pos hd]; exact hCopy
    · rw [if_neg hd]
      by_cases hp : s.publishDenied = true
      · rw [if_pos hp]; exact hCopy
      · rw [if_neg hp]
        by_cases hc : (s.splitCreds && !s.hasWriteTok) = true
        · rw [if_pos hc]; exact hCopy
        · rw [if_neg hc]; exact markDenied_wellFormed s hCopy
  | findMissingError =>
    dsimp only [step]
    by_cases hd : s.degraded = true
    · rw [if_pos hd]; exact hCopy
    · rw [if_neg hd]
      by_cases hp : s.publishDenied = true
      · rw [if_pos hp]; exact hCopy
      · rw [if_neg hp]
        by_cases hc : (s.splitCreds && !s.hasWriteTok) = true
        · rw [if_pos hc]; exact hCopy
        · rw [if_neg hc]; exact markDegrade_wellFormed s hCopy
  | blobUploadOk =>
    dsimp only [step]
    by_cases hd : s.degraded = true
    · rw [if_pos hd]; exact hCopy
    · rw [if_neg hd]
      by_cases hp : s.publishDenied = true
      · rw [if_pos hp]; exact hCopy
      · rw [if_neg hp]
        by_cases hc : (s.splitCreds && !s.hasWriteTok) = true
        · rw [if_pos hc]; exact hCopy
        · rw [if_neg hc]; exact hCopy
  | blobUploadBusy =>
    dsimp only [step]
    by_cases hd : s.degraded = true
    · rw [if_pos hd]; exact hCopy
    · rw [if_neg hd]
      by_cases hp : s.publishDenied = true
      · rw [if_pos hp]; exact hCopy
      · rw [if_neg hp]
        by_cases hc : (s.splitCreds && !s.hasWriteTok) = true
        · rw [if_pos hc]; exact hCopy
        · rw [if_neg hc]; exact markBusy_wellFormed s hCopy
  | blobUploadDenied =>
    dsimp only [step]
    by_cases hd : s.degraded = true
    · rw [if_pos hd]; exact hCopy
    · rw [if_neg hd]
      by_cases hp : s.publishDenied = true
      · rw [if_pos hp]; exact hCopy
      · rw [if_neg hp]
        by_cases hc : (s.splitCreds && !s.hasWriteTok) = true
        · rw [if_pos hc]; exact hCopy
        · rw [if_neg hc]; exact markDenied_wellFormed s hCopy
  | blobUploadError =>
    dsimp only [step]
    by_cases hd : s.degraded = true
    · rw [if_pos hd]; exact hCopy
    · rw [if_neg hd]
      by_cases hp : s.publishDenied = true
      · rw [if_pos hp]; exact hCopy
      · rw [if_neg hp]
        by_cases hc : (s.splitCreds && !s.hasWriteTok) = true
        · rw [if_pos hc]; exact hCopy
        · rw [if_neg hc]; exact markDegrade_wellFormed s hCopy
  | putEntry status withCobuild =>
    dsimp only [step]
    by_cases hd : s.degraded = true
    · rw [if_pos hd]; exact hCopy
    · rw [if_neg hd]
      by_cases hp : s.publishDenied = true
      · rw [if_pos hp]; exact hCopy
      · rw [if_neg hp]
        by_cases hc : (s.splitCreds && !s.hasWriteTok) = true
        · rw [if_pos hc]; exact hCopy
        · rw [if_neg hc]
          cases status with
          | ok200 => exact hCopy
          | precondition412 =>
            cases withCobuild
            · simp only [Bool.false_eq_true, ↓reduceIte]; exact markDegrade_wellFormed s hCopy
            · exact hCopy
          | conflict409 => exact markConflict_wellFormed s hCopy
          | denied401 => exact markDenied_wellFormed s hCopy
          | denied403 => exact markDenied_wellFormed s hCopy
          | busy429 => exact markBusy_wellFormed s hCopy
          | error5xx => exact markDegrade_wellFormed s hCopy

theorem run_preserves_wellFormed (s : State) (hw : WellFormed s) (acts : List Action) :
    WellFormed (run s acts) := by
  induction acts generalizing s with
  | nil => exact hw
  | cons a rest ih => exact ih (step s a) (step_preserves_wellFormed s hw a)

theorem trace_wellFormed (acts : List Action) :
    WellFormed (run initial acts) :=
  run_preserves_wellFormed initial initial_wellFormed acts

theorem degraded_irreversible (s : State) (hd : s.degraded = true) (a : Action) :
    (step s a).degraded = true ∧
    canRead (step s a) = false ∧
    canPublish (step s a) = false := by
  have h1 : (step s a).degraded = true := by
    cases a with
    | configureCreds _ _ => exact hd
    | endHydrate => exact hd
    | beginHydrate _ => simp [step, hd]
    | downloadOk =>
      dsimp only [step]
      by_cases hh : s.hydrating = true <;> simp [hh, hd]
    | downloadMiss =>
      dsimp only [step]
      by_cases hh : s.hydrating = true <;> simp [hh, abortHydrateSiblings, hd]
    | downloadBusy =>
      dsimp only [step]
      by_cases hh : s.hydrating = true <;> simp [hh, abortHydrateSiblings, markBusy, hd]
    | downloadDegrade =>
      dsimp only [step]
      by_cases hh : s.hydrating = true <;> simp [hh, abortHydrateSiblings, markDegrade, hd]
    | _ => simp [step, hd]
  exact ⟨h1, by simp [canRead, h1], by simp [canPublish, h1]⟩

theorem publishDenied_irreversible (s : State) (hp : s.publishDenied = true) (a : Action) :
    (step s a).publishDenied = true ∧ canPublish (step s a) = false := by
  have h1 : (step s a).publishDenied = true := by
    cases a with
    | configureCreds _ _ => exact hp
    | endHydrate => exact hp
    | getMetadataOk =>
      dsimp only [step]
      by_cases hd : s.degraded = true <;> simp [hd, hp]
    | getMetadataMiss =>
      dsimp only [step]
      by_cases hd : s.degraded = true <;> simp [hd, hp]
    | getMetadataBusy =>
      dsimp only [step]
      by_cases hd : s.degraded = true <;> simp [hd, markBusy, hp]
    | getMetadataError =>
      dsimp only [step]
      by_cases hd : s.degraded = true <;> simp [hd, markDegrade, hp]
    | beginHydrate _ =>
      dsimp only [step]
      by_cases hd : s.degraded = true
      · simp [hd, hp]
      · by_cases hh : s.hydrating = true <;> simp [hd, hh, hp]
    | downloadOk =>
      dsimp only [step]
      by_cases hh : s.hydrating = true
      · simp [hh, hp]
      · by_cases hd : s.degraded = true <;> simp [hh, hd, hp]
    | downloadMiss =>
      dsimp only [step]
      by_cases hh : s.hydrating = true
      · simp [hh, abortHydrateSiblings, hp]
      · by_cases hd : s.degraded = true <;> simp [hh, hd, hp]
    | downloadBusy =>
      dsimp only [step]
      by_cases hh : s.hydrating = true
      · simp [hh, abortHydrateSiblings, markBusy, hp]
      · by_cases hd : s.degraded = true <;> simp [hh, hd, markBusy, hp]
    | downloadDegrade =>
      dsimp only [step]
      by_cases hh : s.hydrating = true
      · unfold abortHydrateSiblings markDegrade
        simp only [hh, Bool.not_true, Bool.false_eq_true, ↓reduceIte]
        by_cases hd : s.degraded = true <;> simp [hd, hp]
      · simp only [hh, Bool.not_false, ↓reduceIte]
        unfold markDegrade
        by_cases hd : s.degraded = true <;> simp [hd, hp]
    | findMissingOk =>
      dsimp only [step]; by_cases hd : s.degraded = true <;> simp [hd, hp]
    | findMissingTimeout =>
      dsimp only [step]; by_cases hd : s.degraded = true <;> simp [hd, hp]
    | findMissingBusy =>
      dsimp only [step]; by_cases hd : s.degraded = true <;> simp [hd, hp]
    | findMissingDenied =>
      dsimp only [step]; by_cases hd : s.degraded = true <;> simp [hd, hp]
    | findMissingError =>
      dsimp only [step]; by_cases hd : s.degraded = true <;> simp [hd, hp]
    | blobUploadOk =>
      dsimp only [step]; by_cases hd : s.degraded = true <;> simp [hd, hp]
    | blobUploadBusy =>
      dsimp only [step]; by_cases hd : s.degraded = true <;> simp [hd, hp]
    | blobUploadDenied =>
      dsimp only [step]; by_cases hd : s.degraded = true <;> simp [hd, hp]
    | blobUploadError =>
      dsimp only [step]; by_cases hd : s.degraded = true <;> simp [hd, hp]
    | putEntry _ _ =>
      dsimp only [step]; by_cases hd : s.degraded = true <;> simp [hd, hp]
  exact ⟨h1, by simp [canPublish, h1]⟩

theorem write_denied_preserves_reads (s : State) (hd : s.degraded = false) :
    canRead (step s .findMissingDenied) = true ∧
    canRead (step s .blobUploadDenied) = true ∧
    canRead (step s (.putEntry .denied401 false)) = true ∧
    canRead (step s (.putEntry .denied403 true)) = true := by
  have h1 : (step s .findMissingDenied).degraded = false := by
    dsimp only [step]
    by_cases hp : s.publishDenied = true
    · simp [hd, hp]
    · by_cases hc : (s.splitCreds && !s.hasWriteTok) = true <;> simp [hd, hp, hc, markDenied]
  have h2 : (step s .blobUploadDenied).degraded = false := by
    dsimp only [step]
    by_cases hp : s.publishDenied = true
    · simp [hd, hp]
    · by_cases hc : (s.splitCreds && !s.hasWriteTok) = true <;> simp [hd, hp, hc, markDenied]
  have h3 : (step s (.putEntry .denied401 false)).degraded = false := by
    dsimp only [step]
    by_cases hp : s.publishDenied = true
    · simp [hd, hp]
    · by_cases hc : (s.splitCreds && !s.hasWriteTok) = true <;> simp [hd, hp, hc, markDenied]
  have h4 : (step s (.putEntry .denied403 true)).degraded = false := by
    dsimp only [step]
    by_cases hp : s.publishDenied = true
    · simp [hd, hp]
    · by_cases hc : (s.splitCreds && !s.hasWriteTok) = true <;> simp [hd, hp, hc, markDenied]
  simp [canRead, h1, h2, h3, h4]

theorem non_degrading_statuses_preserve_circuit (s : State) (hd : s.degraded = false) :
    (step s .getMetadataMiss).degraded = false ∧
    (step s .getMetadataBusy).degraded = false ∧
    (step s .findMissingBusy).degraded = false ∧
    (step s .blobUploadBusy).degraded = false ∧
    (step s (.putEntry .busy429 false)).degraded = false ∧
    (step s (.putEntry .conflict409 false)).degraded = false ∧
    (step s (.putEntry .precondition412 true)).degraded = false := by
  refine ⟨?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
  · simp [step, hd]
  · simp [step, hd, markBusy]
  · dsimp only [step]
    by_cases hp : s.publishDenied = true
    · simp [hd, hp]
    · by_cases hc : (s.splitCreds && !s.hasWriteTok) = true <;> simp [hd, hp, hc, markBusy]
  · dsimp only [step]
    by_cases hp : s.publishDenied = true
    · simp [hd, hp]
    · by_cases hc : (s.splitCreds && !s.hasWriteTok) = true <;> simp [hd, hp, hc, markBusy]
  · dsimp only [step]
    by_cases hp : s.publishDenied = true
    · simp [hd, hp]
    · by_cases hc : (s.splitCreds && !s.hasWriteTok) = true <;> simp [hd, hp, hc, markBusy]
  · dsimp only [step]
    by_cases hp : s.publishDenied = true
    · simp [hd, hp]
    · by_cases hc : (s.splitCreds && !s.hasWriteTok) = true <;> simp [hd, hp, hc, markConflict]
  · dsimp only [step]
    by_cases hp : s.publishDenied = true
    · simp [hd, hp]
    · by_cases hc : (s.splitCreds && !s.hasWriteTok) = true <;> simp [hd, hp, hc]

theorem findMissing_three_timeouts_degrade (s : State) (hd : s.degraded = false)
    (hp : s.publishDenied = false) (hCred : (s.splitCreds && !s.hasWriteTok) = false) :
    let s1 := step s .findMissingTimeout
    let s2 := step s1 .findMissingTimeout
    let s3 := step s2 .findMissingTimeout
    s.findMissingTimeouts = 0 →
    s1.degraded = false ∧ s2.degraded = false ∧ s3.degraded = true := by
  intro s1 s2 s3 hz
  have hd1 : s1.degraded = false := by
    simp [s1, step, hd, hp, hCred, hz, findMissingTimeoutLimit, markSlow]
  have hf1 : s1.findMissingTimeouts = 1 := by
    simp [s1, step, hd, hp, hCred, hz, findMissingTimeoutLimit, markSlow]
  have hp1 : s1.publishDenied = false := by
    simp [s1, step, hd, hp, hCred, hz, findMissingTimeoutLimit, markSlow]
  have hc1 : (s1.splitCreds && !s1.hasWriteTok) = false := by
    simp [s1, step, hd, hp, hCred, hz, findMissingTimeoutLimit, markSlow]
  have hd2 : s2.degraded = false := by
    simp [s2, step, hd1, hp1, hc1, hf1, findMissingTimeoutLimit, markSlow]
  have hf2 : s2.findMissingTimeouts = 2 := by
    simp [s2, step, hd1, hp1, hc1, hf1, findMissingTimeoutLimit, markSlow]
  have hp2 : s2.publishDenied = false := by
    simp [s2, step, hd1, hp1, hc1, hf1, findMissingTimeoutLimit, markSlow]
  have hc2 : (s2.splitCreds && !s2.hasWriteTok) = false := by
    simp [s2, step, hd1, hp1, hc1, hf1, findMissingTimeoutLimit, markSlow]
  have hd3 : s3.degraded = true := by
    simp [s3, step, hd2, hp2, hc2, hf2, findMissingTimeoutLimit, markDegrade]
  exact ⟨hd1, hd2, hd3⟩

theorem hydrate_failure_always_aborts_siblings (s : State) (hh : s.hydrating = true) :
    (step s .downloadMiss).siblingAborted = true ∧
    (step s .downloadMiss).siblingActive = 0 ∧
    (step s .downloadBusy).siblingAborted = true ∧
    (step s .downloadBusy).siblingActive = 0 ∧
    (step s .downloadDegrade).siblingAborted = true ∧
    (step s .downloadDegrade).siblingActive = 0 := by
  refine ⟨?_, ?_, ?_, ?_, ?_, ?_⟩
  · simp [step, hh, abortHydrateSiblings]
  · simp [step, hh, abortHydrateSiblings]
  · simp [step, hh, abortHydrateSiblings, markBusy]
  · simp [step, hh, abortHydrateSiblings, markBusy]
  · dsimp only [step]; simp only [hh, Bool.not_true, Bool.false_eq_true, ↓reduceIte]
    unfold abortHydrateSiblings markDegrade
    by_cases hd : s.degraded = true <;> simp [hd, hh]
  · dsimp only [step]; simp only [hh, Bool.not_true, Bool.false_eq_true, ↓reduceIte]
    unfold abortHydrateSiblings markDegrade
    by_cases hd : s.degraded = true <;> simp [hd, hh]

def observe (s : State) : List Int :=
  [ if s.degraded then 1 else 0
  , if s.publishDenied then 1 else 0
  , if canRead s then 1 else 0
  , if canPublish s then 1 else 0
  , Int.ofNat s.findMissingTimeouts
  , if s.hydrating then 1 else 0
  , if s.siblingAborted then 1 else 0
  , Int.ofNat s.degradeWarnings
  , Int.ofNat s.deniedWarnings
  , outcomeRank s.lastOutcome
  ]

def runObserved (acts : List Action) : List Int :=
  (acts.foldl (fun (acc : State × List Int) a =>
    let next := step acc.1 a
    (next, acc.2 ++ observe next)) (initial, [])).2

def traceWriteDeniedPreservesReads : List Action :=
  [ .findMissingDenied
  , .getMetadataOk
  , .putEntry .ok200 false
  , .blobUploadDenied
  ]

def traceFindMissingThresholdAndReset : List Action :=
  [ .findMissingTimeout
  , .findMissingTimeout
  , .findMissingOk
  , .findMissingTimeout
  , .findMissingTimeout
  , .findMissingBusy
  , .findMissingTimeout
  , .getMetadataOk
  ]

def traceCobuildAndHydrateAbort : List Action :=
  [ .putEntry .conflict409 false
  , .putEntry .precondition412 true
  , .beginHydrate 3
  , .downloadOk
  , .downloadDegrade
  , .endHydrate
  ]

def traceSplitCredsReadOnly : List Action :=
  [ .configureCreds true false
  , .putEntry .ok200 false
  , .getMetadataOk
  , .putEntry .precondition412 false
  , .configureCreds true true
  , .putEntry .precondition412 false
  , .getMetadataOk
  ]

def vectors : List Int :=
  runObserved traceWriteDeniedPreservesReads ++
  runObserved traceFindMissingThresholdAndReset ++
  runObserved traceCobuildAndHydrateAbort ++
  runObserved traceSplitCredsReadOnly

end RemoteCircuit
