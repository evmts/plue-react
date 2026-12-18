import Cost

/-!
Deferred 30-day sponsored cloud gift state machine and budget safety model for
`apps/sh/worker/cloud/Gifts.ts`, `apps/sh/worker/cloud/Cost.ts`, and
`apps/sh/worker/cloud/AgentCi.ts`.

Phases progress monotonically:
`unredeemed -> pendingActivation -> active -> expired`.
Redemption is single-use and enters `pendingActivation` with `expiresAt = none`.
The 30-day clock starts only when both `localAgent` and `hostedGitHub` checks
are confirmed, or via explicit operator activation, while `now < activateBy`.
Admitted forks never exceed `forkLimit` and reserved CI spend never exceeds the
20% holdback `Cost.spendable` cap.
-/
namespace CloudGifts

inductive Phase where
  | unredeemed
  | pendingActivation
  | active
  | expired
  deriving DecidableEq, Repr

def phaseRank : Phase → Nat
  | .unredeemed => 0
  | .pendingActivation => 1
  | .active => 2
  | .expired => 3

inductive CheckKind where
  | localAgent
  | hostedGitHub
  deriving DecidableEq, Repr

structure Config where
  redeemBy : Nat
  activateBy : Option Nat
  period : Nat
  forkWindow : Nat
  overhead : Nat
  forkMicroUsd : Nat
  ciMicroUsd : Nat
  deriving DecidableEq, Repr

def Config.unit (cfg : Config) : Nat := Cost.unitCost cfg.overhead
def Config.forkSpendable (cfg : Config) : Nat := Cost.spendable cfg.forkMicroUsd
def Config.ciSpendable (cfg : Config) : Nat := Cost.spendable cfg.ciMicroUsd
def Config.forkLimit (cfg : Config) : Nat := Cost.limitFor cfg.forkMicroUsd cfg.overhead
def Config.checkLimit (cfg : Config) : Nat := Cost.limitFor cfg.ciMicroUsd cfg.overhead

structure Config.Valid (cfg : Config) : Prop where
  redeemByPos : 0 < cfg.redeemBy
  periodPos : 0 < cfg.period
  forkWindowPos : 0 < cfg.forkWindow
  overheadPos : 0 < cfg.overhead
  activateByGeRedeemBy : ∀ ab, cfg.activateBy = some ab → cfg.redeemBy ≤ ab
  forkLimitPos : 0 < cfg.forkLimit
  checkLimitPos : 0 < cfg.checkLimit

structure State where
  redeemed : Bool
  redeemedBy : Option Nat
  redeemedAt : Option Nat
  localReady : Bool
  hostedReady : Bool
  activatedAt : Option Nat
  expiresAt : Option Nat
  forks : Nat
  reservedCi : Nat
  budgetExpires : Option Nat
  now : Nat
  deriving DecidableEq, Repr

def initial (startTime : Nat) : State :=
  { redeemed := false
    redeemedBy := none
    redeemedAt := none
    localReady := false
    hostedReady := false
    activatedAt := none
    expiresAt := none
    forks := 0
    reservedCi := 0
    budgetExpires := none
    now := startTime }

def pendingExpired (cfg : Config) (expiresAt : Option Nat) (now : Nat) : Bool :=
  match expiresAt, cfg.activateBy with
  | none, some ab => decide (ab ≤ now)
  | _, _ => false

def effectiveExpires (cfg : Config) (st : State) : Option Nat :=
  if st.redeemed && pendingExpired cfg st.expiresAt st.now then cfg.activateBy
  else st.expiresAt

def phase (cfg : Config) (st : State) : Phase :=
  if !st.redeemed then
    if st.now < cfg.redeemBy then .unredeemed else .expired
  else
    match effectiveExpires cfg st with
    | none => .pendingActivation
    | some exp => if st.now < exp then .active else .expired

def windowEndsAt (cfg : Config) (st : State) : Option Nat :=
  match phase cfg st with
  | .pendingActivation => cfg.activateBy
  | _ => effectiveExpires cfg st

def fitsWindow (cfg : Config) (st : State) : Bool :=
  match st.expiresAt.or cfg.activateBy with
  | none => true
  | some endAt => decide (st.now + cfg.forkWindow ≤ endAt)

def canStart (cfg : Config) (st : State) : Bool :=
  let p := phase cfg st
  (p == .pendingActivation || p == .active) &&
  decide (st.forks < cfg.forkLimit) &&
  match windowEndsAt cfg st with
  | none => true
  | some w => decide (st.now + cfg.forkWindow ≤ w)

def pinBudgetExpiry (budgetExpires : Option Nat) (exp : Nat) : Option Nat :=
  match budgetExpires with
  | some 0 => some exp
  | other => other

def budgetExpiryMatches (st : State) : Bool :=
  match st.budgetExpires with
  | none => true
  | some be => be == st.expiresAt.getD 0

def hasCheck (kind : CheckKind) (st : State) : Bool :=
  match kind with
  | .localAgent => st.localReady
  | .hostedGitHub => st.hostedReady

def otherCheck (kind : CheckKind) (st : State) : Bool :=
  match kind with
  | .localAgent => st.hostedReady
  | .hostedGitHub => st.localReady

def markCheck (kind : CheckKind) (st : State) : State :=
  match kind with
  | .localAgent => { st with localReady := true }
  | .hostedGitHub => { st with hostedReady := true }

def fundingActive (cfg : Config) (st : State) (approved member repoMatch : Bool) : Bool :=
  approved && member && repoMatch && st.redeemed &&
  match st.expiresAt with
  | none => !pendingExpired cfg none st.now
  | some exp => decide (st.now < exp)

inductive Action where
  | advanceClock (delta : Nat)
  | redeem (user : Nat) (approved member validCode : Bool)
  | recordCheck (kind : CheckKind) (approved authorized : Bool)
  | activate (approved operator : Bool)
  | reserveFork (approved member repoMatch : Bool)
  | reserveCiCheck (approved member repoMatch : Bool)
  deriving DecidableEq, Repr

def step (cfg : Config) (st : State) : Action → State × Bool
  | .advanceClock delta =>
    ({ st with now := st.now + delta }, true)
  | .redeem user approved member validCode =>
    if approved && member && validCode && !st.redeemed && decide (st.now < cfg.redeemBy) then
      ({ st with
          redeemed := true
          redeemedBy := some user
          redeemedAt := some st.now }, true)
    else
      (st, false)
  | .recordCheck kind approved authorized =>
    if !approved || !authorized || !st.redeemed || st.expiresAt.isSome || pendingExpired cfg none st.now then
      (st, false)
    else if hasCheck kind st then
      (st, false)
    else
      let marked := markCheck kind st
      if otherCheck kind st then
        let exp := st.now + cfg.period
        ({ marked with
            activatedAt := some st.now
            expiresAt := some exp
            budgetExpires := pinBudgetExpiry st.budgetExpires exp }, true)
      else
        (marked, true)
  | .activate approved operator =>
    if !approved || !operator || !st.redeemed || st.expiresAt.isSome || pendingExpired cfg none st.now then
      (st, false)
    else
      let exp := st.now + cfg.period
      ({ st with
          activatedAt := some st.now
          expiresAt := some exp
          budgetExpires := pinBudgetExpiry st.budgetExpires exp }, true)
  | .reserveFork approved member repoMatch =>
    if !fundingActive cfg st approved member repoMatch || !fitsWindow cfg st || !decide (st.forks < cfg.forkLimit) then
      (st, false)
    else
      ({ st with forks := st.forks + 1 }, true)
  | .reserveCiCheck approved member repoMatch =>
    if !fundingActive cfg st approved member repoMatch || !budgetExpiryMatches st ||
       !decide (st.reservedCi + cfg.unit ≤ cfg.ciSpendable) then
      (st, false)
    else
      ({ st with
          reservedCi := st.reservedCi + cfg.unit
          budgetExpires := some (st.budgetExpires.getD (st.expiresAt.getD 0)) }, true)

def run (cfg : Config) (st : State) (xs : List Action) : State :=
  xs.foldl (fun s a => (step cfg s a).1) st

structure Invariant (cfg : Config) (st : State) : Prop where
  clockPos : 0 < st.now
  unredeemedClean :
    st.redeemed = false →
    st.redeemedBy = none ∧
    st.redeemedAt = none ∧
    st.localReady = false ∧
    st.hostedReady = false ∧
    st.activatedAt = none ∧
    st.expiresAt = none ∧
    st.forks = 0 ∧
    st.reservedCi = 0 ∧
    st.budgetExpires = none
  redeemedHasOwner : st.redeemed = true → ∃ u, st.redeemedBy = some u
  expiresMatchesActivated :
    (st.expiresAt = none ↔ st.activatedAt = none) ∧
    (∀ t, st.activatedAt = some t → st.expiresAt = some (t + cfg.period))
  bothReadyImpliesExpires : st.localReady = true → st.hostedReady = true → st.expiresAt ≠ none
  forksLeLimit : st.forks ≤ cfg.forkLimit
  forkCostLeSpendable : st.forks * cfg.unit ≤ cfg.forkSpendable
  reservedCiLeSpendable : st.reservedCi ≤ cfg.ciSpendable
  budgetExpiresConsistent :
    ∀ be, st.budgetExpires = some be →
      (st.expiresAt = none ∧ be = 0) ∨ st.expiresAt = some be

theorem fork_cost_of_le_limit (cfg : Config) {n : Nat} (h : n ≤ cfg.forkLimit) :
    n * cfg.unit ≤ cfg.forkSpendable := by
  have hmul : n * cfg.unit ≤ cfg.forkLimit * cfg.unit := Nat.mul_le_mul_right cfg.unit h
  exact Nat.le_trans hmul (Cost.limit_cost_le_spendable cfg.forkMicroUsd cfg.overhead)

theorem initial_invariant (cfg : Config) (startTime : Nat) (hPos : 0 < startTime) :
    Invariant cfg (initial startTime) := by
  refine
    { clockPos := hPos
      unredeemedClean := fun _ => by simp [initial]
      redeemedHasOwner := fun h => by simp [initial] at h
      expiresMatchesActivated := by simp [initial]
      bothReadyImpliesExpires := fun h _ => by simp [initial] at h
      forksLeLimit := Nat.zero_le _
      forkCostLeSpendable := by simp [initial]
      reservedCiLeSpendable := Nat.zero_le _
      budgetExpiresConsistent := fun _ h => by simp [initial] at h }

theorem step_preserves_invariant (cfg : Config) (st : State) (a : Action)
    (_hCfg : cfg.Valid) (hInv : Invariant cfg st) :
    Invariant cfg (step cfg st a).1 := by
  cases a with
  | advanceClock delta =>
    refine
      { clockPos := by simpa [step] using Nat.lt_of_lt_of_le hInv.clockPos (Nat.le_add_right st.now delta)
        unredeemedClean := hInv.unredeemedClean
        redeemedHasOwner := hInv.redeemedHasOwner
        expiresMatchesActivated := hInv.expiresMatchesActivated
        bothReadyImpliesExpires := hInv.bothReadyImpliesExpires
        forksLeLimit := hInv.forksLeLimit
        forkCostLeSpendable := hInv.forkCostLeSpendable
        reservedCiLeSpendable := hInv.reservedCiLeSpendable
        budgetExpiresConsistent := hInv.budgetExpiresConsistent }
  | redeem user approved member validCode =>
    simp only [step]
    split
    · next hCond =>
      have hNotRed : st.redeemed = false := by
        cases hr : st.redeemed <;> simp [hr] at hCond ⊢
      have hClean := hInv.unredeemedClean hNotRed
      refine
        { clockPos := hInv.clockPos
          unredeemedClean := fun h => by simp at h
          redeemedHasOwner := fun _ => ⟨user, rfl⟩
          expiresMatchesActivated := hInv.expiresMatchesActivated
          bothReadyImpliesExpires := fun h _ => by simp [hClean.2.2.1] at h
          forksLeLimit := hInv.forksLeLimit
          forkCostLeSpendable := hInv.forkCostLeSpendable
          reservedCiLeSpendable := hInv.reservedCiLeSpendable
          budgetExpiresConsistent := hInv.budgetExpiresConsistent }
    · exact hInv
  | recordCheck kind approved authorized =>
    simp only [step]
    split
    · exact hInv
    · next hGuard =>
      have hRed : st.redeemed = true := by
        cases hr : st.redeemed <;> simp [hr] at hGuard ⊢
      have hExpNone : st.expiresAt = none := by
        cases he : st.expiresAt <;> simp [he] at hGuard ⊢
      split
      · exact hInv
      · split
        · cases kind <;>
          exact
            { clockPos := hInv.clockPos
              unredeemedClean := fun h => by simp [markCheck, hRed] at h
              redeemedHasOwner := fun _ => hInv.redeemedHasOwner hRed
              expiresMatchesActivated := by
                constructor
                · simp
                · intro t ht
                  cases ht
                  rfl
              bothReadyImpliesExpires := fun _ _ => by simp
              forksLeLimit := hInv.forksLeLimit
              forkCostLeSpendable := hInv.forkCostLeSpendable
              reservedCiLeSpendable := hInv.reservedCiLeSpendable
              budgetExpiresConsistent := fun be hbe => by
                right
                cases hOld : st.budgetExpires with
                | none => simp [pinBudgetExpiry, hOld] at hbe
                | some v =>
                  have hCons := hInv.budgetExpiresConsistent v hOld
                  rcases hCons with ⟨_, rfl⟩ | hExpSome
                  · simp [pinBudgetExpiry, hOld] at hbe
                    exact congrArg some hbe
                  · simp [hExpNone] at hExpSome }
        · next hNotOther =>
          cases kind with
          | localAgent =>
            have hHostFalse : st.hostedReady = false := by
              cases hh : st.hostedReady <;> simp [otherCheck, hh] at hNotOther ⊢
            exact
              { clockPos := hInv.clockPos
                unredeemedClean := fun h => by simp [markCheck, hRed] at h
                redeemedHasOwner := fun _ => hInv.redeemedHasOwner hRed
                expiresMatchesActivated := hInv.expiresMatchesActivated
                bothReadyImpliesExpires := fun _ hh => by simp [markCheck, hHostFalse] at hh
                forksLeLimit := hInv.forksLeLimit
                forkCostLeSpendable := hInv.forkCostLeSpendable
                reservedCiLeSpendable := hInv.reservedCiLeSpendable
                budgetExpiresConsistent := hInv.budgetExpiresConsistent }
          | hostedGitHub =>
            have hLocFalse : st.localReady = false := by
              cases hl : st.localReady <;> simp [otherCheck, hl] at hNotOther ⊢
            exact
              { clockPos := hInv.clockPos
                unredeemedClean := fun h => by simp [markCheck, hRed] at h
                redeemedHasOwner := fun _ => hInv.redeemedHasOwner hRed
                expiresMatchesActivated := hInv.expiresMatchesActivated
                bothReadyImpliesExpires := fun hl _ => by simp [markCheck, hLocFalse] at hl
                forksLeLimit := hInv.forksLeLimit
                forkCostLeSpendable := hInv.forkCostLeSpendable
                reservedCiLeSpendable := hInv.reservedCiLeSpendable
                budgetExpiresConsistent := hInv.budgetExpiresConsistent }
  | activate approved operator =>
    simp only [step]
    split
    · exact hInv
    · next hGuard =>
      have hRed : st.redeemed = true := by
        cases hr : st.redeemed <;> simp [hr] at hGuard ⊢
      have hExpNone : st.expiresAt = none := by
        cases he : st.expiresAt <;> simp [he] at hGuard ⊢
      refine
        { clockPos := hInv.clockPos
          unredeemedClean := fun h => by simp [hRed] at h
          redeemedHasOwner := hInv.redeemedHasOwner
          expiresMatchesActivated := by
            constructor
            · simp
            · intro t ht
              cases ht
              rfl
          bothReadyImpliesExpires := fun _ _ => by simp
          forksLeLimit := hInv.forksLeLimit
          forkCostLeSpendable := hInv.forkCostLeSpendable
          reservedCiLeSpendable := hInv.reservedCiLeSpendable
          budgetExpiresConsistent := fun be hbe => by
            right
            cases hOld : st.budgetExpires with
            | none => simp [pinBudgetExpiry, hOld] at hbe
            | some v =>
              have hCons := hInv.budgetExpiresConsistent v hOld
              rcases hCons with ⟨_, rfl⟩ | hExpSome
              · simp [pinBudgetExpiry, hOld] at hbe
                exact congrArg some hbe
              · simp [hExpNone] at hExpSome }
  | reserveFork approved member repoMatch =>
    simp only [step]
    split
    · exact hInv
    · next hCond =>
      have hRed : st.redeemed = true := by
        cases hr : st.redeemed <;> simp [fundingActive, hr] at hCond ⊢
      have hLt : st.forks < cfg.forkLimit := by
        cases hDec : decide (st.forks < cfg.forkLimit)
        · simp [hDec] at hCond
        · exact of_decide_eq_true hDec
      have hLe : st.forks + 1 ≤ cfg.forkLimit := Nat.succ_le_of_lt hLt
      refine
        { clockPos := hInv.clockPos
          unredeemedClean := fun h => by simp [hRed] at h
          redeemedHasOwner := hInv.redeemedHasOwner
          expiresMatchesActivated := hInv.expiresMatchesActivated
          bothReadyImpliesExpires := hInv.bothReadyImpliesExpires
          forksLeLimit := hLe
          forkCostLeSpendable := fork_cost_of_le_limit cfg hLe
          reservedCiLeSpendable := hInv.reservedCiLeSpendable
          budgetExpiresConsistent := hInv.budgetExpiresConsistent }
  | reserveCiCheck approved member repoMatch =>
    simp only [step]
    split
    · exact hInv
    · next hCond =>
      have hRed : st.redeemed = true := by
        cases hr : st.redeemed <;> simp [fundingActive, hr] at hCond ⊢
      have hCostLe : st.reservedCi + cfg.unit ≤ cfg.ciSpendable := by
        cases hDec : decide (st.reservedCi + cfg.unit ≤ cfg.ciSpendable)
        · simp [hDec] at hCond
        · exact of_decide_eq_true hDec
      refine
        { clockPos := hInv.clockPos
          unredeemedClean := fun h => by simp [hRed] at h
          redeemedHasOwner := hInv.redeemedHasOwner
          expiresMatchesActivated := hInv.expiresMatchesActivated
          bothReadyImpliesExpires := hInv.bothReadyImpliesExpires
          forksLeLimit := hInv.forksLeLimit
          forkCostLeSpendable := hInv.forkCostLeSpendable
          reservedCiLeSpendable := hCostLe
          budgetExpiresConsistent := fun be hbe => by
            simp only [Option.some.injEq] at hbe
            cases hOld : st.budgetExpires with
            | none =>
              cases hExp : st.expiresAt with
              | none =>
                left
                simp [hOld, hExp] at hbe
                exact ⟨rfl, hbe.symm⟩
              | some exp =>
                right
                simp [hOld, hExp] at hbe
                exact congrArg some hbe
            | some v =>
              simp [hOld] at hbe
              subst hbe
              exact hInv.budgetExpiresConsistent v hOld }

theorem run_preserves_invariant (cfg : Config) (st : State) (xs : List Action)
    (hCfg : cfg.Valid) (hInv : Invariant cfg st) :
    Invariant cfg (run cfg st xs) := by
  induction xs generalizing st with
  | nil => exact hInv
  | cons a rest ih =>
    exact ih (step cfg st a).1 (step_preserves_invariant cfg st a hCfg hInv)

theorem phase_monotone_step (cfg : Config) (st : State) (a : Action)
    (hCfg : cfg.Valid) (_hInv : Invariant cfg st) :
    phaseRank (phase cfg st) ≤ phaseRank (phase cfg (step cfg st a).1) := by
  cases a with
  | advanceClock delta =>
    unfold step phase effectiveExpires pendingExpired
    cases hr : st.redeemed
    · simp only [Bool.not_false, ↓reduceIte]
      split <;> split <;> simp [phaseRank] <;> omega
    · simp only [Bool.not_true, Bool.false_eq_true, ↓reduceIte, Bool.true_and]
      cases he : st.expiresAt with
      | none =>
        cases hab : cfg.activateBy with
        | none => simp [phaseRank]
        | some ab =>
          simp only
          by_cases h1 : ab ≤ st.now
          · have h2 : ab ≤ st.now + delta := Nat.le_trans h1 (Nat.le_add_right _ _)
            have hNotLt1 : ¬(st.now < ab) := by omega
            have hNotLt2 : ¬(st.now + delta < ab) := by omega
            simp [h1, h2, hNotLt1, hNotLt2, phaseRank]
          · by_cases h2 : ab ≤ st.now + delta
            · have hNotLt : ¬(st.now + delta < ab) := by omega
              simp [h1, h2, hNotLt, phaseRank]
            · simp [h1, h2, phaseRank]
      | some exp =>
        simp only [Bool.false_eq_true, ↓reduceIte]
        split <;> split <;> simp [phaseRank] <;> omega
  | redeem user approved member validCode =>
    simp only [step]
    split
    · next hCond =>
      have hNotRed : st.redeemed = false := by
        cases hr : st.redeemed <;> simp [hr] at hCond ⊢
      have hLtRedeem : st.now < cfg.redeemBy := by
        cases hDec : decide (st.now < cfg.redeemBy)
        · simp [hDec] at hCond
        · exact of_decide_eq_true hDec
      have hBefore : phase cfg st = .unredeemed := by
        simp [phase, hNotRed, hLtRedeem]
      rw [hBefore]
      simp [phaseRank]
    · exact Nat.le_refl _
  | recordCheck kind approved authorized =>
    simp only [step]
    split
    · exact Nat.le_refl _
    · next hGuard =>
      have hRed : st.redeemed = true := by
        cases hr : st.redeemed <;> simp [hr] at hGuard ⊢
      have hExpNone : st.expiresAt = none := by
        cases he : st.expiresAt <;> simp [he] at hGuard ⊢
      have hNotPending : pendingExpired cfg none st.now = false := by
        cases hp : pendingExpired cfg none st.now <;> simp [hp] at hGuard ⊢
      have hBefore : phase cfg st = .pendingActivation := by
        simp [phase, effectiveExpires, hRed, hExpNone, hNotPending]
      split
      · exact Nat.le_refl _
      · split
        · rw [hBefore]
          have hLt : st.now < st.now + cfg.period := Nat.lt_add_of_pos_right hCfg.periodPos
          cases kind <;> simp [phase, effectiveExpires, pendingExpired, markCheck, hRed, hLt, phaseRank]
        · rw [hBefore]
          cases kind <;> simp [phase, effectiveExpires, markCheck, hRed, hExpNone, hNotPending, phaseRank]
  | activate approved operator =>
    simp only [step]
    split
    · exact Nat.le_refl _
    · next hGuard =>
      have hRed : st.redeemed = true := by
        cases hr : st.redeemed <;> simp [hr] at hGuard ⊢
      have hExpNone : st.expiresAt = none := by
        cases he : st.expiresAt <;> simp [he] at hGuard ⊢
      have hNotPending : pendingExpired cfg none st.now = false := by
        cases hp : pendingExpired cfg none st.now <;> simp [hp] at hGuard ⊢
      have hBefore : phase cfg st = .pendingActivation := by
        simp [phase, effectiveExpires, hRed, hExpNone, hNotPending]
      rw [hBefore]
      have hLt : st.now < st.now + cfg.period := Nat.lt_add_of_pos_right hCfg.periodPos
      simp [phase, effectiveExpires, pendingExpired, hRed, hLt, phaseRank]
  | reserveFork approved member repoMatch =>
    simp only [step]
    split
    · exact Nat.le_refl _
    · simp [phase, effectiveExpires, pendingExpired]
  | reserveCiCheck approved member repoMatch =>
    simp only [step]
    split
    · exact Nat.le_refl _
    · simp [phase, effectiveExpires, pendingExpired]

theorem phase_monotone_run (cfg : Config) (st : State) (xs : List Action)
    (hCfg : cfg.Valid) (hInv : Invariant cfg st) :
    phaseRank (phase cfg st) ≤ phaseRank (phase cfg (run cfg st xs)) := by
  induction xs generalizing st with
  | nil => exact Nat.le_refl _
  | cons a rest ih =>
    have hStep := phase_monotone_step cfg st a hCfg hInv
    have hNextInv := step_preserves_invariant cfg st a hCfg hInv
    exact Nat.le_trans hStep (ih (step cfg st a).1 hNextInv)

theorem expired_is_absorbing (cfg : Config) (st : State) (xs : List Action)
    (hCfg : cfg.Valid) (hInv : Invariant cfg st) (hExp : phase cfg st = .expired) :
    phase cfg (run cfg st xs) = .expired := by
  have hMono := phase_monotone_run cfg st xs hCfg hInv
  rw [hExp] at hMono
  cases hEnd : phase cfg (run cfg st xs) <;> simp [hEnd, phaseRank] at hMono ⊢

theorem active_never_regresses_to_pending (cfg : Config) (st : State) (xs : List Action)
    (hCfg : cfg.Valid) (hInv : Invariant cfg st) (hAct : phase cfg st = .active) :
    phase cfg (run cfg st xs) ≠ .pendingActivation := by
  have hMono := phase_monotone_run cfg st xs hCfg hInv
  rw [hAct] at hMono
  intro hPend
  rw [hPend] at hMono
  simp [phaseRank] at hMono

theorem single_use_redemption (cfg : Config) (st : State) (user : Nat)
    (approved member validCode : Bool) (hRed : st.redeemed = true) :
    (step cfg st (.redeem user approved member validCode)).2 = false ∧
    (step cfg st (.redeem user approved member validCode)).1 = st := by
  simp [step, hRed]

theorem redeemed_owner_immutable_step (cfg : Config) (st : State) (a : Action)
    (hRed : st.redeemed = true) :
    (step cfg st a).1.redeemed = true ∧ (step cfg st a).1.redeemedBy = st.redeemedBy := by
  cases a with
  | advanceClock _ => simp [step, hRed]
  | redeem _ _ _ _ => simp [step, hRed]
  | recordCheck kind _ _ =>
    simp only [step]
    split
    · exact ⟨hRed, rfl⟩
    · split
      · exact ⟨hRed, rfl⟩
      · split <;> cases kind <;> simp [markCheck, hRed]
  | activate _ _ =>
    simp only [step]
    split <;> exact ⟨hRed, rfl⟩
  | reserveFork _ _ _ =>
    simp only [step]
    split <;> exact ⟨hRed, rfl⟩
  | reserveCiCheck _ _ _ =>
    simp only [step]
    split <;> exact ⟨hRed, rfl⟩

theorem redeemed_owner_immutable (cfg : Config) (st : State) (xs : List Action)
    (hRed : st.redeemed = true) :
    (run cfg st xs).redeemed = true ∧ (run cfg st xs).redeemedBy = st.redeemedBy := by
  induction xs generalizing st with
  | nil => exact ⟨hRed, rfl⟩
  | cons a rest ih =>
    have hStep := redeemed_owner_immutable_step cfg st a hRed
    have hRest := ih (step cfg st a).1 hStep.1
    exact ⟨hRest.1, hRest.2.trans hStep.2⟩

theorem deferred_clock_single_check_keeps_none (cfg : Config) (st : State)
    (kind : CheckKind) (approved authorized : Bool)
    (hExp : st.expiresAt = none) (hLocal : st.localReady = false) (hHosted : st.hostedReady = false) :
    (step cfg st (.recordCheck kind approved authorized)).1.expiresAt = none := by
  cases kind <;> simp only [step, hasCheck, otherCheck, markCheck, hExp, hLocal, hHosted] <;>
    split <;> simp [hExp]

theorem deferred_clock_both_checks_activates (cfg : Config) (st : State)
    (kind : CheckKind)
    (hRed : st.redeemed = true)
    (hExp : st.expiresAt = none)
    (hNotPending : pendingExpired cfg none st.now = false)
    (hReady :
      (kind = .localAgent ∧ st.localReady = false ∧ st.hostedReady = true) ∨
      (kind = .hostedGitHub ∧ st.hostedReady = false ∧ st.localReady = true)) :
    (step cfg st (.recordCheck kind true true)).2 = true ∧
    (step cfg st (.recordCheck kind true true)).1.activatedAt = some st.now ∧
    (step cfg st (.recordCheck kind true true)).1.expiresAt = some (st.now + cfg.period) := by
  rcases hReady with ⟨rfl, hL, hH⟩ | ⟨rfl, hH, hL⟩ <;>
    simp [step, hasCheck, otherCheck, markCheck, hRed, hExp, hNotPending, hL, hH]

theorem deferred_clock_operator_activates (cfg : Config) (st : State)
    (hRed : st.redeemed = true)
    (hExp : st.expiresAt = none)
    (hNotPending : pendingExpired cfg none st.now = false) :
    (step cfg st (.activate true true)).2 = true ∧
    (step cfg st (.activate true true)).1.activatedAt = some st.now ∧
    (step cfg st (.activate true true)).1.expiresAt = some (st.now + cfg.period) := by
  simp [step, hRed, hExp, hNotPending]

theorem expires_immutable_step (cfg : Config) (st : State) (a : Action) (exp : Nat)
    (hExp : st.expiresAt = some exp) :
    (step cfg st a).1.expiresAt = some exp := by
  cases a with
  | advanceClock _ => simp [step, hExp]
  | redeem _ _ _ _ =>
    simp only [step]
    split <;> simp [hExp]
  | recordCheck _ _ _ => simp [step, hExp]
  | activate _ _ => simp [step, hExp]
  | reserveFork _ _ _ =>
    simp only [step]
    split <;> simp [hExp]
  | reserveCiCheck _ _ _ =>
    simp only [step]
    split <;> simp [hExp]

theorem expires_immutable_once_set (cfg : Config) (st : State) (xs : List Action) (exp : Nat)
    (hExp : st.expiresAt = some exp) :
    (run cfg st xs).expiresAt = some exp := by
  induction xs generalizing st with
  | nil => exact hExp
  | cons a rest ih =>
    exact ih (step cfg st a).1 (expires_immutable_step cfg st a exp hExp)

theorem pending_expiry_blocks_recordCheck (cfg : Config) (st : State) (ab : Nat)
    (kind : CheckKind) (approved authorized : Bool)
    (hAb : cfg.activateBy = some ab) (hNow : ab ≤ st.now) (hExp : st.expiresAt = none) :
    (step cfg st (.recordCheck kind approved authorized)).2 = false := by
  simp [step, pendingExpired, hAb, hNow, hExp]

theorem pending_expiry_blocks_activate (cfg : Config) (st : State) (ab : Nat)
    (approved operator : Bool)
    (hAb : cfg.activateBy = some ab) (hNow : ab ≤ st.now) (hExp : st.expiresAt = none) :
    (step cfg st (.activate approved operator)).2 = false := by
  simp [step, pendingExpired, hAb, hNow, hExp]

theorem pending_expiry_blocks_reserveFork (cfg : Config) (st : State) (ab : Nat)
    (approved member repoMatch : Bool)
    (hAb : cfg.activateBy = some ab) (hNow : ab ≤ st.now) (hExp : st.expiresAt = none) :
    (step cfg st (.reserveFork approved member repoMatch)).2 = false := by
  simp [step, fundingActive, pendingExpired, hAb, hNow, hExp]

theorem pending_expiry_blocks_reserveCiCheck (cfg : Config) (st : State) (ab : Nat)
    (approved member repoMatch : Bool)
    (hAb : cfg.activateBy = some ab) (hNow : ab ≤ st.now) (hExp : st.expiresAt = none) :
    (step cfg st (.reserveCiCheck approved member repoMatch)).2 = false := by
  simp [step, fundingActive, pendingExpired, hAb, hNow, hExp]

theorem active_expiry_blocks_reserveFork (cfg : Config) (st : State) (exp : Nat)
    (approved member repoMatch : Bool)
    (hExp : st.expiresAt = some exp) (hNow : exp ≤ st.now) :
    (step cfg st (.reserveFork approved member repoMatch)).2 = false := by
  have hNotLt : ¬(st.now < exp) := Nat.not_lt.mpr hNow
  simp [step, fundingActive, hExp, hNotLt]

theorem fork_overrun_blocked (cfg : Config) (st : State) (w : Nat)
    (approved member repoMatch : Bool)
    (hWin : st.expiresAt.or cfg.activateBy = some w)
    (hShort : w < st.now + cfg.forkWindow) :
    (step cfg st (.reserveFork approved member repoMatch)).2 = false := by
  have hNotLe : ¬(st.now + cfg.forkWindow ≤ w) := Nat.not_le.mpr hShort
  have hNoFit : fitsWindow cfg st = false := by
    simp [fitsWindow, hWin, hNotLe]
  simp [step, hNoFit]

theorem fork_count_never_exceeds_limit (cfg : Config) (startTime : Nat) (xs : List Action)
    (hCfg : cfg.Valid) (hPos : 0 < startTime) :
    (run cfg (initial startTime) xs).forks ≤ cfg.forkLimit :=
  (run_preserves_invariant cfg (initial startTime) xs hCfg (initial_invariant cfg startTime hPos)).forksLeLimit

theorem fork_spend_never_exceeds_spendable (cfg : Config) (startTime : Nat) (xs : List Action)
    (hCfg : cfg.Valid) (hPos : 0 < startTime) :
    (run cfg (initial startTime) xs).forks * cfg.unit ≤ cfg.forkSpendable :=
  (run_preserves_invariant cfg (initial startTime) xs hCfg (initial_invariant cfg startTime hPos)).forkCostLeSpendable

theorem ci_reserved_never_exceeds_spendable (cfg : Config) (startTime : Nat) (xs : List Action)
    (hCfg : cfg.Valid) (hPos : 0 < startTime) :
    (run cfg (initial startTime) xs).reservedCi ≤ cfg.ciSpendable :=
  (run_preserves_invariant cfg (initial startTime) xs hCfg (initial_invariant cfg startTime hPos)).reservedCiLeSpendable

theorem counts_monotone_step (cfg : Config) (st : State) (a : Action) :
    st.forks ≤ (step cfg st a).1.forks ∧ st.reservedCi ≤ (step cfg st a).1.reservedCi := by
  cases a with
  | advanceClock _ => exact ⟨Nat.le_refl _, Nat.le_refl _⟩
  | redeem _ _ _ _ =>
    simp only [step]
    split <;> exact ⟨Nat.le_refl _, Nat.le_refl _⟩
  | recordCheck kind _ _ =>
    simp only [step]
    split
    · exact ⟨Nat.le_refl _, Nat.le_refl _⟩
    · split
      · exact ⟨Nat.le_refl _, Nat.le_refl _⟩
      · split <;> cases kind <;> simp [markCheck]
  | activate _ _ =>
    simp only [step]
    split <;> exact ⟨Nat.le_refl _, Nat.le_refl _⟩
  | reserveFork _ _ _ =>
    simp only [step]
    split
    · exact ⟨Nat.le_refl _, Nat.le_refl _⟩
    · exact ⟨Nat.le_succ _, Nat.le_refl _⟩
  | reserveCiCheck _ _ _ =>
    simp only [step]
    split
    · exact ⟨Nat.le_refl _, Nat.le_refl _⟩
    · exact ⟨Nat.le_refl _, Nat.le_add_right _ _⟩

theorem forks_and_ci_monotone (cfg : Config) (st : State) (xs : List Action) :
    st.forks ≤ (run cfg st xs).forks ∧ st.reservedCi ≤ (run cfg st xs).reservedCi := by
  induction xs generalizing st with
  | nil => exact ⟨Nat.le_refl _, Nat.le_refl _⟩
  | cons a rest ih =>
    have h1 := counts_monotone_step cfg st a
    have h2 := ih (step cfg st a).1
    exact ⟨Nat.le_trans h1.1 h2.1, Nat.le_trans h1.2 h2.2⟩

theorem budget_expiry_always_aligned (cfg : Config) (st : State) (be : Nat)
    (hInv : Invariant cfg st) (hBe : st.budgetExpires = some be) :
    be = st.expiresAt.getD 0 := by
  rcases hInv.budgetExpiresConsistent be hBe with ⟨hNone, hZero⟩ | hSome
  · simp [hNone, hZero]
  · simp [hSome]

theorem unapproved_repo_blocks_all_mutations (cfg : Config) (st : State) (user : Nat)
    (kind : CheckKind) (member validCode authorized operator repoMatch : Bool) :
    (step cfg st (.redeem user false member validCode)).2 = false ∧
    (step cfg st (.recordCheck kind false authorized)).2 = false ∧
    (step cfg st (.activate false operator)).2 = false ∧
    (step cfg st (.reserveFork false member repoMatch)).2 = false ∧
    (step cfg st (.reserveCiCheck false member repoMatch)).2 = false := by
  simp [step, fundingActive]

-- Executable golden trace vectors for differential verification against TypeScript.
def dayMs : Nat := 86_400_000
def startMs : Nat := 1_797_537_600_000

def pilotConfig (activateBy : Option Nat) (multiplier : Nat) : Config :=
  { redeemBy := startMs + dayMs
    activateBy := activateBy
    period := Cost.periodMs
    forkWindow := Cost.forkWindowMs
    overhead := 3000
    forkMicroUsd := 94200 * multiplier
    ciMicroUsd := 94200 * multiplier }

def observeStep (cfg : Config) (acc : State × List Nat) (a : Action) : State × List Nat :=
  let (st', ok) := step cfg acc.1 a
  let entry :=
    [ ok.toNat
    , phaseRank (phase cfg st')
    , st'.localReady.toNat
    , st'.hostedReady.toNat
    , st'.expiresAt.isSome.toNat
    , st'.forks
    , st'.reservedCi / cfg.unit
    , (canStart cfg st').toNat
    ]
  (st', acc.2 ++ entry)

def runTrace (cfg : Config) (xs : List Action) : List Nat :=
  (xs.foldl (observeStep cfg) (initial startMs, [])).2

def traceLocalThenHosted : List Action :=
  [ .redeem 1 true false true
  , .redeem 1 true true false
  , .redeem 1 true true true
  , .redeem 2 true true true
  , .advanceClock (2 * dayMs)
  , .recordCheck .localAgent true true
  , .recordCheck .localAgent true true
  , .advanceClock (5 * dayMs)
  , .recordCheck .hostedGitHub true true
  , .activate true true
  , .reserveFork true true true
  , .reserveFork true true true
  , .advanceClock (Cost.periodMs - Cost.forkWindowMs + 1)
  , .reserveFork true true true
  , .advanceClock Cost.forkWindowMs
  , .reserveFork true true true
  ]

def traceHostedThenLocalWithPreCi : List Action :=
  [ .redeem 1 true true true
  , .reserveFork true true true
  , .reserveCiCheck true true true
  , .recordCheck .hostedGitHub true true
  , .advanceClock (3 * dayMs)
  , .recordCheck .localAgent true true
  , .reserveFork true true true
  , .reserveCiCheck true true true
  , .reserveFork true true true
  , .reserveCiCheck true true true
  ]

def tracePendingExpiry : List Action :=
  [ .redeem 1 true true true
  , .advanceClock (3 * dayMs - 600_000)
  , .reserveFork true true true
  , .advanceClock 600_000
  , .recordCheck .localAgent true true
  , .activate true true
  , .reserveFork true true true
  , .reserveCiCheck true true true
  ]

def traceOperatorAndWithdrawal : List Action :=
  [ .redeem 1 true true true
  , .activate true false
  , .advanceClock (2 * dayMs)
  , .activate true true
  , .recordCheck .localAgent true true
  , .reserveFork false true true
  , .reserveFork true true false
  , .reserveFork true true true
  ]

def vectors : List Nat :=
  runTrace (pilotConfig none 1) traceLocalThenHosted ++
  runTrace (pilotConfig none 2) traceHostedThenLocalWithPreCi ++
  runTrace (pilotConfig (some (startMs + 3 * dayMs)) 1) tracePendingExpiry ++
  runTrace (pilotConfig (some (startMs + 10 * dayMs)) 1) traceOperatorAndWithdrawal

end CloudGifts
