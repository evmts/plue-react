/-!
Formal model of the Cloud Sandbox reservation, billing hold/settlement, hub lifecycle,
and alarm reconciliation state machine in:
- `apps/sh/worker/cloud/Cloud.ts` (`cloudSessions`, `reconcile`, `closing`, `sweep`, `stopped`, `route`)
- `apps/sh/worker/ShApi.ts` (`cloudSessions` wiring & `stopBox` -> `cloud.stopped`)

Verifies that the fixed coordinator preserves closed-state absorption, never leaks
open wallet holds past terminal settlement, never leaves live forked sandboxes after
closing with voided billing, and recovers cleanly from stop/wallet outages and DO restarts.
-/
namespace SessionLifecycle

inductive Phase where
  | absent
  | pending
  | running
  | closing
  | closed
  deriving DecidableEq, Repr

inductive SandboxStatus where
  | absent
  | ready
  | stopping
  | stopped
  | recoveryRequired
  deriving DecidableEq, Repr

inductive DueKind where
  | none
  | bootDeadline
  | leaseExpiry
  | retryClosing
  deriving DecidableEq, Repr

structure State where
  phase : Phase := .absent
  started : Bool := false
  ended : Bool := false
  sponsored : Bool := false
  booting : Bool := false
  duration : Nat := 0
  createdAt : Nat := 0
  startedAt : Nat := 0
  endedAt : Nat := 0
  giftExpires : Option Nat := none
  now : Nat := 0
  holdOpen : Bool := false
  leaseHoldCalls : Nat := 0
  leaseSettlementCalls : Nat := 0
  totalHoldCalls : Nat := 0
  totalSettlementCalls : Nat := 0
  billedUsed : Option Nat := none
  sandbox : SandboxStatus := .absent
  due : DueKind := .none
  deriving DecidableEq, Repr

def initial : State := {}

def phaseRank : Phase → Nat
  | .absent => 0
  | .pending => 1
  | .running => 2
  | .closing => 3
  | .closed => 4

def sandboxRank : SandboxStatus → Nat
  | .absent => 0
  | .ready => 1
  | .stopping => 2
  | .stopped => 3
  | .recoveryRequired => 4

def dueRank : DueKind → Nat
  | .none => 0
  | .bootDeadline => 1
  | .leaseExpiry => 2
  | .retryClosing => 3

def sandboxLive : SandboxStatus → Bool
  | .ready => true
  | .stopping => true
  | _ => false

def isTerminal (s : State) : Bool :=
  s.phase == .closed

def expiresAt (s : State) : Nat :=
  let baseEnd := (if s.started then s.startedAt else s.createdAt) + s.duration * 1000
  match s.giftExpires with
  | some g => min g baseEnd
  | none => baseEnd

def isActive (s : State) (giftFunding : Bool) : Bool :=
  s.phase == .running && s.now < expiresAt s && (!s.sponsored || giftFunding)

def computeUsedSeconds (duration startedAt endedAt : Nat) : Nat :=
  if endedAt ≤ startedAt then 0
  else min duration ((endedAt - startedAt + 999) / 1000)

inductive Action where
  | beginReserve (sponsored : Bool) (duration : Nat) (giftExpires : Option Nat)
  | holdOk
  | holdFailFatal
  | holdFailTransient
  | forkComplete
  | bootFinish (ok : Bool)
  | stopSignal
  | hubExternalStop (recovery : Bool)
  | reconcile (walletOk : Bool) (stopOk : Bool)
  | advanceClock (delta : Nat)
  | restartIsolate
  deriving DecidableEq, Repr

def closeTransition (s : State) : State :=
  if s.phase == .closed || s.phase == .absent then s
  else if s.phase == .closing then { s with due := .retryClosing }
  else
    { s with
      phase := .closing
      ended := true
      endedAt := if s.ended then s.endedAt else s.now
      due := .retryClosing }

def reconcileCompute (sb : SandboxStatus) (stopOk : Bool) : SandboxStatus :=
  match sb with
  | .ready => if stopOk then .stopped else .stopping
  | .stopping => if stopOk then .stopped else .stopping
  | other => other

def stepBeginReserve (s : State) (sponsored : Bool) (duration : Nat) (giftExpires : Option Nat) : State :=
  if s.phase != .absent then s
  else
    let dur := if duration == 0 then 900 else duration
    { s with
      phase := .pending
      started := false
      ended := false
      sponsored := sponsored
      booting := true
      duration := dur
      createdAt := s.now
      startedAt := 0
      endedAt := 0
      giftExpires := giftExpires
      holdOpen := false
      leaseHoldCalls := 0
      leaseSettlementCalls := 0
      billedUsed := none
      sandbox := .absent
      due := .bootDeadline }

def stepHoldOk (s : State) : State :=
  if !s.booting || s.holdOpen || (s.phase != .pending && s.phase != .closing) then s
  else if s.phase == .pending then
    { s with
      holdOpen := !s.sponsored
      leaseHoldCalls := if s.sponsored then s.leaseHoldCalls else s.leaseHoldCalls + 1
      totalHoldCalls := if s.sponsored then s.totalHoldCalls else s.totalHoldCalls + 1 }
  else
    { s with
      booting := false
      holdOpen := !s.sponsored
      leaseHoldCalls := if s.sponsored then s.leaseHoldCalls else s.leaseHoldCalls + 1
      totalHoldCalls := if s.sponsored then s.totalHoldCalls else s.totalHoldCalls + 1 }

def stepHoldFailFatal (s : State) : State :=
  if !s.booting || s.sponsored || s.holdOpen || s.started || s.sandbox != .absent ||
     (s.phase != .pending && s.phase != .closing) then s
  else
    { initial with
      now := s.now
      totalHoldCalls := s.totalHoldCalls + 1
      totalSettlementCalls := s.totalSettlementCalls }

def stepHoldFailTransient (s : State) : State :=
  if !s.booting || s.sponsored || s.holdOpen ||
     (s.phase != .pending && s.phase != .closing) then s
  else
    closeTransition
      { s with
        booting := false
        leaseHoldCalls := s.leaseHoldCalls + 1
        totalHoldCalls := s.totalHoldCalls + 1 }

def stepForkComplete (s : State) : State :=
  if !s.booting || s.sandbox != .absent || (!s.sponsored && !s.holdOpen) ||
     (s.phase != .pending && s.phase != .closing) then s
  else
    { s with sandbox := .ready }

def stepBootFinish (s : State) (ok : Bool) : State :=
  if !s.booting || (ok && s.sandbox == .absent) || (!s.sponsored && !s.holdOpen) ||
     (s.phase != .pending && s.phase != .closing) then s
  else
    let expired := match s.giftExpires with | some g => g ≤ s.now | none => false
    if ok && s.phase == .pending && s.sandbox == .ready && !expired then
      { s with
        phase := .running
        booting := false
        started := true
        startedAt := s.now
        due := .leaseExpiry }
    else
      closeTransition { s with booting := false }

def stepHubExternalStop (s : State) (recovery : Bool) : State :=
  if sandboxLive s.sandbox then
    { s with sandbox := if recovery then .recoveryRequired else .stopped }
  else s

def settleVoidStep (s1 : State) (walletOk : Bool) : State :=
  if !s1.started && !s1.sponsored && s1.holdOpen && walletOk then
    { s1 with
      holdOpen := false
      billedUsed := some 0
      leaseSettlementCalls := s1.leaseSettlementCalls + 1
      totalSettlementCalls := s1.totalSettlementCalls + 1 }
  else if !s1.started && !s1.sponsored then
    { s1 with
      leaseSettlementCalls := s1.leaseSettlementCalls + 1
      totalSettlementCalls := s1.totalSettlementCalls + 1 }
  else s1

def finalizeReconcile (s2 : State) (nextSb : SandboxStatus) (walletOk voidOk : Bool) : State :=
  if sandboxLive nextSb then
    { s2 with sandbox := nextSb }
  else if s2.sponsored then
    { s2 with sandbox := nextSb, phase := .closed, due := .none }
  else if !s2.started then
    if voidOk then { s2 with sandbox := nextSb, phase := .closed, due := .none }
    else { s2 with sandbox := nextSb }
  else
    let used := computeUsedSeconds s2.duration s2.startedAt s2.endedAt
    if walletOk then
      { s2 with
        sandbox := nextSb
        holdOpen := false
        billedUsed := some used
        leaseSettlementCalls := s2.leaseSettlementCalls + 1
        totalSettlementCalls := s2.totalSettlementCalls + 1
        phase := .closed
        due := .none }
    else
      { s2 with
        sandbox := nextSb
        leaseSettlementCalls := s2.leaseSettlementCalls + 1
        totalSettlementCalls := s2.totalSettlementCalls + 1 }

def stepReconcile (s : State) (walletOk stopOk : Bool) : State :=
  if s.phase == .absent || s.phase == .closed || s.booting then s
  else
    let s1 := closeTransition s
    let voidOk := if !s1.started && !s1.sponsored then walletOk else true
    let s2 := settleVoidStep s1 walletOk
    let nextSb := reconcileCompute s2.sandbox stopOk
    finalizeReconcile s2 nextSb walletOk voidOk

def step (s : State) : Action → State
  | .beginReserve sponsored duration giftExpires => stepBeginReserve s sponsored duration giftExpires
  | .holdOk => stepHoldOk s
  | .holdFailFatal => stepHoldFailFatal s
  | .holdFailTransient => stepHoldFailTransient s
  | .forkComplete => stepForkComplete s
  | .bootFinish ok => stepBootFinish s ok
  | .stopSignal => closeTransition s
  | .hubExternalStop recovery => stepHubExternalStop s recovery
  | .reconcile walletOk stopOk => stepReconcile s walletOk stopOk
  | .advanceClock delta => { s with now := s.now + delta }
  | .restartIsolate => { s with booting := false }

def run (s : State) (acts : List Action) : State :=
  acts.foldl step s

def WellFormed (s : State) : Prop :=
  (s.phase = .absent →
    s.started = false ∧ s.ended = false ∧ s.booting = false ∧
    s.holdOpen = false ∧ s.sandbox = .absent ∧ s.due = .none) ∧
  (s.phase = .pending →
    s.started = false ∧ s.ended = false ∧ s.due ≠ .none) ∧
  (s.phase = .running →
    s.started = true ∧ s.ended = false ∧ s.booting = false ∧ s.due ≠ .none ∧
    (s.sponsored = false → s.holdOpen = true)) ∧
  (s.phase = .closing →
    s.ended = true ∧ s.due ≠ .none) ∧
  (s.phase = .closed →
    s.ended = true ∧ s.booting = false ∧ s.holdOpen = false ∧
    sandboxLive s.sandbox = false ∧ s.due = .none) ∧
  (s.sponsored = true → s.holdOpen = false ∧ s.leaseHoldCalls = 0 ∧ s.leaseSettlementCalls = 0 ∧ s.billedUsed = none) ∧
  (s.started = true → s.phase ≠ .absent ∧ s.phase ≠ .pending) ∧
  (s.booting = true → s.phase = .pending ∨ s.phase = .closing) ∧
  (match s.billedUsed with | some u => u ≤ s.duration | none => True) ∧
  (s.started = false → match s.billedUsed with | some u => u = 0 | none => True)

theorem initial_wellFormed : WellFormed initial := by
  refine ⟨?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩ <;> simp [initial, sandboxLive]

theorem computeUsedSeconds_le (duration startedAt endedAt : Nat) :
    computeUsedSeconds duration startedAt endedAt ≤ duration := by
  unfold computeUsedSeconds
  split
  · exact Nat.zero_le _
  · exact Nat.min_le_left _ _

theorem reconcileCompute_ok_not_live (sb : SandboxStatus) :
    sandboxLive (reconcileCompute sb true) = false := by
  cases sb <;> simp [reconcileCompute, sandboxLive]

theorem closed_phase_preserved (s : State) (hw : WellFormed s) (hc : s.phase = .closed) (a : Action) :
    (step s a).phase = .closed ∧
    (step s a).endedAt = s.endedAt ∧
    (step s a).startedAt = s.startedAt ∧
    (step s a).billedUsed = s.billedUsed ∧
    (step s a).leaseSettlementCalls = s.leaseSettlementCalls ∧
    (step s a).totalSettlementCalls = s.totalSettlementCalls ∧
    (step s a).holdOpen = s.holdOpen ∧
    (step s a).due = s.due := by
  have hb : s.booting = false := (hw.2.2.2.2.1 hc).2.1
  have hsb : sandboxLive s.sandbox = false := (hw.2.2.2.2.1 hc).2.2.2.1
  cases a <;>
    simp [step, stepBeginReserve, stepHoldOk, stepHoldFailFatal, stepHoldFailTransient,
      stepForkComplete, stepBootFinish, closeTransition, stepHubExternalStop, stepReconcile,
      hc, hb, hsb]

theorem closed_absorbs_non_clock (s : State) (hw : WellFormed s) (hc : s.phase = .closed)
    (a : Action) (hclock : ∀ d, a ≠ .advanceClock d) :
    step s a = s := by
  have hb : s.booting = false := (hw.2.2.2.2.1 hc).2.1
  have hsb : sandboxLive s.sandbox = false := (hw.2.2.2.2.1 hc).2.2.2.1
  cases a with
  | advanceClock d => exact absurd rfl (hclock d)
  | restartIsolate =>
    rcases s
    simp at hb
    subst hb
    rfl
  | _ =>
    simp [step, stepBeginReserve, stepHoldOk, stepHoldFailFatal, stepHoldFailTransient,
      stepForkComplete, stepBootFinish, closeTransition, stepHubExternalStop, stepReconcile,
      hc, hb, hsb]

theorem closeTransition_wellFormed (s : State) (hw : WellFormed s) :
    WellFormed (closeTransition s) := by
  rcases hw with ⟨hAbs, hPend, hRun, hCls, hClsd, hSpon, hStart, hBoot, hBill, hUnstart⟩
  cases hph : s.phase <;> simp only [closeTransition, hph] <;>
    unfold WellFormed <;> simp_all

theorem stepBeginReserve_wellFormed (s : State) (hw : WellFormed s) (sp : Bool) (dur : Nat) (ge : Option Nat) :
    WellFormed (stepBeginReserve s sp dur ge) := by
  by_cases ha : s.phase = .absent
  · simp [stepBeginReserve, ha, WellFormed]
  · simp [stepBeginReserve, ha]
    exact hw

theorem stepHoldOk_wellFormed (s : State) (hw : WellFormed s) :
    WellFormed (stepHoldOk s) := by
  have hwCopy := hw
  rcases hw with ⟨_, hPend, _, hCls, _, hSpon, _, hBoot, hBill, hUnstart⟩
  by_cases hskip : (!s.booting || s.holdOpen || (s.phase != .pending && s.phase != .closing)) = true
  · simp [stepHoldOk, hskip]
    exact hwCopy
  · have hb : s.booting = true := by cases x : s.booting <;> simp_all
    have hh : s.holdOpen = false := by cases x : s.holdOpen <;> simp_all
    cases hBoot hb with
    | inl hp =>
      have hpInfo := hPend hp
      simp [stepHoldOk, hb, hh, hp, WellFormed]
      refine ⟨?_, ?_, ?_⟩
      · simp_all
      · intro hsp
        have hs := hSpon hsp
        simp [hsp, hs]
      · simp_all
    | inr hcl =>
      have hclInfo := hCls hcl
      simp [stepHoldOk, hb, hh, hcl, WellFormed]
      refine ⟨?_, ?_, ?_⟩
      · simp_all
      · intro hsp
        have hs := hSpon hsp
        simp [hsp, hs]
      · simp_all

theorem stepHoldFailFatal_wellFormed (s : State) (hw : WellFormed s) :
    WellFormed (stepHoldFailFatal s) := by
  by_cases hskip :
      (!s.booting || s.sponsored || s.holdOpen || s.started || s.sandbox != .absent ||
        (s.phase != .pending && s.phase != .closing)) = true
  · simp [stepHoldFailFatal, hskip]
    exact hw
  · simp [stepHoldFailFatal, hskip, initial, sandboxLive, WellFormed]

theorem stepHoldFailTransient_wellFormed (s : State) (hw : WellFormed s) :
    WellFormed (stepHoldFailTransient s) := by
  have hwCopy := hw
  rcases hw with ⟨hAbs, hPend, hRun, hCls, hClsd, _, hStart, _, hBill, hUnstart⟩
  by_cases hskip : (!s.booting || s.sponsored || s.holdOpen || (s.phase != .pending && s.phase != .closing)) = true
  · simp [stepHoldFailTransient, hskip]
    exact hwCopy
  · have hsp : s.sponsored = false := by cases x : s.sponsored <;> simp_all
    have hBase : WellFormed
        { s with
          booting := false
          leaseHoldCalls := s.leaseHoldCalls + 1
          totalHoldCalls := s.totalHoldCalls + 1 } := by
      unfold WellFormed
      simp_all
    simpa [stepHoldFailTransient, hskip] using closeTransition_wellFormed _ hBase

theorem stepForkComplete_wellFormed (s : State) (hw : WellFormed s) :
    WellFormed (stepForkComplete s) := by
  have hwCopy := hw
  rcases hw with ⟨hAbs, hPend, hRun, hCls, hClsd, hSpon, hStart, hBoot, hBill, hUnstart⟩
  by_cases hskip :
      (!s.booting || s.sandbox != .absent || (!s.sponsored && !s.holdOpen) ||
        (s.phase != .pending && s.phase != .closing)) = true
  · simp [stepForkComplete, hskip]
    exact hwCopy
  · have hb : s.booting = true := by cases x : s.booting <;> simp_all
    have hPh := hBoot hb
    simp only [stepForkComplete, hskip, Bool.false_eq_true, ↓reduceIte]
    unfold WellFormed
    cases hPh <;> simp_all

theorem stepBootFinish_wellFormed (s : State) (hw : WellFormed s) (ok : Bool) :
    WellFormed (stepBootFinish s ok) := by
  have hwCopy := hw
  rcases hw with ⟨hAbs, hPend, hRun, hCls, hClsd, hSpon, hStart, _, hBill, hUnstart⟩
  by_cases hskip :
      (!s.booting || (ok && s.sandbox == .absent) || (!s.sponsored && !s.holdOpen) ||
        (s.phase != .pending && s.phase != .closing)) = true
  · simp [stepBootFinish, hskip]
    exact hwCopy
  · have hHold : s.sponsored = true ∨ s.holdOpen = true := by
      cases x : s.sponsored <;> cases y : s.holdOpen <;> simp_all
    by_cases hgo :
        (ok && s.phase == .pending && s.sandbox == .ready &&
          !(match s.giftExpires with | some g => g ≤ s.now | none => false)) = true
    · have hp : s.phase = .pending := by cases x : s.phase <;> simp_all
      have hPendInfo := hPend hp
      simp only [stepBootFinish, hskip, hgo, ↓reduceIte]
      unfold WellFormed
      simp_all
    · have hBase : WellFormed { s with booting := false } := by
        unfold WellFormed
        simp_all
      simp [stepBootFinish, hskip, hgo]
      exact closeTransition_wellFormed _ hBase

theorem stepHubExternalStop_wellFormed (s : State) (hw : WellFormed s) (recovery : Bool) :
    WellFormed (stepHubExternalStop s recovery) := by
  have hwCopy := hw
  rcases hw with ⟨hAbs, hPend, hRun, hCls, hClsd, hSpon, hStart, hBoot, hBill, hUnstart⟩
  by_cases hlive : sandboxLive s.sandbox = true
  · have hNotAbs : s.phase ≠ .absent := by
      intro ha
      have hsb := (hAbs ha).2.2.2.2.1
      simp [hsb, sandboxLive] at hlive
    have hNotClsd : s.phase ≠ .closed := by
      intro hc
      have hsb := (hClsd hc).2.2.2.1
      simp [hsb] at hlive
    simp [stepHubExternalStop, hlive]
    unfold WellFormed
    simp_all
  · simp [stepHubExternalStop, hlive]
    exact hwCopy

theorem settleVoidStep_preserves (s1 : State) (hw1 : WellFormed s1) (walletOk : Bool) :
    WellFormed (settleVoidStep s1 walletOk) ∧
    (settleVoidStep s1 walletOk).phase = s1.phase ∧
    (settleVoidStep s1 walletOk).started = s1.started ∧
    (settleVoidStep s1 walletOk).ended = s1.ended ∧
    (settleVoidStep s1 walletOk).booting = s1.booting ∧
    (settleVoidStep s1 walletOk).sponsored = s1.sponsored ∧
    (settleVoidStep s1 walletOk).sandbox = s1.sandbox ∧
    (settleVoidStep s1 walletOk).due = s1.due ∧
    (s1.started = false → s1.sponsored = false → walletOk = true →
      (settleVoidStep s1 walletOk).holdOpen = false) := by
  rcases hw1 with ⟨hAbs, hPend, hRun, hCls, hClsd, hSpon, hStart, hBoot, hBill, hUnstart⟩
  unfold settleVoidStep
  split
  · exact ⟨by unfold WellFormed; simp_all [Nat.zero_le], rfl, rfl, rfl, rfl, rfl, rfl, rfl, fun _ _ _ => rfl⟩
  · split
    · refine ⟨by unfold WellFormed; simp_all, rfl, rfl, rfl, rfl, rfl, rfl, rfl, ?_⟩
      intro _ _ hwT
      cases x : s1.holdOpen <;> simp_all
    · refine ⟨⟨hAbs, hPend, hRun, hCls, hClsd, hSpon, hStart, hBoot, hBill, hUnstart⟩, rfl, rfl, rfl, rfl, rfl, rfl, rfl, ?_⟩
      intro hst hsp
      simp_all

theorem finalizeReconcile_wellFormed (s2 : State) (hw2 : WellFormed s2) (nextSb : SandboxStatus)
    (walletOk voidOk : Bool)
    (hPh : s2.phase = .closing)
    (hBootF : s2.booting = false)
    (hVoid : s2.started = false → s2.sponsored = false → voidOk = true → s2.holdOpen = false) :
    WellFormed (finalizeReconcile s2 nextSb walletOk voidOk) := by
  rcases hw2 with ⟨_, _, _, hCls, _, hSpon, _, _, hBill, hUnstart⟩
  have hClsInfo := hCls hPh
  unfold finalizeReconcile
  by_cases hlive : sandboxLive nextSb = true
  · simp only [hlive, ↓reduceIte]
    unfold WellFormed
    simp_all
  · have hnotLive : sandboxLive nextSb = false := by cases x : sandboxLive nextSb <;> simp_all
    by_cases hsp : s2.sponsored = true
    · simp only [hlive, Bool.false_eq_true, ↓reduceIte, hsp]
      have hspInfo := hSpon hsp
      unfold WellFormed
      simp_all
    · have hspF : s2.sponsored = false := by cases x : s2.sponsored <;> simp_all
      by_cases hst : s2.started = true
      · by_cases hwk : walletOk = true
        · simp only [hlive, Bool.false_eq_true, ↓reduceIte, hsp, hst, Bool.not_true, hwk]
          have hle := computeUsedSeconds_le s2.duration s2.startedAt s2.endedAt
          unfold WellFormed
          simp_all
        · simp only [hlive, Bool.false_eq_true, ↓reduceIte, hsp, hst, Bool.not_true, hwk]
          unfold WellFormed
          simp_all
      · have hstF : s2.started = false := by cases x : s2.started <;> simp_all
        by_cases hvd : voidOk = true
        · have hholdF : s2.holdOpen = false := hVoid hstF hspF hvd
          simp only [hlive, Bool.false_eq_true, ↓reduceIte, hsp, hstF, Bool.not_false, hvd]
          unfold WellFormed
          simp_all
        · simp only [hlive, Bool.false_eq_true, ↓reduceIte, hsp, hstF, Bool.not_false, hvd]
          unfold WellFormed
          simp_all

theorem stepReconcile_wellFormed (s : State) (hw : WellFormed s) (walletOk stopOk : Bool) :
    WellFormed (stepReconcile s walletOk stopOk) := by
  by_cases hskip : (s.phase == .absent || s.phase == .closed || s.booting) = true
  · simp [stepReconcile, hskip]
    exact hw
  · have hnsAbs : s.phase ≠ .absent := by cases x : s.phase <;> simp_all
    have hnsCls : s.phase ≠ .closed := by cases x : s.phase <;> simp_all
    have hBootF : s.booting = false := by cases x : s.booting <;> simp_all
    have hs1 : WellFormed (closeTransition s) := closeTransition_wellFormed s hw
    have hs1Ph : (closeTransition s).phase = .closing := by
      cases x : s.phase <;> simp [closeTransition, x] at hnsAbs hnsCls ⊢
    have hs1Boot : (closeTransition s).booting = false := by
      cases x : s.phase <;> simp [closeTransition, x, hBootF]
    have hVoidProp := settleVoidStep_preserves (closeTransition s) hs1 walletOk
    rcases hVoidProp with ⟨hs2Wf, hs2PhEq, hs2StEq, _, hs2BootEq, hs2SpEq, _, _, hs2Void⟩
    have hVoid :
        (settleVoidStep (closeTransition s) walletOk).started = false →
        (settleVoidStep (closeTransition s) walletOk).sponsored = false →
        (if !(closeTransition s).started && !(closeTransition s).sponsored then walletOk else true) = true →
        (settleVoidStep (closeTransition s) walletOk).holdOpen = false := by
      intro hns hsp hvd
      have h1 : (closeTransition s).started = false := hs2StEq.symm.trans hns
      have h2 : (closeTransition s).sponsored = false := hs2SpEq.symm.trans hsp
      have hwk : walletOk = true := by simpa [h1, h2] using hvd
      exact hs2Void h1 h2 hwk
    simp only [stepReconcile, hskip, Bool.false_eq_true, ↓reduceIte]
    exact finalizeReconcile_wellFormed _ hs2Wf _ _ _ (hs2PhEq.trans hs1Ph) (hs2BootEq.trans hs1Boot) hVoid

theorem step_preserves_wellFormed (s : State) (hw : WellFormed s) (a : Action) :
    WellFormed (step s a) := by
  cases a with
  | beginReserve sp dur ge => exact stepBeginReserve_wellFormed s hw sp dur ge
  | holdOk => exact stepHoldOk_wellFormed s hw
  | holdFailFatal => exact stepHoldFailFatal_wellFormed s hw
  | holdFailTransient => exact stepHoldFailTransient_wellFormed s hw
  | forkComplete => exact stepForkComplete_wellFormed s hw
  | bootFinish ok => exact stepBootFinish_wellFormed s hw ok
  | stopSignal => exact closeTransition_wellFormed s hw
  | hubExternalStop recovery => exact stepHubExternalStop_wellFormed s hw recovery
  | reconcile walletOk stopOk => exact stepReconcile_wellFormed s hw walletOk stopOk
  | advanceClock delta =>
    rcases hw with ⟨hAbs, hPend, hRun, hCls, hClsd, hSpon, hStart, hBoot, hBill, hUnstart⟩
    exact ⟨hAbs, hPend, hRun, hCls, hClsd, hSpon, hStart, hBoot, hBill, hUnstart⟩
  | restartIsolate =>
    rcases hw with ⟨hAbs, hPend, hRun, hCls, hClsd, hSpon, hStart, _, hBill, hUnstart⟩
    unfold WellFormed
    simp_all [step]

theorem run_preserves_wellFormed (s : State) (hw : WellFormed s) (acts : List Action) :
    WellFormed (run s acts) := by
  induction acts generalizing s with
  | nil => exact hw
  | cons a rest ih =>
    exact ih (step s a) (step_preserves_wellFormed s hw a)

theorem trace_wellFormed (acts : List Action) :
    WellFormed (run initial acts) :=
  run_preserves_wellFormed initial initial_wellFormed acts

theorem closed_never_resurrects (s : State) (hw : WellFormed s) (hc : s.phase = .closed)
    (acts : List Action) :
    (run s acts).phase = .closed := by
  induction acts generalizing s with
  | nil => exact hc
  | cons a rest ih =>
    have hstep := closed_phase_preserved s hw hc a
    exact ih (step s a) (step_preserves_wellFormed s hw a) hstep.1

theorem closed_absorbs_hold_and_billing (s : State) (hw : WellFormed s) (hc : s.phase = .closed)
    (acts : List Action) :
    (run s acts).holdOpen = s.holdOpen ∧
    (run s acts).leaseSettlementCalls = s.leaseSettlementCalls ∧
    (run s acts).totalSettlementCalls = s.totalSettlementCalls ∧
    (run s acts).billedUsed = s.billedUsed ∧
    (run s acts).due = s.due := by
  induction acts generalizing s with
  | nil => exact ⟨rfl, rfl, rfl, rfl, rfl⟩
  | cons a rest ih =>
    have h1 := closed_phase_preserved s hw hc a
    have hrest := ih (step s a) (step_preserves_wellFormed s hw a) h1.1
    exact ⟨hrest.1.trans h1.2.2.2.2.2.2.1,
           hrest.2.1.trans h1.2.2.2.2.1,
           hrest.2.2.1.trans h1.2.2.2.2.2.1,
           hrest.2.2.2.1.trans h1.2.2.2.1,
           hrest.2.2.2.2.trans h1.2.2.2.2.2.2.2⟩

theorem closed_no_leaked_hold (acts : List Action)
    (hc : (run initial acts).phase = .closed) :
    (run initial acts).holdOpen = false :=
  ((trace_wellFormed acts).2.2.2.2.1 hc).2.2.1

theorem closed_no_live_sandbox (acts : List Action)
    (hc : (run initial acts).phase = .closed) :
    sandboxLive (run initial acts).sandbox = false :=
  ((trace_wellFormed acts).2.2.2.2.1 hc).2.2.2.1

theorem closed_no_due (acts : List Action)
    (hc : (run initial acts).phase = .closed) :
    (run initial acts).due = .none :=
  ((trace_wellFormed acts).2.2.2.2.1 hc).2.2.2.2

theorem sponsored_never_bills_wallet (acts : List Action)
    (hsp : (run initial acts).sponsored = true) :
    (run initial acts).holdOpen = false ∧
    (run initial acts).leaseHoldCalls = 0 ∧
    (run initial acts).leaseSettlementCalls = 0 ∧
    (run initial acts).billedUsed = none :=
  (trace_wellFormed acts).2.2.2.2.2.1 hsp

theorem booting_prevents_premature_close (s : State) (hb : s.booting = true)
    (walletOk stopOk : Bool) :
    step s (.reconcile walletOk stopOk) = s := by
  simp [step, stepReconcile, hb]

theorem unstarted_never_bills_positive (acts : List Action)
    (hns : (run initial acts).started = false) :
    match (run initial acts).billedUsed with
    | some u => u = 0
    | none => True :=
  (trace_wellFormed acts).2.2.2.2.2.2.2.2.2 hns

theorem billedUsed_never_exceeds_duration (acts : List Action) :
    match (run initial acts).billedUsed with
    | some u => u ≤ (run initial acts).duration
    | none => True :=
  (trace_wellFormed acts).2.2.2.2.2.2.2.2.1

theorem reconcile_idempotent_after_close (s : State) (hc : s.phase = .closed)
    (walletOk stopOk : Bool) :
    step s (.reconcile walletOk stopOk) = s := by
  simp [step, stepReconcile, hc]

theorem reconcile_reaches_closed (s : State) (hNotAbs : s.phase ≠ .absent) (hNotBoot : s.booting = false) :
    (step s (.reconcile true true)).phase = .closed := by
  by_cases hc : s.phase = .closed
  · simp [step, stepReconcile, hc]
  · have hskip : (s.phase == .absent || s.phase == .closed || s.booting) = false := by
      cases x : s.phase <;> simp_all
    simp only [step, stepReconcile, hskip, Bool.false_eq_true, ↓reduceIte]
    unfold finalizeReconcile
    have hsb : sandboxLive (reconcileCompute (settleVoidStep (closeTransition s) true).sandbox true) = false :=
      reconcileCompute_ok_not_live _
    simp only [hsb, Bool.false_eq_true, ↓reduceIte]
    split
    · rfl
    · split
      · split <;> rfl
      · simp

theorem restart_then_reconcile_closes (s : State) (hNotAbs : s.phase ≠ .absent) :
    (step (step s .restartIsolate) (.reconcile true true)).phase = .closed := by
  apply reconcile_reaches_closed
  · exact hNotAbs
  · rfl

def observe (s : State) (giftFunding : Bool) : List Int :=
  [ phaseRank s.phase
  , if s.started then 1 else 0
  , if s.ended then 1 else 0
  , if s.booting then 1 else 0
  , if s.holdOpen then 1 else 0
  , sandboxRank s.sandbox
  , dueRank s.due
  , if isActive s giftFunding then 1 else 0
  , match s.billedUsed with | some u => Int.ofNat u | none => -1
  , Int.ofNat s.totalHoldCalls
  , Int.ofNat s.totalSettlementCalls
  ]

def runObserved (acts : List (Action × Bool)) : List Int :=
  (acts.foldl (fun (acc : State × List Int) (item : Action × Bool) =>
    let next := step acc.1 item.1
    (next, acc.2 ++ observe next item.2)) (initial, [])).2

def traceNormalPaid : List (Action × Bool) :=
  [ (.beginReserve false 900 none, true)
  , (.holdOk, true)
  , (.forkComplete, true)
  , (.advanceClock 7000, true)
  , (.bootFinish true, true)
  , (.advanceClock 899999, true)
  , (.advanceClock 1, true)
  , (.reconcile true true, true)
  , (.reconcile true true, true)
  ]

def traceOutageAndEarlyStop : List (Action × Bool) :=
  [ (.beginReserve false 900 none, true)
  , (.holdOk, true)
  , (.forkComplete, true)
  , (.bootFinish true, true)
  , (.advanceClock 60001, true)
  , (.stopSignal, true)
  , (.advanceClock 15000, true)
  , (.reconcile false true, true)
  , (.advanceClock 15000, true)
  , (.reconcile true true, true)
  , (.stopSignal, true)
  , (.holdFailTransient, true)
  ]

def traceBootCancelOrphanGuard : List (Action × Bool) :=
  [ (.beginReserve false 900 none, true)
  , (.holdOk, true)
  , (.stopSignal, true)
  , (.advanceClock 15000, true)
  , (.reconcile true true, true)
  , (.forkComplete, true)
  , (.bootFinish true, true)
  , (.advanceClock 15000, true)
  , (.reconcile true true, true)
  , (.reconcile true true, true)
  ]

def traceHoldRaceAndFatalAndRestart : List (Action × Bool) :=
  [ (.beginReserve false 900 none, true)
  , (.stopSignal, true)
  , (.holdOk, true)
  , (.advanceClock 15000, true)
  , (.reconcile true true, true)
  , (.beginReserve false 900 none, true)
  ]

def traceSponsoredGiftAndExternalStop : List (Action × Bool) :=
  [ (.beginReserve true 900 (some 1500000), true)
  , (.holdOk, true)
  , (.forkComplete, true)
  , (.advanceClock 10000, true)
  , (.bootFinish true, true)
  , (.advanceClock 10000, false)
  , (.hubExternalStop false, false)
  , (.stopSignal, false)
  , (.advanceClock 15000, false)
  , (.reconcile true true, false)
  , (.advanceClock 25000, false)
  , (.reconcile true true, false)
  ]

def traceCrashBootAndTransientHold : List (Action × Bool) :=
  [ (.beginReserve false 900 none, true)
  , (.holdFailTransient, true)
  , (.advanceClock 15000, true)
  , (.reconcile false false, true)
  , (.advanceClock 15000, true)
  , (.reconcile true true, true)
  , (.stopSignal, true)
  ]

def traceRestartRecoveryMidBoot : List (Action × Bool) :=
  [ (.beginReserve false 900 none, true)
  , (.holdOk, true)
  , (.forkComplete, true)
  , (.restartIsolate, true)
  , (.advanceClock 180000, true)
  , (.reconcile true false, true)
  , (.advanceClock 15000, true)
  , (.reconcile false true, true)
  , (.advanceClock 15000, true)
  , (.reconcile true true, true)
  ]

def traceHoldFatalReset : List (Action × Bool) :=
  [ (.beginReserve false 900 none, true)
  , (.holdFailFatal, true)
  , (.beginReserve true 900 (some 1200000), true)
  , (.holdOk, true)
  , (.forkComplete, true)
  , (.bootFinish true, true)
  , (.advanceClock 1200000, true)
  , (.reconcile true true, true)
  ]

def vectors : List Int :=
  runObserved traceNormalPaid ++
  runObserved traceOutageAndEarlyStop ++
  runObserved traceBootCancelOrphanGuard ++
  runObserved traceHoldRaceAndFatalAndRestart ++
  runObserved traceSponsoredGiftAndExternalStop ++
  runObserved traceCrashBootAndTransientHold ++
  runObserved traceRestartRecoveryMidBoot ++
  runObserved traceHoldFatalReset

end SessionLifecycle
