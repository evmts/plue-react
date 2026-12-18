/-!
Formal model of hosted runtime start/stop fencing and HubCore sandbox write-fence
lifecycle in:
- `apps/sh/worker/HostedStop.ts` (`wakeHostedRuntime`, `settleHostedLiveStart`,
  `requireSettledHostedAbsence`, `bindHostedStop`, `stopHostedRuntime`)
- `apps/sh/worker/HubCore.ts` (`requestStopSandbox`, `finalizeStopSandbox`,
  `recordCommit`, `updateLease`, `createChangeset`)

Establishes monotone generation numbering, unsettled-start absence refusal,
snapshot image-drift refusal prior to signalling, immutable stop identities,
and terminal write-fence absorption.
-/
namespace HostedFencing

inductive StartState where
  | fresh
  | legacyOnly
  | pending (gen : Nat)
  | settled (gen : Nat)
  deriving DecidableEq, Repr

inductive HubStatus where
  | ready
  | stopping
  | stopped
  | recoveryRequired
  deriving DecidableEq, Repr

inductive CheckpointKind where
  | none
  | pristine
  | snapshot (image : Nat)
  deriving DecidableEq, Repr

inductive ReceiptKind where
  | none
  | stopped
  | computeAbsent
  deriving DecidableEq, Repr

inductive Outcome where
  | ok
  | unsettledStart
  | conflict
  | missingCheckpoint
  | imageChanged
  | stopNotConfirmed
  | fenceRejected
  deriving DecidableEq, Repr

structure State where
  startState : StartState := .fresh
  previouslyStarted : Bool := false
  computeLive : Bool := false
  computeImage : Nat := 1
  stopSandbox : Option Nat := none
  stopOp : Option Nat := none
  checkpoint : CheckpointKind := .none
  receipt : ReceiptKind := .none
  hubStatus : HubStatus := .ready
  hubStopOp : Option Nat := none
  commits : Nat := 0
  changesets : Nat := 0
  hasDriver : Bool := false
  lastOutcome : Outcome := .ok
  deriving DecidableEq, Repr

def initial : State := {}

def startStateTag : StartState → Nat
  | .fresh => 0
  | .legacyOnly => 1
  | .pending _ => 2
  | .settled _ => 3

def startGen : StartState → Nat
  | .fresh => 0
  | .legacyOnly => 0
  | .pending g => g
  | .settled g => g

def hubRank : HubStatus → Nat
  | .ready => 0
  | .stopping => 1
  | .stopped => 2
  | .recoveryRequired => 3

def receiptRank : ReceiptKind → Nat
  | .none => 0
  | .stopped => 1
  | .computeAbsent => 2

def outcomeRank : Outcome → Nat
  | .ok => 0
  | .unsettledStart => 1
  | .conflict => 2
  | .missingCheckpoint => 3
  | .imageChanged => 4
  | .stopNotConfirmed => 5
  | .fenceRejected => 6

def isUnsettled : StartState → Bool
  | .pending _ => true
  | .legacyOnly => true
  | _ => false

def isSettled : StartState → Bool
  | .settled _ => true
  | _ => false

def isHubTerminal : HubStatus → Bool
  | .stopped => true
  | .recoveryRequired => true
  | _ => false

inductive Action where
  | wakeStart (dispatchOk : Bool)
  | settleLive
  | mutateLiveImage (newImage : Nat)
  | externalLiveArrive
  | dropComputeUnexpectedly
  | stopRuntime (sb op : Nat) (ckpt : CheckpointKind) (allowMissing : Bool) (signalStops : Bool)
  | hubRequestStop (op : Nat)
  | hubFinalizeStop (op : Nat) (absentReceipt : Bool)
  | hubRecordCommit
  | hubUpdateLease (assignDriver : Bool)
  | hubCreateChangeset
  deriving DecidableEq, Repr

def bindIdentity (s : State) (sb op : Nat) : Option State :=
  match s.stopSandbox, s.stopOp with
  | some s0, some o0 => if s0 == sb && o0 == op then some s else none
  | _, _ => some { s with stopSandbox := some sb, stopOp := some op }

def stepWakeStart (s : State) (dispatchOk : Bool) : State :=
  if isUnsettled s.startState && !s.computeLive then
    { s with lastOutcome := .unsettledStart }
  else
    let gen := match s.startState with
      | .pending g => if g == 0 then 1 else g
      | .settled g => g + 1
      | _ => 1
    if dispatchOk then
      { s with
        startState := .settled gen
        previouslyStarted := true
        computeLive := true
        lastOutcome := .ok }
    else
      { s with
        startState := .pending gen
        previouslyStarted := true
        lastOutcome := .stopNotConfirmed }

def stepSettleLive (s : State) : State :=
  if !s.computeLive then { s with lastOutcome := .stopNotConfirmed }
  else
    let gen := match s.startState with
      | .pending g => if g == 0 then 1 else g
      | .settled g => if g == 0 then 1 else g
      | _ => 1
    { s with startState := .settled gen, previouslyStarted := true, lastOutcome := .ok }

def absentCertified (s : State) : Bool :=
  isSettled s.startState || (s.startState == .fresh && !s.previouslyStarted)

def applyCheckpoint (s1 : State) (ckpt : CheckpointKind) : State :=
  if s1.computeLive || s1.checkpoint == .none then
    match ckpt with
    | .none => s1
    | c =>
      if !s1.computeLive && c != .pristine then s1
      else { s1 with checkpoint := c }
  else s1

def stepStopRuntime (s : State) (sb op : Nat) (ckpt : CheckpointKind)
    (allowMissing signalStops : Bool) : State :=
  match bindIdentity s sb op with
  | none => { s with lastOutcome := .conflict }
  | some s1 =>
    if s1.computeLive && s1.receipt == .computeAbsent then
      { s1 with lastOutcome := .stopNotConfirmed }
    else if !s1.computeLive && !absentCertified s1 then
      { s1 with lastOutcome := .unsettledStart }
    else if !s1.computeLive && s1.checkpoint == .none && allowMissing then
      if s1.receipt != .none && s1.receipt != .computeAbsent then
        { s1 with lastOutcome := .conflict }
      else
        { s1 with receipt := .computeAbsent, lastOutcome := .ok }
    else if s1.receipt == .computeAbsent then
      { s1 with lastOutcome := .stopNotConfirmed }
    else
      let s2 := applyCheckpoint s1 ckpt
      if s2.checkpoint == .none then
        { s2 with lastOutcome := .missingCheckpoint }
      else if s2.computeLive then
        let imageOk := match s2.checkpoint with
          | .snapshot img => img == s2.computeImage
          | _ => true
        if !imageOk then
          { s2 with lastOutcome := .imageChanged }
        else if signalStops then
          { s2 with computeLive := false, receipt := .stopped, lastOutcome := .ok }
        else
          { s2 with lastOutcome := .stopNotConfirmed }
      else
        { s2 with receipt := .stopped, lastOutcome := .ok }

def stepHubRequestStop (s : State) (op : Nat) : State :=
  if isHubTerminal s.hubStatus then { s with lastOutcome := .ok }
  else
    { s with
      hubStatus := .stopping
      hubStopOp := some (s.hubStopOp.getD op)
      hasDriver := false
      lastOutcome := .ok }

def stepHubFinalizeStop (s : State) (op : Nat) (absentReceipt : Bool) : State :=
  let target : HubStatus := if absentReceipt then .recoveryRequired else .stopped
  match s.hubStopOp with
  | none => { s with lastOutcome := .fenceRejected }
  | some curOp =>
    if curOp != op || (s.hubStatus != .stopping && s.hubStatus != target) then
      { s with lastOutcome := .conflict }
    else
      { s with hubStatus := target, hasDriver := false, lastOutcome := .ok }

def step (s : State) : Action → State
  | .wakeStart dispatchOk => stepWakeStart s dispatchOk
  | .settleLive => stepSettleLive s
  | .mutateLiveImage img =>
    if s.computeLive then { s with computeImage := img, lastOutcome := .ok } else s
  | .externalLiveArrive =>
    { s with computeLive := true }
  | .dropComputeUnexpectedly =>
    { s with computeLive := false }
  | .stopRuntime sb op ckpt allowMissing signalStops =>
    stepStopRuntime s sb op ckpt allowMissing signalStops
  | .hubRequestStop op => stepHubRequestStop s op
  | .hubFinalizeStop op absentReceipt => stepHubFinalizeStop s op absentReceipt
  | .hubRecordCommit =>
    if s.hubStatus != .ready then { s with lastOutcome := .fenceRejected }
    else { s with commits := s.commits + 1, lastOutcome := .ok }
  | .hubUpdateLease assignDriver =>
    if s.hubStatus != .ready then
      if assignDriver then { s with lastOutcome := .fenceRejected }
      else { s with hasDriver := false, lastOutcome := .ok }
    else { s with hasDriver := assignDriver, lastOutcome := .ok }
  | .hubCreateChangeset =>
    if s.hubStatus != .ready then { s with lastOutcome := .fenceRejected }
    else { s with changesets := s.changesets + 1, lastOutcome := .ok }

def run (s : State) (acts : List Action) : State :=
  acts.foldl step s

def GenInv (s : State) : Prop :=
  match s.startState with
  | .pending g => g ≥ 1 ∧ s.previouslyStarted = true
  | .settled g => g ≥ 1 ∧ s.previouslyStarted = true
  | _ => True

def WellFormed (s : State) : Prop :=
  GenInv s ∧
  (isHubTerminal s.hubStatus = true → s.hubStopOp ≠ none ∧ s.hasDriver = false) ∧
  (s.hubStatus = .stopping → s.hubStopOp ≠ none ∧ s.hasDriver = false) ∧
  (s.receipt = .computeAbsent → s.checkpoint = .none) ∧
  (s.receipt = .stopped → s.checkpoint ≠ .none) ∧
  ((s.stopSandbox ≠ none) ↔ (s.stopOp ≠ none))

theorem initial_wellFormed : WellFormed initial := by
  refine ⟨trivial, ?_, ?_, ?_, ?_, ?_⟩ <;> simp [initial, isHubTerminal]

theorem hub_terminal_absorbs_hub_ops (s : State) (hw : WellFormed s)
    (ht : isHubTerminal s.hubStatus = true) :
    (∀ op, (step s (.hubRequestStop op)).hubStatus = s.hubStatus ∧
      (step s (.hubRequestStop op)).hubStopOp = s.hubStopOp) ∧
    (step s .hubRecordCommit).commits = s.commits ∧
    (step s (.hubUpdateLease true)).hasDriver = s.hasDriver ∧
    (step s .hubCreateChangeset).changesets = s.changesets := by
  have hdrv : s.hasDriver = false := (hw.2.1 ht).2
  have hnr : s.hubStatus ≠ .ready := by
    intro hr
    simp [hr, isHubTerminal] at ht
  refine ⟨fun op => by simp [step, stepHubRequestStop, ht], ?_, ?_, ?_⟩
  · simp [step, hnr]
  · simp [step, hnr, hdrv]
  · simp [step, hnr]

theorem hub_terminal_never_flips (s : State) (ht : isHubTerminal s.hubStatus = true)
    (op : Nat) (ar : Bool) :
    (step s (.hubFinalizeStop op ar)).hubStatus = s.hubStatus := by
  dsimp only [step]
  unfold stepHubFinalizeStop
  cases hso : s.hubStopOp with
  | none => rfl
  | some curOp =>
    cases hx : s.hubStatus with
    | ready => simp [hx, isHubTerminal] at ht
    | stopping => simp [hx, isHubTerminal] at ht
    | stopped =>
      cases ar <;> by_cases hco : curOp = op <;> simp [hco]
    | recoveryRequired =>
      cases ar <;> by_cases hco : curOp = op <;> simp [hco]

theorem write_fence_blocks_after_stop (s : State) (hnr : s.hubStatus ≠ .ready) :
    (step s .hubRecordCommit).commits = s.commits ∧
    (step s .hubCreateChangeset).changesets = s.changesets ∧
    (step s .hubRecordCommit).lastOutcome = .fenceRejected ∧
    (step s (.hubUpdateLease true)).lastOutcome = .fenceRejected ∧
    (step s .hubCreateChangeset).lastOutcome = .fenceRejected := by
  simp [step, hnr]

theorem bindIdentity_fields (s s1 : State) (sb op : Nat) (h : bindIdentity s sb op = some s1) :
    s1.startState = s.startState ∧ s1.previouslyStarted = s.previouslyStarted ∧
    s1.computeLive = s.computeLive ∧ s1.computeImage = s.computeImage ∧
    s1.checkpoint = s.checkpoint ∧ s1.receipt = s.receipt ∧
    s1.hubStatus = s.hubStatus ∧ s1.hubStopOp = s.hubStopOp ∧
    s1.hasDriver = s.hasDriver := by
  unfold bindIdentity at h
  cases hs0 : s.stopSandbox with
  | none =>
    simp [hs0] at h
    cases h
    exact ⟨rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl⟩
  | some a =>
    cases ho0 : s.stopOp with
    | none =>
      simp [hs0, ho0] at h
      cases h
      exact ⟨rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl⟩
    | some b =>
      by_cases hm : (a == sb && b == op) = true
      · simp only [hs0, ho0, hm, ↓reduceIte, Option.some.injEq] at h
        cases h
        exact ⟨rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl⟩
      · simp [hs0, ho0, hm] at h

theorem applyCheckpoint_preserves (s1 : State) (ckpt : CheckpointKind) :
    (applyCheckpoint s1 ckpt).startState = s1.startState ∧
    (applyCheckpoint s1 ckpt).previouslyStarted = s1.previouslyStarted ∧
    (applyCheckpoint s1 ckpt).computeLive = s1.computeLive ∧
    (applyCheckpoint s1 ckpt).receipt = s1.receipt ∧
    (applyCheckpoint s1 ckpt).hubStatus = s1.hubStatus ∧
    (applyCheckpoint s1 ckpt).hubStopOp = s1.hubStopOp ∧
    (applyCheckpoint s1 ckpt).hasDriver = s1.hasDriver ∧
    (applyCheckpoint s1 ckpt).stopSandbox = s1.stopSandbox ∧
    (applyCheckpoint s1 ckpt).stopOp = s1.stopOp := by
  unfold applyCheckpoint
  by_cases hcond : (s1.computeLive || s1.checkpoint == .none) = true
  · cases ckpt with
    | none => simp [hcond]
    | pristine =>
      simp [hcond]
    | snapshot img =>
      by_cases hno : (!s1.computeLive && CheckpointKind.snapshot img != .pristine) = true <;>
        simp [hcond, hno]
  · simp [hcond]

theorem stepStopRuntime_hubStopOp (s : State) (sb op2 : Nat) (ckpt : CheckpointKind)
    (am ss : Bool) :
    (stepStopRuntime s sb op2 ckpt am ss).hubStopOp = s.hubStopOp := by
  unfold stepStopRuntime
  cases hb : bindIdentity s sb op2 with
  | none => rfl
  | some s1 =>
    have h1 := (bindIdentity_fields s s1 sb op2 hb).2.2.2.2.2.2.2.1
    dsimp only
    by_cases c1 : (s1.computeLive && s1.receipt == .computeAbsent) = true
    · simp [c1, h1]
    · simp only [c1, Bool.false_eq_true, ↓reduceIte]
      by_cases c2 : (!s1.computeLive && !absentCertified s1) = true
      · simp [c2, h1]
      · simp only [c2, Bool.false_eq_true, ↓reduceIte]
        by_cases c3 : (!s1.computeLive && s1.checkpoint == .none && am) = true
        · simp only [c3, ↓reduceIte]
          by_cases c3a : (s1.receipt != .none && s1.receipt != .computeAbsent) = true <;>
            simp [c3a, h1]
        · simp only [c3, Bool.false_eq_true, ↓reduceIte]
          by_cases c4 : (s1.receipt == .computeAbsent) = true
          · simp [c4, h1]
          · simp only [c4, Bool.false_eq_true, ↓reduceIte]
            have h2 : (applyCheckpoint s1 ckpt).hubStopOp = s.hubStopOp :=
              (applyCheckpoint_preserves s1 ckpt).2.2.2.2.2.1.trans h1
            by_cases hn : ((applyCheckpoint s1 ckpt).checkpoint == .none) = true
            · simp [hn, h2]
            · simp only [hn, Bool.false_eq_true, ↓reduceIte]
              by_cases hl : (applyCheckpoint s1 ckpt).computeLive = true
              · simp only [hl, ↓reduceIte]
                by_cases himg : (match (applyCheckpoint s1 ckpt).checkpoint with
                    | .snapshot img => img == (applyCheckpoint s1 ckpt).computeImage
                    | _ => true) = true
                · cases ss <;> simp [himg, h2]
                · simp [himg, h2]
              · simp [hl, h2]

theorem stopOp_immutable (s : State) (a : Action) (op : Nat) (h : s.hubStopOp = some op) :
    (step s a).hubStopOp = some op := by
  cases a with
  | wakeStart dispatchOk =>
    dsimp only [step]
    unfold stepWakeStart
    by_cases c1 : (isUnsettled s.startState && !s.computeLive) = true
    · simp [c1, h]
    · cases dispatchOk <;> simp [c1, h]
  | settleLive =>
    dsimp only [step]
    unfold stepSettleLive
    by_cases c1 : (!s.computeLive) = true <;> simp [c1, h]
  | mutateLiveImage img =>
    dsimp only [step]
    by_cases c1 : s.computeLive = true <;> simp [c1, h]
  | externalLiveArrive => exact h
  | dropComputeUnexpectedly => exact h
  | stopRuntime sb op2 ckpt am ss =>
    dsimp only [step]
    exact (stepStopRuntime_hubStopOp s sb op2 ckpt am ss).trans h
  | hubRequestStop _ =>
    dsimp only [step]
    unfold stepHubRequestStop
    by_cases c1 : isHubTerminal s.hubStatus = true <;> simp [c1, h]
  | hubFinalizeStop op2 ar =>
    dsimp only [step]
    unfold stepHubFinalizeStop
    dsimp only
    rw [h]
    dsimp only
    by_cases hc : (op != op2 || (s.hubStatus != .stopping && s.hubStatus != (if ar then .recoveryRequired else .stopped))) = true <;>
      simp [hc]
  | hubRecordCommit =>
    dsimp only [step]
    by_cases c1 : (s.hubStatus != .ready) = true <;> simp [c1, h]
  | hubUpdateLease assign =>
    dsimp only [step]
    by_cases c1 : (s.hubStatus != .ready) = true
    · cases assign <;> simp [c1, h]
    · simp [c1, h]
  | hubCreateChangeset =>
    dsimp only [step]
    by_cases c1 : (s.hubStatus != .ready) = true <;> simp [c1, h]

theorem bindIdentity_preserves_id (s s1 : State) (sb op : Nat)
    (h : bindIdentity s sb op = some s1)
    (hid : (s.stopSandbox ≠ none) ↔ (s.stopOp ≠ none)) :
    (s1.stopSandbox ≠ none) ↔ (s1.stopOp ≠ none) := by
  unfold bindIdentity at h
  cases hs0 : s.stopSandbox with
  | none =>
    simp [hs0] at h
    cases h
    simp
  | some a =>
    cases ho0 : s.stopOp with
    | none =>
      simp [hs0, ho0] at hid
    | some b =>
      by_cases hm : (a == sb && b == op) = true
      · simp only [hs0, ho0, hm, ↓reduceIte, Option.some.injEq] at h
        cases h
        simp [hs0, ho0]
      · simp [hs0, ho0, hm] at h

theorem wake_unsettled_absent_blocked (s : State) (g : Nat)
    (hp : s.startState = .pending g) (habs : s.computeLive = false) :
    (step s (.wakeStart true)).startState = .pending g ∧
    (step s (.wakeStart true)).computeLive = false ∧
    (step s (.wakeStart true)).lastOutcome = .unsettledStart := by
  simp [step, stepWakeStart, isUnsettled, hp, habs]

theorem unsettled_blocks_absent_receipt (s : State) (g : Nat) (sb op : Nat) (ckpt : CheckpointKind)
    (allowMissing signalStops : Bool)
    (hp : s.startState = .pending g) (habs : s.computeLive = false) :
    (step s (.stopRuntime sb op ckpt allowMissing signalStops)).receipt = s.receipt ∧
    (step s (.stopRuntime sb op ckpt allowMissing signalStops)).lastOutcome ≠ .ok := by
  dsimp only [step]
  unfold stepStopRuntime
  cases hb : bindIdentity s sb op with
  | none => simp
  | some s1 =>
    rcases bindIdentity_fields s s1 sb op hb with ⟨hf1, _, hf3, _, _, hf6, _, _, _⟩
    have hp1 : s1.startState = .pending g := hf1.trans hp
    have habs1 : s1.computeLive = false := hf3.trans habs
    have hrec1 : s1.receipt = s.receipt := hf6
    simp [absentCertified, isSettled, hp1, habs1, hrec1]

theorem snapshot_image_drift_never_signals (s : State) (sb op img1 img2 : Nat)
    (hLive : s.computeLive = true) (hCk : s.checkpoint = .snapshot img1) (hRec : s.receipt ≠ .computeAbsent)
    (hDrift : img1 ≠ img2) (hImg : s.computeImage = img2)
    (hId : s.stopSandbox = none) :
    (step s (.stopRuntime sb op (.snapshot img1) false true)).computeLive = true ∧
    (step s (.stopRuntime sb op (.snapshot img1) false true)).lastOutcome = .imageChanged := by
  have hbeq : (img1 == img2) = false := beq_false_of_ne hDrift
  have hrecb : (s.receipt == .computeAbsent) = false := beq_false_of_ne hRec
  simp [step, stepStopRuntime, bindIdentity, applyCheckpoint, hLive, hCk, hrecb, hImg, hId, hbeq]

theorem computeAbsent_never_overwrites_stopped (s : State) (sb op : Nat) (ckpt : CheckpointKind)
    (signalStops : Bool) (hStop : s.receipt = .stopped) :
    (step s (.stopRuntime sb op ckpt true signalStops)).receipt = .stopped := by
  dsimp only [step]
  unfold stepStopRuntime
  cases hb : bindIdentity s sb op with
  | none => exact hStop
  | some s1 =>
    have hStop1 : s1.receipt = .stopped :=
      (bindIdentity_fields s s1 sb op hb).2.2.2.2.2.1.trans hStop
    dsimp only
    have hc1 : (s1.computeLive && s1.receipt == .computeAbsent) = false := by simp [hStop1]
    have hc4 : (s1.receipt == .computeAbsent) = false := by simp [hStop1]
    simp only [hc1, Bool.false_eq_true, ↓reduceIte]
    by_cases hc2 : (!s1.computeLive && !absentCertified s1) = true
    · simp [hc2, hStop1]
    · simp only [hc2, Bool.false_eq_true, ↓reduceIte]
      by_cases hc3 : (!s1.computeLive && s1.checkpoint == .none && true) = true
      · simp [hc3, hStop1]
      · simp only [hc3, hc4, Bool.false_eq_true, ↓reduceIte]
        have h2rec : (applyCheckpoint s1 ckpt).receipt = .stopped :=
          (applyCheckpoint_preserves s1 ckpt).2.2.2.1.trans hStop1
        by_cases hn : ((applyCheckpoint s1 ckpt).checkpoint == .none) = true
        · simp [hn, h2rec]
        · simp only [hn, Bool.false_eq_true, ↓reduceIte]
          by_cases hl : (applyCheckpoint s1 ckpt).computeLive = true
          · simp only [hl, ↓reduceIte]
            by_cases himg : (match (applyCheckpoint s1 ckpt).checkpoint with
                | .snapshot img => img == (applyCheckpoint s1 ckpt).computeImage
                | _ => true) = true
            · cases signalStops <;> simp [himg, h2rec]
            · simp [himg, h2rec]
          · simp [hl]

theorem stepWakeStart_wellFormed (s : State) (hw : WellFormed s) (dispatchOk : Bool) :
    WellFormed (stepWakeStart s dispatchOk) := by
  rcases hw with ⟨hGen, hTerm, hStop, hAbsRec, hStopRec, hId⟩
  unfold stepWakeStart
  by_cases hblk : (isUnsettled s.startState && !s.computeLive) = true
  · simp only [hblk, ↓reduceIte]
    exact ⟨hGen, hTerm, hStop, hAbsRec, hStopRec, hId⟩
  · cases dispatchOk <;> simp only [hblk, Bool.false_eq_true, ↓reduceIte]
    · refine ⟨?_, hTerm, hStop, hAbsRec, hStopRec, hId⟩
      cases hs : s.startState with
      | fresh => simp [GenInv]
      | legacyOnly => simp [GenInv]
      | pending g =>
        by_cases h0 : g = 0 <;> simp [GenInv, h0]
        omega
      | settled g =>
        simp [GenInv]
    · refine ⟨?_, hTerm, hStop, hAbsRec, hStopRec, hId⟩
      cases hs : s.startState with
      | fresh => simp [GenInv]
      | legacyOnly => simp [GenInv]
      | pending g =>
        by_cases h0 : g = 0 <;> simp [GenInv, h0]
        omega
      | settled g =>
        simp [GenInv]

theorem stepSettleLive_wellFormed (s : State) (hw : WellFormed s) :
    WellFormed (stepSettleLive s) := by
  rcases hw with ⟨hGen, hTerm, hStop, hAbsRec, hStopRec, hId⟩
  unfold stepSettleLive
  by_cases hnl : (!s.computeLive) = true
  · simp only [hnl, ↓reduceIte]
    exact ⟨hGen, hTerm, hStop, hAbsRec, hStopRec, hId⟩
  · simp only [hnl, Bool.false_eq_true, ↓reduceIte]
    refine ⟨?_, hTerm, hStop, hAbsRec, hStopRec, hId⟩
    cases hs : s.startState with
    | fresh => simp [GenInv]
    | legacyOnly => simp [GenInv]
    | pending g =>
      by_cases h0 : g = 0 <;> simp [GenInv, h0]
      omega
    | settled g =>
      by_cases h0 : g = 0 <;> simp [GenInv, h0]
      omega

theorem stepStopRuntime_wellFormed (s : State) (hw : WellFormed s) (sb op : Nat)
    (ckpt : CheckpointKind) (am ss : Bool) :
    WellFormed (stepStopRuntime s sb op ckpt am ss) := by
  rcases hw with ⟨hGen, hTerm, hStop, hAbsRec, hStopRec, hId⟩
  unfold stepStopRuntime
  cases hb : bindIdentity s sb op with
  | none =>
    exact ⟨hGen, hTerm, hStop, hAbsRec, hStopRec, hId⟩
  | some s1 =>
    have hId1 := bindIdentity_preserves_id s s1 sb op hb hId
    rcases bindIdentity_fields s s1 sb op hb with ⟨hf1, hf2, _, _, hf5, hf6, hf7, hf8, hf9⟩
    have hGen1 : GenInv s1 := by
      unfold GenInv at hGen ⊢
      rw [hf1, hf2]; exact hGen
    have hTerm1 : isHubTerminal s1.hubStatus = true → s1.hubStopOp ≠ none ∧ s1.hasDriver = false := by
      rw [hf7, hf8, hf9]; exact hTerm
    have hStop1 : s1.hubStatus = .stopping → s1.hubStopOp ≠ none ∧ s1.hasDriver = false := by
      rw [hf7, hf8, hf9]; exact hStop
    have hAbs1 : s1.receipt = .computeAbsent → s1.checkpoint = .none := by
      rw [hf5, hf6]; exact hAbsRec
    have hStopRec1 : s1.receipt = .stopped → s1.checkpoint ≠ .none := by
      rw [hf5, hf6]; exact hStopRec
    clear hb hId hGen hTerm hStop hAbsRec hStopRec hf1 hf2 hf5 hf6 hf7 hf8 hf9
    dsimp only
    by_cases c1 : (s1.computeLive && s1.receipt == .computeAbsent) = true
    · simp only [c1, ↓reduceIte]
      exact ⟨hGen1, hTerm1, hStop1, hAbs1, hStopRec1, hId1⟩
    · simp only [c1, Bool.false_eq_true, ↓reduceIte]
      by_cases c2 : (!s1.computeLive && !absentCertified s1) = true
      · simp only [c2, ↓reduceIte]
        exact ⟨hGen1, hTerm1, hStop1, hAbs1, hStopRec1, hId1⟩
      · simp only [c2, Bool.false_eq_true, ↓reduceIte]
        by_cases c3 : (!s1.computeLive && s1.checkpoint == .none && am) = true
        · simp only [c3, ↓reduceIte]
          by_cases c3a : (s1.receipt != .none && s1.receipt != .computeAbsent) = true
          · simp only [c3a, ↓reduceIte]
            exact ⟨hGen1, hTerm1, hStop1, hAbs1, hStopRec1, hId1⟩
          · simp only [c3a, Bool.false_eq_true, ↓reduceIte]
            have hck : s1.checkpoint = .none := by
              simp only [Bool.and_eq_true, beq_iff_eq] at c3
              exact c3.1.2
            refine ⟨hGen1, hTerm1, hStop1, fun _ => hck, ?_, hId1⟩
            intro h; cases h
        · simp only [c3, Bool.false_eq_true, ↓reduceIte]
          by_cases c4 : (s1.receipt == .computeAbsent) = true
          · simp only [c4, ↓reduceIte]
            exact ⟨hGen1, hTerm1, hStop1, hAbs1, hStopRec1, hId1⟩
          · simp only [c4, Bool.false_eq_true, ↓reduceIte]
            have hca : s1.receipt ≠ .computeAbsent := by
              intro h; simp [h] at c4
            rcases applyCheckpoint_preserves s1 ckpt with
              ⟨p1, p2, _, p4, p5, p6, p7, p8, p9⟩
            have hGen2 : GenInv (applyCheckpoint s1 ckpt) := by
              unfold GenInv at hGen1 ⊢
              rw [p1, p2]; exact hGen1
            have hTerm2 : isHubTerminal (applyCheckpoint s1 ckpt).hubStatus = true →
                (applyCheckpoint s1 ckpt).hubStopOp ≠ none ∧ (applyCheckpoint s1 ckpt).hasDriver = false := by
              rw [p5, p6, p7]; exact hTerm1
            have hStop2 : (applyCheckpoint s1 ckpt).hubStatus = .stopping →
                (applyCheckpoint s1 ckpt).hubStopOp ≠ none ∧ (applyCheckpoint s1 ckpt).hasDriver = false := by
              rw [p5, p6, p7]; exact hStop1
            have hAbs2 : (applyCheckpoint s1 ckpt).receipt = .computeAbsent →
                (applyCheckpoint s1 ckpt).checkpoint = .none := by
              intro hr; rw [p4] at hr; exact absurd hr hca
            have hId2 : (applyCheckpoint s1 ckpt).stopSandbox ≠ none ↔ (applyCheckpoint s1 ckpt).stopOp ≠ none := by
              rw [p8, p9]; exact hId1
            by_cases hn : ((applyCheckpoint s1 ckpt).checkpoint == .none) = true
            · simp only [hn, ↓reduceIte]
              have hs2n : (applyCheckpoint s1 ckpt).checkpoint = .none := beq_iff_eq.mp hn
              refine ⟨hGen2, hTerm2, hStop2, hAbs2, ?_, hId2⟩
              intro hrec
              rw [p4] at hrec
              have hc := hStopRec1 hrec
              unfold applyCheckpoint at hs2n
              by_cases hcond : (s1.computeLive || s1.checkpoint == .none) = true
              · simp only [hcond, ↓reduceIte] at hs2n
                cases ckpt with
                | none => exact absurd hs2n hc
                | pristine =>
                  by_cases hno : (!s1.computeLive && (.pristine : CheckpointKind) != .pristine) = true
                  · simp only [hno, ↓reduceIte] at hs2n
                    exact absurd hs2n hc
                  · simp only [hno, Bool.false_eq_true, ↓reduceIte] at hs2n
                    cases hs2n
                | snapshot img =>
                  by_cases hno : (!s1.computeLive && CheckpointKind.snapshot img != .pristine) = true
                  · simp only [hno, ↓reduceIte] at hs2n
                    exact absurd hs2n hc
                  · simp only [hno, Bool.false_eq_true, ↓reduceIte] at hs2n
                    cases hs2n
              · simp only [hcond, Bool.false_eq_true, ↓reduceIte] at hs2n
                exact absurd hs2n hc
            · simp only [hn, Bool.false_eq_true, ↓reduceIte]
              have hCkNN : (applyCheckpoint s1 ckpt).checkpoint ≠ .none := by
                intro h; simp [h] at hn
              have hStopRec2 : (applyCheckpoint s1 ckpt).receipt = .stopped →
                  (applyCheckpoint s1 ckpt).checkpoint ≠ .none := fun _ => hCkNN
              by_cases hl : (applyCheckpoint s1 ckpt).computeLive = true
              · simp only [hl, ↓reduceIte]
                by_cases himg : (match (applyCheckpoint s1 ckpt).checkpoint with
                    | .snapshot img => img == (applyCheckpoint s1 ckpt).computeImage
                    | _ => true) = true
                · cases ss <;> simp only [himg, Bool.not_true, Bool.false_eq_true, ↓reduceIte]
                  · exact ⟨hGen2, hTerm2, hStop2, hAbs2, hStopRec2, hId2⟩
                  · exact ⟨hGen2, hTerm2, hStop2, (fun h => by cases h), (fun _ => hCkNN), hId2⟩
                · simp only [himg, Bool.not_false, ↓reduceIte]
                  exact ⟨hGen2, hTerm2, hStop2, hAbs2, hStopRec2, hId2⟩
              · simp only [hl, Bool.false_eq_true, ↓reduceIte]
                exact ⟨hGen2, hTerm2, hStop2, (fun h => by cases h), (fun _ => hCkNN), hId2⟩

theorem step_preserves_wellFormed (s : State) (hw : WellFormed s) (a : Action) :
    WellFormed (step s a) := by
  cases a with
  | wakeStart dispatchOk =>
    exact stepWakeStart_wellFormed s hw dispatchOk
  | settleLive =>
    exact stepSettleLive_wellFormed s hw
  | mutateLiveImage img =>
    dsimp only [step]
    by_cases hc : s.computeLive = true <;> simp [hc] <;> exact hw
  | externalLiveArrive =>
    exact ⟨hw.1, hw.2.1, hw.2.2.1, hw.2.2.2.1, hw.2.2.2.2.1, hw.2.2.2.2.2⟩
  | dropComputeUnexpectedly =>
    exact ⟨hw.1, hw.2.1, hw.2.2.1, hw.2.2.2.1, hw.2.2.2.2.1, hw.2.2.2.2.2⟩
  | stopRuntime sb op ckpt am ss =>
    exact stepStopRuntime_wellFormed s hw sb op ckpt am ss
  | hubRequestStop op =>
    rcases hw with ⟨hGen, hTerm, hStop, hAbsRec, hStopRec, hId⟩
    dsimp only [step]
    unfold stepHubRequestStop
    by_cases ht : isHubTerminal s.hubStatus = true
    · simp only [ht, ↓reduceIte]
      exact ⟨hGen, hTerm, hStop, hAbsRec, hStopRec, hId⟩
    · simp only [ht, Bool.false_eq_true, ↓reduceIte]
      refine ⟨hGen, ?_, ?_, hAbsRec, hStopRec, hId⟩
      · intro ht2; simp [isHubTerminal] at ht2
      · intro _; exact ⟨by simp, rfl⟩
  | hubFinalizeStop op ar =>
    rcases hw with ⟨hGen, hTerm, hStop, hAbsRec, hStopRec, hId⟩
    dsimp only [step]
    unfold stepHubFinalizeStop
    cases hso : s.hubStopOp with
    | none =>
      dsimp only
      refine ⟨hGen, (fun ht => absurd hso (hTerm ht).1), (fun hs => absurd hso (hStop hs).1),
        hAbsRec, hStopRec, hId⟩
    | some curOp =>
      cases ar <;> dsimp only
      · simp only [Bool.false_eq_true, ↓reduceIte]
        by_cases hcf : (curOp != op || (s.hubStatus != .stopping && s.hubStatus != .stopped)) = true
        · simp only [hcf, ↓reduceIte]
          refine ⟨hGen, (fun ht => ⟨by simp, (hTerm ht).2⟩), (fun hs => ⟨by simp, (hStop hs).2⟩),
            hAbsRec, hStopRec, hId⟩
        · simp only [hcf, Bool.false_eq_true, ↓reduceIte]
          refine ⟨hGen, (fun _ => ⟨by simp, rfl⟩), (fun h => by cases h), hAbsRec, hStopRec, hId⟩
      · simp only [↓reduceIte]
        by_cases hcf : (curOp != op || (s.hubStatus != .stopping && s.hubStatus != .recoveryRequired)) = true
        · simp only [hcf, ↓reduceIte]
          refine ⟨hGen, (fun ht => ⟨by simp, (hTerm ht).2⟩), (fun hs => ⟨by simp, (hStop hs).2⟩),
            hAbsRec, hStopRec, hId⟩
        · simp only [hcf, Bool.false_eq_true, ↓reduceIte]
          refine ⟨hGen, (fun _ => ⟨by simp, rfl⟩), (fun h => by cases h), hAbsRec, hStopRec, hId⟩
  | hubRecordCommit =>
    rcases hw with ⟨hGen, hTerm, hStop, hAbsRec, hStopRec, hId⟩
    dsimp only [step]
    by_cases hnr : (s.hubStatus != .ready) = true <;> simp [hnr] <;>
      exact ⟨hGen, hTerm, hStop, hAbsRec, hStopRec, hId⟩
  | hubUpdateLease assign =>
    rcases hw with ⟨hGen, hTerm, hStop, hAbsRec, hStopRec, hId⟩
    dsimp only [step]
    by_cases hnr : (s.hubStatus != .ready) = true
    · cases assign <;> simp [hnr]
      · exact ⟨hGen, fun ht => ⟨(hTerm ht).1, rfl⟩, fun hs => ⟨(hStop hs).1, rfl⟩,
          hAbsRec, hStopRec, hId⟩
      · exact ⟨hGen, hTerm, hStop, hAbsRec, hStopRec, hId⟩
    · have hr : s.hubStatus = .ready := by
        cases hx : s.hubStatus <;> simp_all
      simp only [hnr, Bool.false_eq_true, ↓reduceIte]
      refine ⟨hGen, fun ht => by simp [hr, isHubTerminal] at ht, fun hs => by simp [hr] at hs,
        hAbsRec, hStopRec, hId⟩
  | hubCreateChangeset =>
    rcases hw with ⟨hGen, hTerm, hStop, hAbsRec, hStopRec, hId⟩
    dsimp only [step]
    by_cases hnr : (s.hubStatus != .ready) = true <;> simp [hnr] <;>
      exact ⟨hGen, hTerm, hStop, hAbsRec, hStopRec, hId⟩

theorem run_preserves_wellFormed (s : State) (hw : WellFormed s) (acts : List Action) :
    WellFormed (run s acts) := by
  induction acts generalizing s with
  | nil => exact hw
  | cons a rest ih => exact ih (step s a) (step_preserves_wellFormed s hw a)

theorem trace_wellFormed (acts : List Action) :
    WellFormed (run initial acts) :=
  run_preserves_wellFormed initial initial_wellFormed acts

theorem gen_monotone_after_wake (s : State) (hw : WellFormed s) (dispatchOk : Bool) :
    startGen s.startState ≤ startGen (step s (.wakeStart dispatchOk)).startState := by
  have hGen := hw.1
  unfold GenInv at hGen
  dsimp only [step]
  unfold stepWakeStart
  by_cases hblk : (isUnsettled s.startState && !s.computeLive) = true
  · simp [hblk]
  · cases dispatchOk <;> simp only [hblk, Bool.false_eq_true, ↓reduceIte]
    · cases hs : s.startState with
      | fresh => simp [startGen]
      | legacyOnly => simp [startGen]
      | pending g =>
        simp only [hs] at hGen
        dsimp only [startGen]
        by_cases h0 : g = 0
        · simp [h0]
        · simp [h0]
      | settled g =>
        dsimp only [startGen]
        omega
    · cases hs : s.startState with
      | fresh => simp [startGen]
      | legacyOnly => simp [startGen]
      | pending g =>
        simp only [hs] at hGen
        dsimp only [startGen]
        by_cases h0 : g = 0
        · simp [h0]
        · simp [h0]
      | settled g =>
        dsimp only [startGen]
        omega

theorem nonready_hub_has_no_driver (acts : List Action)
    (hnr : (run initial acts).hubStatus ≠ .ready) :
    (run initial acts).hasDriver = false := by
  have hw := trace_wellFormed acts
  cases hs : (run initial acts).hubStatus with
  | ready => exact absurd hs hnr
  | stopping => exact (hw.2.2.1 hs).2
  | stopped => exact (hw.2.1 (by simp [hs, isHubTerminal])).2
  | recoveryRequired => exact (hw.2.1 (by simp [hs, isHubTerminal])).2

def observe (s : State) : List Int :=
  [ startStateTag s.startState
  , Int.ofNat (startGen s.startState)
  , if s.computeLive then 1 else 0
  , receiptRank s.receipt
  , hubRank s.hubStatus
  , Int.ofNat s.commits
  , Int.ofNat s.changesets
  , if s.hasDriver then 1 else 0
  , outcomeRank s.lastOutcome
  ]

def runObserved (acts : List Action) : List Int :=
  (acts.foldl (fun (acc : State × List Int) a =>
    let next := step acc.1 a
    (next, acc.2 ++ observe next)) (initial, [])).2

def traceFencedBootAndStop : List Action :=
  [ .wakeStart false
  , .wakeStart true
  , .stopRuntime 1 10 .pristine true true
  , .settleLive
  , .externalLiveArrive
  , .settleLive
  , .stopRuntime 1 10 (.snapshot 1) true true
  ]

def traceImageDriftAndHubFence : List Action :=
  [ .wakeStart true
  , .hubUpdateLease true
  , .hubRecordCommit
  , .mutateLiveImage 2
  , .stopRuntime 1 20 (.snapshot 1) false true
  , .hubRequestStop 99
  , .hubRecordCommit
  , .hubCreateChangeset
  , .stopRuntime 1 20 (.snapshot 2) false true
  , .hubFinalizeStop 99 false
  , .hubRequestStop 100
  ]

def vectors : List Int :=
  runObserved traceFencedBootAndStop ++
  runObserved traceImageDriftAndHubFence

end HostedFencing
