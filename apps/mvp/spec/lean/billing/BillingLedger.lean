import Pricing

/-!
Stateful Postgres billing ledger, Stripe Checkout settlement, admin credit grant,
cloud fork lease reservation/settlement, sandbox generation metering, and compute
access model for:
- `apps/mvp/worker/billing/BillingStore.vibe`
- `apps/mvp/worker/billing/BillingFlows.vibe`
- `apps/mvp/worker/billing/ComputeAccess.vibe`
- `apps/mvp/src/features/billing/contract.ts`
-/
namespace BillingLedger

inductive CreditKind where
  | topup
  | adminGrant
  | refund
  deriving DecidableEq, Repr

inductive CheckoutStatus where
  | pending
  | completed
  | expired
  | canceled
  deriving DecidableEq, Repr

structure CheckoutSession where
  personId : Nat
  amount : Nat
  status : CheckoutStatus
  deriving DecidableEq, Repr

inductive LeaseState where
  | heldPaid (reserved : Nat)
  | heldSponsored (quoted : Nat)
  | closed
  deriving DecidableEq, Repr

structure LeaseKey where
  personId : Nat
  leaseId : Nat
  deriving DecidableEq, Repr

structure SandboxGen where
  personId : Nat
  inst : Pricing.Instance
  paidMode : Bool
  billedSeconds : Nat
  billedMicroUsd : Nat
  deriving DecidableEq, Repr

structure Account where
  balance : Nat := 0
  purchased : Nat := 0
  spent : Nat := 0
  grants : Nat := 0
  manualRefunds : Nat := 0
  sponsoredUsage : Nat := 0
  ledgerSum : Int := 0
  deriving DecidableEq, Repr

def Account.empty : Account := {}

structure State where
  accounts : Nat → Account
  usedKeys : List Nat
  checkouts : Nat → Option CheckoutSession
  leases : List (LeaseKey × LeaseState)
  gens : Nat → Option SandboxGen
  ownerId : Option Nat

def initial : State :=
  { accounts := fun _ => Account.empty
    usedKeys := []
    checkouts := fun _ => none
    leases := []
    gens := fun _ => none
    ownerId := none }

def updateAccount (st : State) (p : Nat) (f : Account → Account) : State :=
  { st with accounts := fun q => if q == p then f (st.accounts q) else st.accounts q }

def updateCheckout (st : State) (sid : Nat) (v : Option CheckoutSession) : State :=
  { st with checkouts := fun s => if s == sid then v else st.checkouts s }

def updateGen (st : State) (gid : Nat) (v : Option SandboxGen) : State :=
  { st with gens := fun g => if g == gid then v else st.gens g }

def isOwner (st : State) (p : Nat) : Bool :=
  st.ownerId == some p

def lookupLease : List (LeaseKey × LeaseState) → LeaseKey → Option LeaseState
  | [], _ => none
  | (k', v) :: rest, k => if k' == k then some v else lookupLease rest k

def setLease : List (LeaseKey × LeaseState) → LeaseKey → LeaseState → List (LeaseKey × LeaseState)
  | [], k, v => [(k, v)]
  | (k', v') :: rest, k, v =>
    if k' == k then (k, v) :: rest else (k', v') :: setLease rest k v

def holdValue (p : Nat) : LeaseKey × LeaseState → Nat
  | (k, .heldPaid r) => if k.personId == p then r else 0
  | _ => 0

def openPaidHolds (leases : List (LeaseKey × LeaseState)) (p : Nat) : Nat :=
  leases.foldr (fun e acc => holdValue p e + acc) 0

def settledSpend (st : State) (p : Nat) : Nat :=
  (st.accounts p).spent - openPaidHolds st.leases p

inductive AccessMode where
  | deployment
  | paid
  | none
  deriving DecidableEq, Repr

def accessModeRank : AccessMode → Nat
  | .none => 0
  | .paid => 1
  | .deployment => 2

def computeAccess (st : State) (p : Nat) (isMember : Bool) : AccessMode :=
  if isOwner st p || isMember then .deployment
  else if Pricing.minAdmitMicroUsd ≤ (st.accounts p).balance then .paid
  else .none

def canAdmit (st : State) (p : Nat) (isMember : Bool) : Bool :=
  computeAccess st p isMember != .none

inductive Outcome where
  | applied (balance : Nat)
  | noop (balance : Nat)
  | leaseStatus (code : Nat)
  | genCharge (paid : Bool) (charged : Nat) (balance : Nat) (exhausted : Bool)
  | ok
  deriving DecidableEq, Repr

inductive Action where
  | recordCheckout (sessionId personId amount : Nat)
  | expireCheckout (sessionId : Nat)
  | applyCredit (personId : Nat) (kind : CreditKind) (amount key : Nat) (checkoutSessionId : Option Nat)
  | holdLease (personId leaseId seconds : Nat)
  | settleLease (personId leaseId seconds used : Nat)
  | seedLegacyHold (personId leaseId reserved : Nat) (sponsored : Bool)
  | createGen (genId personId : Nat) (inst : Pricing.Instance) (paidMode : Bool)
  | settleGen (genId elapsedSeconds : Nat)
  | setOwner (newOwner : Option Nat)
  deriving DecidableEq, Repr

def applyCreditAccount (kind : CreditKind) (amount : Nat) (a : Account) : Account :=
  { a with
      balance := a.balance + amount
      purchased := match kind with | .topup => a.purchased + amount | _ => a.purchased
      grants := match kind with | .adminGrant => a.grants + amount | _ => a.grants
      manualRefunds := match kind with | .refund => a.manualRefunds + amount | _ => a.manualRefunds
      ledgerSum := a.ledgerSum + (amount : Int) }

def checkoutEligible (st : State) (pid amount : Nat) : Option Nat → Bool
  | none => true
  | some sid =>
    match st.checkouts sid with
    | some cs => cs.status == .pending && cs.personId == pid && cs.amount == amount
    | none => false

def completeCheckout (st : State) : Option Nat → State
  | none => st
  | some sid =>
    match st.checkouts sid with
    | some cs => updateCheckout st sid (some { cs with status := .completed })
    | none => st

def step (st : State) : Action → State × Outcome
  | .recordCheckout sid pid amount =>
    if amount == 0 then (st, .ok)
    else
      match st.checkouts sid with
      | some _ => (st, .ok)
      | none => (updateCheckout st sid (some { personId := pid, amount := amount, status := .pending }), .ok)
  | .expireCheckout sid =>
    match st.checkouts sid with
    | some cs =>
      if cs.status == .pending then
        (updateCheckout st sid (some { cs with status := .expired }), .ok)
      else (st, .ok)
    | none => (st, .ok)
  | .applyCredit pid kind amount key csOpt =>
    let acct := st.accounts pid
    if amount == 0 then
      (st, .noop acct.balance)
    else if st.usedKeys.elem key then
      (st, .noop acct.balance)
    else if !checkoutEligible st pid amount csOpt then
      (st, .noop acct.balance)
    else
      let st1 := updateAccount st pid (applyCreditAccount kind amount)
      let st2 := { st1 with usedKeys := key :: st1.usedKeys }
      let st3 := completeCheckout st2 csOpt
      (st3, .applied (acct.balance + amount))
  | .holdLease pid lid seconds =>
    if !Pricing.validLeaseDuration seconds then
      (st, .leaseStatus 400)
    else
      let lk : LeaseKey := { personId := pid, leaseId := lid }
      let maximum := Pricing.cloudForkCharge seconds
      match lookupLease st.leases lk with
      | some .closed => (st, .leaseStatus 409)
      | some (.heldPaid reserved) =>
        if Pricing.quoteMatchesDuration seconds reserved then (st, .leaseStatus 200)
        else (st, .leaseStatus 409)
      | some (.heldSponsored quoted) =>
        if Pricing.quoteMatchesDuration seconds quoted then (st, .leaseStatus 200)
        else (st, .leaseStatus 409)
      | none =>
        if isOwner st pid then
          ({ st with leases := setLease st.leases lk (.heldSponsored maximum) }, .leaseStatus 200)
        else
          let acct := st.accounts pid
          let minReq := max maximum Pricing.minAdmitMicroUsd
          if acct.balance < minReq then
            (st, .leaseStatus 402)
          else
            let st1 := updateAccount st pid fun a =>
              { a with
                  balance := a.balance - maximum
                  spent := a.spent + maximum
                  ledgerSum := a.ledgerSum - (maximum : Int) }
            ({ st1 with leases := setLease st1.leases lk (.heldPaid maximum) }, .leaseStatus 200)
  | .settleLease pid lid seconds used =>
    if !Pricing.validLeaseDuration seconds || seconds < used then
      (st, .leaseStatus 400)
    else
      let lk : LeaseKey := { personId := pid, leaseId := lid }
      match lookupLease st.leases lk with
      | some .closed => (st, .leaseStatus 200)
      | some (.heldSponsored quoted) =>
        if !Pricing.quoteMatchesDuration seconds quoted then
          (st, .leaseStatus 409)
        else
          let cost := Pricing.proratedCharge quoted used seconds
          let st1 := updateAccount st pid fun a =>
            { a with sponsoredUsage := a.sponsoredUsage + cost }
          ({ st1 with leases := setLease st1.leases lk .closed }, .leaseStatus 200)
      | some (.heldPaid reserved) =>
        if !Pricing.quoteMatchesDuration seconds reserved then
          (st, .leaseStatus 409)
        else
          let refund := Pricing.leaseRefund reserved used seconds
          let st1 := updateAccount st pid fun a =>
            { a with
                balance := a.balance + refund
                spent := a.spent - refund
                ledgerSum := a.ledgerSum + (refund : Int) }
          ({ st1 with leases := setLease st1.leases lk .closed }, .leaseStatus 200)
      | none =>
        ({ st with leases := setLease st.leases lk .closed }, .leaseStatus 200)
  | .seedLegacyHold pid lid reserved sponsored =>
    let lk : LeaseKey := { personId := pid, leaseId := lid }
    let validQuote := Pricing.quoteMatchesDuration 900 reserved || Pricing.quoteMatchesDuration 3600 reserved
    if !validQuote then (st, .ok)
    else
      match lookupLease st.leases lk with
      | some _ => (st, .ok)
      | none =>
        if sponsored then
          ({ st with leases := setLease st.leases lk (.heldSponsored reserved) }, .ok)
        else
          let acct := st.accounts pid
          if acct.balance < reserved then (st, .ok)
          else
            let st1 := updateAccount st pid fun a =>
              { a with
                  balance := a.balance - reserved
                  spent := a.spent + reserved
                  ledgerSum := a.ledgerSum - (reserved : Int) }
            ({ st1 with leases := setLease st1.leases lk (.heldPaid reserved) }, .ok)
  | .createGen gid pid inst paidMode =>
    match st.gens gid with
    | some _ => (st, .ok)
    | none =>
      (updateGen st gid (some {
        personId := pid, inst := inst, paidMode := paidMode, billedSeconds := 0, billedMicroUsd := 0
      }), .ok)
  | .settleGen gid elapsedSeconds =>
    match st.gens gid with
    | none => (st, .genCharge false 0 0 false)
    | some g =>
      let owner := isOwner st g.personId
      if !owner && !g.paidMode then
        (st, .genCharge false 0 0 false)
      else
        let acct := st.accounts g.personId
        let targetSeconds := max g.billedSeconds elapsedSeconds
        let deltaSeconds := targetSeconds - g.billedSeconds
        if deltaSeconds == 0 then
          (st, .genCharge (!owner) 0 acct.balance (!owner && acct.balance == 0))
        else
          let rawCost := Pricing.chargeMicroUsd2x g.inst deltaSeconds
          if owner then
            let st1 := updateAccount st g.personId fun a =>
              { a with sponsoredUsage := a.sponsoredUsage + rawCost }
            let st2 := updateGen st1 gid (some { g with billedSeconds := targetSeconds })
            (st2, .genCharge false 0 acct.balance false)
          else
            let deducted := min acct.balance rawCost
            let nextBalance := acct.balance - deducted
            let st1 :=
              if deducted == 0 then st
              else
                updateAccount st g.personId fun a =>
                  { a with
                      balance := a.balance - deducted
                      spent := a.spent + deducted
                      ledgerSum := a.ledgerSum - (deducted : Int) }
            let st2 := updateGen st1 gid (some {
              g with
                billedSeconds := targetSeconds
                billedMicroUsd := g.billedMicroUsd + deducted
            })
            (st2, .genCharge true deducted nextBalance (nextBalance == 0))
  | .setOwner newOwner =>
    ({ st with ownerId := newOwner }, .ok)

def run (st : State) : List Action → State
  | [] => st
  | a :: rest => run (step st a).1 rest

/-- Master invariant over the entire Postgres billing ledger state. -/
structure Valid (st : State) : Prop where
  valueConservation : ∀ p,
    (st.accounts p).balance + (st.accounts p).spent =
      (st.accounts p).purchased + (st.accounts p).grants + (st.accounts p).manualRefunds
  ledgerMatchesBalance : ∀ p,
    ((st.accounts p).balance : Int) = (st.accounts p).ledgerSum
  holdsCoveredBySpent : ∀ p,
    openPaidHolds st.leases p ≤ (st.accounts p).spent

/-! ### Helper properties for checkout completion and lease totals -/

theorem completeCheckout_accounts (st : State) (csOpt : Option Nat) :
    (completeCheckout st csOpt).accounts = st.accounts := by
  cases csOpt with
  | none => rfl
  | some sid =>
    simp only [completeCheckout]
    cases st.checkouts sid <;> rfl

theorem completeCheckout_leases (st : State) (csOpt : Option Nat) :
    (completeCheckout st csOpt).leases = st.leases := by
  cases csOpt with
  | none => rfl
  | some sid =>
    simp only [completeCheckout]
    cases st.checkouts sid <;> rfl

theorem completeCheckout_usedKeys (st : State) (csOpt : Option Nat) :
    (completeCheckout st csOpt).usedKeys = st.usedKeys := by
  cases csOpt with
  | none => rfl
  | some sid =>
    simp only [completeCheckout]
    cases st.checkouts sid <;> rfl

theorem lookupLease_setLease_self (ls : List (LeaseKey × LeaseState)) (k : LeaseKey) (v : LeaseState) :
    lookupLease (setLease ls k v) k = some v := by
  induction ls with
  | nil => simp [setLease, lookupLease]
  | cons hd rest ih =>
    rcases hd with ⟨k', v'⟩
    by_cases h : k' = k
    · subst h
      simp [setLease, lookupLease]
    · have hne : (k' == k) = false := beq_false_of_ne h
      simp [setLease, lookupLease, hne, ih]

theorem lookupLease_setLease_ne (ls : List (LeaseKey × LeaseState)) {k1 k2 : LeaseKey}
    (v : LeaseState) (h : k1 ≠ k2) :
    lookupLease (setLease ls k1 v) k2 = lookupLease ls k2 := by
  induction ls with
  | nil =>
    have hne : (k1 == k2) = false := beq_false_of_ne h
    simp [setLease, lookupLease, hne]
  | cons hd rest ih =>
    rcases hd with ⟨k', v'⟩
    by_cases h1 : k' = k1
    · subst h1
      have hne : (k' == k2) = false := beq_false_of_ne h
      simp [setLease, lookupLease, hne]
    · have hne1 : (k' == k1) = false := beq_false_of_ne h1
      by_cases h2 : k' = k2
      · subst h2
        simp [setLease, lookupLease, hne1]
      · have hne2 : (k' == k2) = false := beq_false_of_ne h2
        simp [setLease, lookupLease, hne1, hne2, ih]

theorem openPaidHolds_setLease_none (ls : List (LeaseKey × LeaseState)) (k : LeaseKey)
    (v : LeaseState) (p : Nat) (h : lookupLease ls k = none) :
    openPaidHolds (setLease ls k v) p = openPaidHolds ls p + holdValue p (k, v) := by
  induction ls with
  | nil =>
    simp [setLease, openPaidHolds]
  | cons hd rest ih =>
    rcases hd with ⟨k', v'⟩
    simp only [lookupLease] at h
    cases hk : (k' == k)
    · rw [hk] at h
      simp only [Bool.false_eq_true, ↓reduceIte] at h
      simp only [setLease, hk, Bool.false_eq_true, ↓reduceIte, openPaidHolds, List.foldr_cons]
      have ih' := ih h
      simp only [openPaidHolds] at ih'
      omega
    · rw [hk] at h
      simp at h

theorem openPaidHolds_setLease_some (ls : List (LeaseKey × LeaseState)) (k : LeaseKey)
    (old v : LeaseState) (p : Nat) (h : lookupLease ls k = some old) :
    openPaidHolds (setLease ls k v) p + holdValue p (k, old) =
      openPaidHolds ls p + holdValue p (k, v) ∧
    holdValue p (k, old) ≤ openPaidHolds ls p := by
  induction ls with
  | nil =>
    simp [lookupLease] at h
  | cons hd rest ih =>
    rcases hd with ⟨k', v'⟩
    simp only [lookupLease] at h
    cases hk : (k' == k)
    · rw [hk] at h
      simp only [Bool.false_eq_true, ↓reduceIte] at h
      simp only [setLease, hk, Bool.false_eq_true, ↓reduceIte, openPaidHolds, List.foldr_cons]
      have ⟨ih1, ih2⟩ := ih h
      simp only [openPaidHolds] at ih1 ih2
      omega
    · rw [hk] at h
      simp only [↓reduceIte, Option.some.injEq] at h
      have heq : k' = k := eq_of_beq hk
      subst heq
      subst h
      simp only [setLease, beq_self_eq_true, ↓reduceIte, openPaidHolds, List.foldr_cons]
      omega

theorem holdValue_closed (p : Nat) (k : LeaseKey) : holdValue p (k, .closed) = 0 := rfl

theorem holdValue_sponsored (p : Nat) (k : LeaseKey) (q : Nat) :
    holdValue p (k, .heldSponsored q) = 0 := rfl

theorem holdValue_paid_self (p lid r : Nat) :
    holdValue p ({ personId := p, leaseId := lid }, .heldPaid r) = r := by
  simp [holdValue]

theorem holdValue_paid_other {p q lid r : Nat} (h : p ≠ q) :
    holdValue q ({ personId := p, leaseId := lid }, .heldPaid r) = 0 := by
  have hne : (p == q) = false := beq_false_of_ne h
  simp [holdValue, hne]

theorem validLeaseDuration_pos {s : Nat} (h : Pricing.validLeaseDuration s = true) : 0 < s := by
  unfold Pricing.validLeaseDuration at h
  simp only [Bool.or_eq_true, beq_iff_eq] at h
  omega

/-! ### Core State Invariant Preservation -/

theorem initial_valid : Valid initial := by
  constructor
  · intro p; rfl
  · intro p; rfl
  · intro p; simp [initial, openPaidHolds, Account.empty]

theorem step_preserves_valid (st : State) (a : Action) (hv : Valid st) : Valid (step st a).1 := by
  cases a with
  | recordCheckout sid pid amount =>
    simp only [step]
    split
    · exact hv
    · split
      · exact hv
      · exact ⟨hv.valueConservation, hv.ledgerMatchesBalance, hv.holdsCoveredBySpent⟩
  | expireCheckout sid =>
    simp only [step]
    split
    · split
      · exact ⟨hv.valueConservation, hv.ledgerMatchesBalance, hv.holdsCoveredBySpent⟩
      · exact hv
    · exact hv
  | applyCredit pid kind amount key csOpt =>
    simp only [step]
    split
    · exact hv
    · split
      · exact hv
      · split
        · exact hv
        · constructor
          · intro q
            rw [completeCheckout_accounts]
            have hvc := hv.valueConservation q
            by_cases hq : q = pid
            · subst hq
              cases kind <;> simp [updateAccount, applyCreditAccount] <;> omega
            · simp [updateAccount, hq]
              exact hvc
          · intro q
            rw [completeCheckout_accounts]
            have hlm := hv.ledgerMatchesBalance q
            by_cases hq : q = pid
            · subst hq
              cases kind <;> simp [updateAccount, applyCreditAccount] <;> omega
            · simp [updateAccount, hq]
              exact hlm
          · intro q
            rw [completeCheckout_accounts, completeCheckout_leases]
            have hhc := hv.holdsCoveredBySpent q
            by_cases hq : q = pid
            · subst hq
              cases kind <;> simp [updateAccount, applyCreditAccount] <;> exact hhc
            · simp [updateAccount, hq]
              exact hhc
  | holdLease pid lid seconds =>
    simp only [step]
    split
    · exact hv
    · cases hl : lookupLease st.leases { personId := pid, leaseId := lid } with
      | some ls =>
        cases ls with
        | closed => exact hv
        | heldPaid r =>
          simp only
          split <;> exact hv
        | heldSponsored q =>
          simp only
          split <;> exact hv
      | none =>
        simp only
        split
        · constructor
          · exact hv.valueConservation
          · exact hv.ledgerMatchesBalance
          · intro q
            have hopen := openPaidHolds_setLease_none st.leases { personId := pid, leaseId := lid }
              (.heldSponsored (Pricing.cloudForkCharge seconds)) q hl
            rw [hopen, holdValue_sponsored, Nat.add_zero]
            exact hv.holdsCoveredBySpent q
        · split
          · exact hv
          · rename_i hge
            have hbal : Pricing.cloudForkCharge seconds ≤ (st.accounts pid).balance := by omega
            constructor
            · intro q
              have hvc := hv.valueConservation q
              by_cases hq : q = pid
              · subst hq
                simp only [updateAccount, beq_self_eq_true, ↓reduceIte]
                omega
              · simp [updateAccount, hq]
                exact hvc
            · intro q
              have hlm := hv.ledgerMatchesBalance q
              by_cases hq : q = pid
              · subst hq
                simp only [updateAccount, beq_self_eq_true, ↓reduceIte]
                omega
              · simp [updateAccount, hq]
                exact hlm
            · intro q
              have hhc := hv.holdsCoveredBySpent q
              have hopen := openPaidHolds_setLease_none st.leases { personId := pid, leaseId := lid }
                (.heldPaid (Pricing.cloudForkCharge seconds)) q hl
              simp only [updateAccount]
              rw [hopen]
              by_cases hq : q = pid
              · subst hq
                simp only [beq_self_eq_true, ↓reduceIte, holdValue_paid_self]
                omega
              · have hne' : pid ≠ q := Ne.symm hq
                simp only [beq_false_of_ne hq, Bool.false_eq_true, ↓reduceIte, holdValue_paid_other hne']
                omega
  | settleLease pid lid seconds used =>
    simp only [step]
    split
    · exact hv
    · cases hl : lookupLease st.leases { personId := pid, leaseId := lid } with
      | none =>
        simp only
        constructor
        · exact hv.valueConservation
        · exact hv.ledgerMatchesBalance
        · intro q
          have hopen := openPaidHolds_setLease_none st.leases { personId := pid, leaseId := lid }
            .closed q hl
          rw [hopen, holdValue_closed, Nat.add_zero]
          exact hv.holdsCoveredBySpent q
      | some ls =>
        cases ls with
        | closed => exact hv
        | heldSponsored quoted =>
          simp only
          split
          · exact hv
          · constructor
            · intro q
              have hvc := hv.valueConservation q
              by_cases hq : q = pid
              · subst hq; simp [updateAccount]; exact hvc
              · simp [updateAccount, hq]; exact hvc
            · intro q
              have hlm := hv.ledgerMatchesBalance q
              by_cases hq : q = pid
              · subst hq; simp [updateAccount]; exact hlm
              · simp [updateAccount, hq]; exact hlm
            · intro q
              have hhc := hv.holdsCoveredBySpent q
              have ⟨hopen, _⟩ := openPaidHolds_setLease_some st.leases { personId := pid, leaseId := lid }
                (.heldSponsored quoted) .closed q hl
              rw [holdValue_sponsored, holdValue_closed, Nat.add_zero, Nat.add_zero] at hopen
              simp only [updateAccount]
              rw [hopen]
              by_cases hq : q = pid
              · subst hq; simp only [beq_self_eq_true, ↓reduceIte]; exact hhc
              · simp only [beq_false_of_ne hq, Bool.false_eq_true, ↓reduceIte]; exact hhc
        | heldPaid reserved =>
          simp only
          split
          · exact hv
          · have hrefund : Pricing.leaseRefund reserved used seconds ≤ reserved :=
              Pricing.leaseRefund_le_reserved reserved used seconds
            have ⟨hopenPid, hlePid⟩ := openPaidHolds_setLease_some st.leases
              { personId := pid, leaseId := lid } (.heldPaid reserved) .closed pid hl
            rw [holdValue_paid_self, holdValue_closed, Nat.add_zero] at hopenPid
            rw [holdValue_paid_self] at hlePid
            have hspentGe : reserved ≤ (st.accounts pid).spent :=
              Nat.le_trans hlePid (hv.holdsCoveredBySpent pid)
            constructor
            · intro q
              have hvc := hv.valueConservation q
              by_cases hq : q = pid
              · subst hq
                simp only [updateAccount, beq_self_eq_true, ↓reduceIte]
                omega
              · simp [updateAccount, hq]
                exact hvc
            · intro q
              have hlm := hv.ledgerMatchesBalance q
              by_cases hq : q = pid
              · subst hq
                simp only [updateAccount, beq_self_eq_true, ↓reduceIte]
                omega
              · simp [updateAccount, hq]
                exact hlm
            · intro q
              have hhc := hv.holdsCoveredBySpent q
              have ⟨hopen, _⟩ := openPaidHolds_setLease_some st.leases
                { personId := pid, leaseId := lid } (.heldPaid reserved) .closed q hl
              simp only [updateAccount]
              by_cases hq : q = pid
              · subst hq
                simp only [beq_self_eq_true, ↓reduceIte]
                omega
              · have hne' : pid ≠ q := Ne.symm hq
                rw [holdValue_paid_other hne', holdValue_closed, Nat.add_zero, Nat.add_zero] at hopen
                rw [hopen]
                simp only [beq_false_of_ne hq, Bool.false_eq_true, ↓reduceIte]
                exact hhc
  | seedLegacyHold pid lid reserved sponsored =>
    simp only [step]
    split
    · exact hv
    · cases hl : lookupLease st.leases { personId := pid, leaseId := lid } with
      | some _ => exact hv
      | none =>
        simp only
        split
        · constructor
          · exact hv.valueConservation
          · exact hv.ledgerMatchesBalance
          · intro q
            have hopen := openPaidHolds_setLease_none st.leases { personId := pid, leaseId := lid }
              (.heldSponsored reserved) q hl
            rw [hopen, holdValue_sponsored, Nat.add_zero]
            exact hv.holdsCoveredBySpent q
        · split
          · exact hv
          · rename_i hge
            have hbal : reserved ≤ (st.accounts pid).balance := by omega
            constructor
            · intro q
              have hvc := hv.valueConservation q
              by_cases hq : q = pid
              · subst hq; simp only [updateAccount, beq_self_eq_true, ↓reduceIte]; omega
              · simp [updateAccount, hq]; exact hvc
            · intro q
              have hlm := hv.ledgerMatchesBalance q
              by_cases hq : q = pid
              · subst hq; simp only [updateAccount, beq_self_eq_true, ↓reduceIte]; omega
              · simp [updateAccount, hq]; exact hlm
            · intro q
              have hhc := hv.holdsCoveredBySpent q
              have hopen := openPaidHolds_setLease_none st.leases { personId := pid, leaseId := lid }
                (.heldPaid reserved) q hl
              simp only [updateAccount]
              rw [hopen]
              by_cases hq : q = pid
              · subst hq; simp only [beq_self_eq_true, ↓reduceIte, holdValue_paid_self]; omega
              · have hne' : pid ≠ q := Ne.symm hq
                simp only [beq_false_of_ne hq, Bool.false_eq_true, ↓reduceIte, holdValue_paid_other hne']
                omega
  | createGen gid pid inst paidMode =>
    simp only [step]
    cases st.gens gid with
    | some _ => exact hv
    | none => exact ⟨hv.valueConservation, hv.ledgerMatchesBalance, hv.holdsCoveredBySpent⟩
  | settleGen gid elapsedSeconds =>
    simp only [step]
    cases st.gens gid with
    | none => exact hv
    | some g =>
      simp only
      split
      · exact hv
      · split
        · exact hv
        · split
          · constructor
            · intro q
              have hvc := hv.valueConservation q
              by_cases hq : q = g.personId
              · subst hq; simp [updateGen, updateAccount]; exact hvc
              · simp [updateGen, updateAccount, hq]; exact hvc
            · intro q
              have hlm := hv.ledgerMatchesBalance q
              by_cases hq : q = g.personId
              · subst hq; simp [updateGen, updateAccount]; exact hlm
              · simp [updateGen, updateAccount, hq]; exact hlm
            · intro q
              have hhc := hv.holdsCoveredBySpent q
              by_cases hq : q = g.personId
              · subst hq; simp [updateGen, updateAccount]; exact hhc
              · simp [updateGen, updateAccount, hq]; exact hhc
          · split
            · exact ⟨hv.valueConservation, hv.ledgerMatchesBalance, hv.holdsCoveredBySpent⟩
            · constructor
              · intro q
                have hvc := hv.valueConservation q
                by_cases hq : q = g.personId
                · subst hq
                  simp only [updateGen, updateAccount, beq_self_eq_true, ↓reduceIte]
                  omega
                · simp [updateGen, updateAccount, hq]
                  exact hvc
              · intro q
                have hlm := hv.ledgerMatchesBalance q
                by_cases hq : q = g.personId
                · subst hq
                  simp only [updateGen, updateAccount, beq_self_eq_true, ↓reduceIte]
                  omega
                · simp [updateGen, updateAccount, hq]
                  exact hlm
              · intro q
                have hhc := hv.holdsCoveredBySpent q
                by_cases hq : q = g.personId
                · subst hq
                  simp only [updateGen, updateAccount, beq_self_eq_true, ↓reduceIte]
                  omega
                · simp [updateGen, updateAccount, hq]
                  exact hhc
  | setOwner newOwner =>
    exact ⟨hv.valueConservation, hv.ledgerMatchesBalance, hv.holdsCoveredBySpent⟩

theorem run_preserves_valid (st : State) (actions : List Action) (hv : Valid st) :
    Valid (run st actions) := by
  induction actions generalizing st with
  | nil => exact hv
  | cons a rest ih => exact ih (step st a).1 (step_preserves_valid st a hv)

theorem value_conservation_always (actions : List Action) (p : Nat) :
    ((run initial actions).accounts p).balance + ((run initial actions).accounts p).spent =
      ((run initial actions).accounts p).purchased +
        ((run initial actions).accounts p).grants +
        ((run initial actions).accounts p).manualRefunds :=
  (run_preserves_valid initial actions initial_valid).valueConservation p

theorem ledger_matches_balance_always (actions : List Action) (p : Nat) :
    (((run initial actions).accounts p).balance : Int) =
      ((run initial actions).accounts p).ledgerSum :=
  (run_preserves_valid initial actions initial_valid).ledgerMatchesBalance p

theorem spend_never_exceeds_total_credits (st : State) (hv : Valid st) (p : Nat) :
    (st.accounts p).spent ≤
      (st.accounts p).purchased + (st.accounts p).grants + (st.accounts p).manualRefunds := by
  have hvc := hv.valueConservation p
  omega

theorem balance_never_exceeds_total_credits (st : State) (hv : Valid st) (p : Nat) :
    (st.accounts p).balance ≤
      (st.accounts p).purchased + (st.accounts p).grants + (st.accounts p).manualRefunds := by
  have hvc := hv.valueConservation p
  omega

/-! ### Spend-Cap and Lifetime Monotonicity -/

theorem settledSpend_monotone_step (st : State) (a : Action) (hv : Valid st) (p : Nat) :
    settledSpend st p ≤ settledSpend (step st a).1 p := by
  unfold settledSpend
  cases a with
  | recordCheckout sid pid amount =>
    simp only [step]
    split
    · exact Nat.le_refl _
    · split <;> exact Nat.le_refl _
  | expireCheckout sid =>
    simp only [step]
    split
    · split <;> exact Nat.le_refl _
    · exact Nat.le_refl _
  | applyCredit pid kind amount key csOpt =>
    simp only [step]
    split
    · exact Nat.le_refl _
    · split
      · exact Nat.le_refl _
      · split
        · exact Nat.le_refl _
        · rw [completeCheckout_accounts, completeCheckout_leases]
          by_cases hp : p = pid
          · subst hp
            cases kind <;> simp [updateAccount, applyCreditAccount]
          · simp [updateAccount, hp]
  | holdLease pid lid seconds =>
    simp only [step]
    split
    · exact Nat.le_refl _
    · cases hl : lookupLease st.leases { personId := pid, leaseId := lid } with
      | some ls =>
        cases ls with
        | closed => exact Nat.le_refl _
        | heldPaid _ => simp only; split <;> exact Nat.le_refl _
        | heldSponsored _ => simp only; split <;> exact Nat.le_refl _
      | none =>
        simp only
        split
        · have hopen := openPaidHolds_setLease_none st.leases { personId := pid, leaseId := lid }
            (.heldSponsored (Pricing.cloudForkCharge seconds)) p hl
          rw [hopen, holdValue_sponsored, Nat.add_zero]
          exact Nat.le_refl _
        · split
          · exact Nat.le_refl _
          · have hopen := openPaidHolds_setLease_none st.leases { personId := pid, leaseId := lid }
              (.heldPaid (Pricing.cloudForkCharge seconds)) p hl
            simp only [updateAccount]
            rw [hopen]
            by_cases hp : p = pid
            · subst hp
              simp only [beq_self_eq_true, ↓reduceIte, holdValue_paid_self]
              omega
            · have hne' : pid ≠ p := Ne.symm hp
              simp only [beq_false_of_ne hp, Bool.false_eq_true, ↓reduceIte, holdValue_paid_other hne', Nat.add_zero]
              exact Nat.le_refl _
  | settleLease pid lid seconds used =>
    simp only [step]
    split
    · exact Nat.le_refl _
    · cases hl : lookupLease st.leases { personId := pid, leaseId := lid } with
      | none =>
        simp only
        have hopen := openPaidHolds_setLease_none st.leases { personId := pid, leaseId := lid } .closed p hl
        rw [hopen, holdValue_closed, Nat.add_zero]
        exact Nat.le_refl _
      | some ls =>
        cases ls with
        | closed => exact Nat.le_refl _
        | heldSponsored quoted =>
          simp only
          split
          · exact Nat.le_refl _
          · have ⟨hopen, _⟩ := openPaidHolds_setLease_some st.leases { personId := pid, leaseId := lid }
              (.heldSponsored quoted) .closed p hl
            rw [holdValue_sponsored, holdValue_closed, Nat.add_zero, Nat.add_zero] at hopen
            simp only [updateAccount]
            rw [hopen]
            by_cases hp : p = pid
            · subst hp; simp only [beq_self_eq_true, ↓reduceIte]; exact Nat.le_refl _
            · simp only [beq_false_of_ne hp, Bool.false_eq_true, ↓reduceIte]; exact Nat.le_refl _
        | heldPaid reserved =>
          simp only
          split
          · exact Nat.le_refl _
          · have hhc := hv.holdsCoveredBySpent p
            have hrefund := Pricing.leaseRefund_le_reserved reserved used seconds
            have ⟨hopen, hle⟩ := openPaidHolds_setLease_some st.leases { personId := pid, leaseId := lid }
              (.heldPaid reserved) .closed p hl
            simp only [updateAccount]
            by_cases hp : p = pid
            · subst hp
              rw [holdValue_paid_self, holdValue_closed, Nat.add_zero] at hopen
              rw [holdValue_paid_self] at hle
              simp only [beq_self_eq_true, ↓reduceIte]
              omega
            · have hne' : pid ≠ p := Ne.symm hp
              rw [holdValue_paid_other hne', holdValue_closed, Nat.add_zero, Nat.add_zero] at hopen
              rw [hopen]
              simp only [beq_false_of_ne hp, Bool.false_eq_true, ↓reduceIte]
              exact Nat.le_refl _
  | seedLegacyHold pid lid reserved sponsored =>
    simp only [step]
    split
    · exact Nat.le_refl _
    · cases hl : lookupLease st.leases { personId := pid, leaseId := lid } with
      | some _ => exact Nat.le_refl _
      | none =>
        simp only
        split
        · have hopen := openPaidHolds_setLease_none st.leases { personId := pid, leaseId := lid }
            (.heldSponsored reserved) p hl
          rw [hopen, holdValue_sponsored, Nat.add_zero]
          exact Nat.le_refl _
        · split
          · exact Nat.le_refl _
          · have hopen := openPaidHolds_setLease_none st.leases { personId := pid, leaseId := lid }
              (.heldPaid reserved) p hl
            simp only [updateAccount]
            rw [hopen]
            by_cases hp : p = pid
            · subst hp; simp only [beq_self_eq_true, ↓reduceIte, holdValue_paid_self]; omega
            · have hne' : pid ≠ p := Ne.symm hp
              simp only [beq_false_of_ne hp, Bool.false_eq_true, ↓reduceIte, holdValue_paid_other hne', Nat.add_zero]
              exact Nat.le_refl _
  | createGen gid pid inst paidMode =>
    simp only [step]
    cases st.gens gid <;> exact Nat.le_refl _
  | settleGen gid elapsedSeconds =>
    simp only [step]
    cases st.gens gid with
    | none => exact Nat.le_refl _
    | some g =>
      simp only
      split
      · exact Nat.le_refl _
      · split
        · exact Nat.le_refl _
        · split
          · by_cases hp : p = g.personId
            · subst hp; simp [updateGen, updateAccount]
            · simp [updateGen, updateAccount, hp]
          · split
            · exact Nat.le_refl _
            · by_cases hp : p = g.personId
              · subst hp; simp only [updateGen, updateAccount, beq_self_eq_true, ↓reduceIte]; omega
              · simp [updateGen, updateAccount, hp]
  | setOwner _ => exact Nat.le_refl _

theorem settledSpend_monotone_run (st : State) (actions : List Action) (hv : Valid st) (p : Nat) :
    settledSpend st p ≤ settledSpend (run st actions) p := by
  induction actions generalizing st with
  | nil => exact Nat.le_refl _
  | cons a rest ih =>
    exact Nat.le_trans (settledSpend_monotone_step st a hv p)
      (ih (step st a).1 (step_preserves_valid st a hv))

theorem purchased_monotone_step (st : State) (a : Action) (p : Nat) :
    (st.accounts p).purchased ≤ ((step st a).1.accounts p).purchased := by
  cases a with
  | recordCheckout _ _ _ =>
    simp only [step]
    split
    · exact Nat.le_refl _
    · split <;> exact Nat.le_refl _
  | expireCheckout _ =>
    simp only [step]
    split
    · split <;> exact Nat.le_refl _
    · exact Nat.le_refl _
  | applyCredit pid kind amount key csOpt =>
    simp only [step]
    split
    · exact Nat.le_refl _
    · split
      · exact Nat.le_refl _
      · split
        · exact Nat.le_refl _
        · rw [completeCheckout_accounts]
          by_cases hp : p = pid
          · subst hp
            cases kind <;> simp [updateAccount, applyCreditAccount]
          · simp [updateAccount, hp]
  | holdLease pid lid seconds =>
    simp only [step]
    split
    · exact Nat.le_refl _
    · cases lookupLease st.leases { personId := pid, leaseId := lid } with
      | some ls =>
        cases ls with
        | closed => exact Nat.le_refl _
        | heldPaid _ => simp only; split <;> exact Nat.le_refl _
        | heldSponsored _ => simp only; split <;> exact Nat.le_refl _
      | none =>
        simp only; split
        · exact Nat.le_refl _
        · split
          · exact Nat.le_refl _
          · by_cases hp : p = pid
            · subst hp; simp [updateAccount]
            · simp [updateAccount, hp]
  | settleLease pid lid seconds used =>
    simp only [step]
    split
    · exact Nat.le_refl _
    · cases lookupLease st.leases { personId := pid, leaseId := lid } with
      | none => exact Nat.le_refl _
      | some ls =>
        cases ls with
        | closed => exact Nat.le_refl _
        | heldSponsored _ =>
          simp only; split
          · exact Nat.le_refl _
          · by_cases hp : p = pid
            · subst hp; simp [updateAccount]
            · simp [updateAccount, hp]
        | heldPaid _ =>
          simp only; split
          · exact Nat.le_refl _
          · by_cases hp : p = pid
            · subst hp; simp [updateAccount]
            · simp [updateAccount, hp]
  | seedLegacyHold pid lid reserved sponsored =>
    simp only [step]
    split
    · exact Nat.le_refl _
    · cases lookupLease st.leases { personId := pid, leaseId := lid } with
      | some _ => exact Nat.le_refl _
      | none =>
        simp only; split
        · exact Nat.le_refl _
        · split
          · exact Nat.le_refl _
          · by_cases hp : p = pid
            · subst hp; simp [updateAccount]
            · simp [updateAccount, hp]
  | createGen _ _ _ _ => simp only [step]; cases st.gens _ <;> exact Nat.le_refl _
  | settleGen gid _ =>
    simp only [step]
    cases st.gens gid with
    | none => exact Nat.le_refl _
    | some g =>
      simp only; split
      · exact Nat.le_refl _
      · split
        · exact Nat.le_refl _
        · split
          · by_cases hp : p = g.personId
            · subst hp; simp [updateGen, updateAccount]
            · simp [updateGen, updateAccount, hp]
          · split
            · exact Nat.le_refl _
            · by_cases hp : p = g.personId
              · subst hp; simp [updateGen, updateAccount]
              · simp [updateGen, updateAccount, hp]
  | setOwner _ => exact Nat.le_refl _

theorem sponsoredUsage_monotone_step (st : State) (a : Action) (p : Nat) :
    (st.accounts p).sponsoredUsage ≤ ((step st a).1.accounts p).sponsoredUsage := by
  cases a with
  | recordCheckout _ _ _ =>
    simp only [step]
    split
    · exact Nat.le_refl _
    · split <;> exact Nat.le_refl _
  | expireCheckout _ =>
    simp only [step]
    split
    · split <;> exact Nat.le_refl _
    · exact Nat.le_refl _
  | applyCredit pid kind amount key csOpt =>
    simp only [step]
    split
    · exact Nat.le_refl _
    · split
      · exact Nat.le_refl _
      · split
        · exact Nat.le_refl _
        · rw [completeCheckout_accounts]
          by_cases hp : p = pid
          · subst hp
            cases kind <;> simp [updateAccount, applyCreditAccount]
          · simp [updateAccount, hp]
  | holdLease pid lid seconds =>
    simp only [step]
    split
    · exact Nat.le_refl _
    · cases lookupLease st.leases { personId := pid, leaseId := lid } with
      | some ls =>
        cases ls with
        | closed => exact Nat.le_refl _
        | heldPaid _ => simp only; split <;> exact Nat.le_refl _
        | heldSponsored _ => simp only; split <;> exact Nat.le_refl _
      | none =>
        simp only; split
        · exact Nat.le_refl _
        · split
          · exact Nat.le_refl _
          · by_cases hp : p = pid
            · subst hp; simp [updateAccount]
            · simp [updateAccount, hp]
  | settleLease pid lid seconds used =>
    simp only [step]
    split
    · exact Nat.le_refl _
    · cases lookupLease st.leases { personId := pid, leaseId := lid } with
      | none => exact Nat.le_refl _
      | some ls =>
        cases ls with
        | closed => exact Nat.le_refl _
        | heldSponsored _ =>
          simp only; split
          · exact Nat.le_refl _
          · by_cases hp : p = pid
            · subst hp; simp [updateAccount]
            · simp [updateAccount, hp]
        | heldPaid _ =>
          simp only; split
          · exact Nat.le_refl _
          · by_cases hp : p = pid
            · subst hp; simp [updateAccount]
            · simp [updateAccount, hp]
  | seedLegacyHold pid lid reserved sponsored =>
    simp only [step]
    split
    · exact Nat.le_refl _
    · cases lookupLease st.leases { personId := pid, leaseId := lid } with
      | some _ => exact Nat.le_refl _
      | none =>
        simp only; split
        · exact Nat.le_refl _
        · split
          · exact Nat.le_refl _
          · by_cases hp : p = pid
            · subst hp; simp [updateAccount]
            · simp [updateAccount, hp]
  | createGen _ _ _ _ => simp only [step]; cases st.gens _ <;> exact Nat.le_refl _
  | settleGen gid _ =>
    simp only [step]
    cases st.gens gid with
    | none => exact Nat.le_refl _
    | some g =>
      simp only; split
      · exact Nat.le_refl _
      · split
        · exact Nat.le_refl _
        · split
          · by_cases hp : p = g.personId
            · subst hp; simp [updateGen, updateAccount]
            · simp [updateGen, updateAccount, hp]
          · split
            · exact Nat.le_refl _
            · by_cases hp : p = g.personId
              · subst hp; simp [updateGen, updateAccount]
              · simp [updateGen, updateAccount, hp]
  | setOwner _ => exact Nat.le_refl _

theorem gen_billed_monotone (st : State) (gid elapsed : Nat) (g : SandboxGen)
    (hg : st.gens gid = some g) :
    ∃ g', (step st (.settleGen gid elapsed)).1.gens gid = some g' ∧
      g.billedSeconds ≤ g'.billedSeconds ∧ g.billedMicroUsd ≤ g'.billedMicroUsd := by
  simp only [step, hg]
  split
  · exact ⟨g, hg, Nat.le_refl _, Nat.le_refl _⟩
  · split
    · exact ⟨g, hg, Nat.le_refl _, Nat.le_refl _⟩
    · split
      · refine ⟨{ g with billedSeconds := max g.billedSeconds elapsed }, ?_, Nat.le_max_left _ _, Nat.le_refl _⟩
        simp [updateGen]
      · refine ⟨{ g with
            billedSeconds := max g.billedSeconds elapsed
            billedMicroUsd := g.billedMicroUsd + min (st.accounts g.personId).balance
              (Pricing.chargeMicroUsd2x g.inst (max g.billedSeconds elapsed - g.billedSeconds)) }, ?_,
          Nat.le_max_left _ _, Nat.le_add_right _ _⟩
        split <;> simp [updateGen]

/-! ### Idempotent Webhook / Grant Replay and Checkout Authenticity -/

theorem credit_zero_rejected (st : State) (pid : Nat) (kind : CreditKind) (key : Nat)
    (cs : Option Nat) :
    step st (.applyCredit pid kind 0 key cs) = (st, .noop (st.accounts pid).balance) := by
  simp [step]

theorem credit_idempotent_replay (st : State) (pid : Nat) (kind : CreditKind) (amount key : Nat)
    (cs : Option Nat) (h : st.usedKeys.elem key = true) :
    step st (.applyCredit pid kind amount key cs) = (st, .noop (st.accounts pid).balance) := by
  simp only [step]
  by_cases ha : amount = 0
  · subst ha; simp
  · simp only [beq_false_of_ne ha, Bool.false_eq_true, ↓reduceIte, h]

theorem credit_applied_then_replay_noop (st : State) (pid : Nat) (kind : CreditKind)
    (amount key : Nat) (cs : Option Nat) (st' : State) (bal : Nat)
    (h : step st (.applyCredit pid kind amount key cs) = (st', .applied bal)) :
    step st' (.applyCredit pid kind amount key cs) = (st', .noop (st'.accounts pid).balance) := by
  have hmem : st'.usedKeys.elem key = true := by
    simp only [step] at h
    split at h
    · simp at h
    · split at h
      · simp at h
      · split at h
        · simp at h
        · simp only [Prod.mk.injEq] at h
          rw [← h.1, completeCheckout_usedKeys]
          simp
  exact credit_idempotent_replay st' pid kind amount key cs hmem

theorem checkout_single_settlement (st : State) (pid : Nat) (kind : CreditKind)
    (amount key1 key2 sid : Nat) (st' : State) (bal : Nat)
    (h : step st (.applyCredit pid kind amount key1 (some sid)) = (st', .applied bal)) :
    step st' (.applyCredit pid kind amount key2 (some sid)) = (st', .noop (st'.accounts pid).balance) := by
  have hcomp : ∃ cs : CheckoutSession, st'.checkouts sid = some { cs with status := .completed } := by
    simp only [step] at h
    split at h
    · simp at h
    · split at h
      · simp at h
      · split at h
        · simp at h
        · rename_i helig
          simp only [Bool.not_eq_true', checkoutEligible] at helig
          cases hcs : st.checkouts sid with
          | none => simp [hcs] at helig
          | some cs =>
            simp only [Prod.mk.injEq] at h
            refine ⟨cs, ?_⟩
            rw [← h.1]
            simp [completeCheckout, updateAccount, updateCheckout, hcs]
  rcases hcomp with ⟨cs, hcs'⟩
  simp only [step]
  by_cases ha : amount = 0
  · subst ha; simp
  · by_cases hk : st'.usedKeys.elem key2 = true
    · simp only [beq_false_of_ne ha, Bool.false_eq_true, ↓reduceIte, hk]
    · have hne_status : (CheckoutStatus.completed == CheckoutStatus.pending) = false := rfl
      simp only [beq_false_of_ne ha, Bool.false_eq_true, ↓reduceIte, hk, checkoutEligible, hcs',
        hne_status, Bool.false_and, Bool.not_false]

theorem checkout_mismatch_rejected (st : State) (pid : Nat) (kind : CreditKind)
    (amount key sid : Nat) (cs : CheckoutSession)
    (hcs : st.checkouts sid = some cs)
    (hmis : cs.status ≠ .pending ∨ cs.personId ≠ pid ∨ cs.amount ≠ amount) :
    step st (.applyCredit pid kind amount key (some sid)) = (st, .noop (st.accounts pid).balance) := by
  simp only [step]
  by_cases ha : amount = 0
  · subst ha; simp
  · by_cases hk : st.usedKeys.elem key = true
    · simp only [beq_false_of_ne ha, Bool.false_eq_true, ↓reduceIte, hk]
    · have hbad : checkoutEligible st pid amount (some sid) = false := by
        simp only [checkoutEligible, hcs]
        rcases hmis with h1 | h2 | h3
        · simp [beq_false_of_ne h1]
        · simp [beq_false_of_ne h2]
        · simp [beq_false_of_ne h3]
      simp only [beq_false_of_ne ha, Bool.false_eq_true, ↓reduceIte, hk, hbad, Bool.not_false]

/-! ### Cloud Fork Lease: No Double-Spend, Terminal Fence, Conservation, and Sponsorship Pinning -/

theorem holdLease_invalid_duration (st : State) (pid lid seconds : Nat)
    (h : Pricing.validLeaseDuration seconds = false) :
    step st (.holdLease pid lid seconds) = (st, .leaseStatus 400) := by
  simp [step, h]

theorem settleLease_invalid_args (st : State) (pid lid seconds used : Nat)
    (h : Pricing.validLeaseDuration seconds = false ∨ seconds < used) :
    step st (.settleLease pid lid seconds used) = (st, .leaseStatus 400) := by
  simp only [step]
  rcases h with h1 | h2
  · simp [h1]
  · simp [h2]

theorem holdLease_insufficient_balance_402 (st : State) (pid lid seconds : Nat)
    (hvalid : Pricing.validLeaseDuration seconds = true)
    (hnotOwner : isOwner st pid = false)
    (hunseen : lookupLease st.leases { personId := pid, leaseId := lid } = none)
    (hlow : (st.accounts pid).balance < max (Pricing.cloudForkCharge seconds) Pricing.minAdmitMicroUsd) :
    step st (.holdLease pid lid seconds) = (st, .leaseStatus 402) := by
  simp [step, hvalid, hunseen, hnotOwner, hlow]

theorem holdLease_idempotent_paid (st : State) (pid lid seconds reserved : Nat)
    (hvalid : Pricing.validLeaseDuration seconds = true)
    (hheld : lookupLease st.leases { personId := pid, leaseId := lid } = some (.heldPaid reserved))
    (hmatch : Pricing.quoteMatchesDuration seconds reserved = true) :
    step st (.holdLease pid lid seconds) = (st, .leaseStatus 200) := by
  simp [step, hvalid, hheld, hmatch]

theorem holdLease_duration_mismatch_409 (st : State) (pid lid seconds reserved : Nat)
    (hvalid : Pricing.validLeaseDuration seconds = true)
    (hheld : lookupLease st.leases { personId := pid, leaseId := lid } = some (.heldPaid reserved))
    (hmis : Pricing.quoteMatchesDuration seconds reserved = false) :
    step st (.holdLease pid lid seconds) = (st, .leaseStatus 409) := by
  simp [step, hvalid, hheld, hmis]

theorem settleLease_idempotent_closed (st : State) (pid lid seconds used : Nat)
    (hvalid : Pricing.validLeaseDuration seconds = true)
    (hused : used ≤ seconds)
    (hclosed : lookupLease st.leases { personId := pid, leaseId := lid } = some .closed) :
    step st (.settleLease pid lid seconds used) = (st, .leaseStatus 200) := by
  have hnotlt : ¬ seconds < used := by omega
  simp [step, hvalid, hnotlt, hclosed]

theorem closed_lease_terminal_fence (st : State) (pid lid seconds : Nat)
    (hvalid : Pricing.validLeaseDuration seconds = true)
    (hclosed : lookupLease st.leases { personId := pid, leaseId := lid } = some .closed) :
    step st (.holdLease pid lid seconds) = (st, .leaseStatus 409) := by
  simp [step, hvalid, hclosed]

theorem cancel_before_hold_fences_late_hold (st : State) (pid lid seconds used : Nat)
    (hvalid : Pricing.validLeaseDuration seconds = true)
    (hused : used ≤ seconds)
    (hunseen : lookupLease st.leases { personId := pid, leaseId := lid } = none) :
    let (st1, out1) := step st (.settleLease pid lid seconds used)
    out1 = .leaseStatus 200 ∧
    st1.accounts = st.accounts ∧
    step st1 (.holdLease pid lid seconds) = (st1, .leaseStatus 409) := by
  have hnotlt : ¬ seconds < used := by omega
  have hstep1 : step st (.settleLease pid lid seconds used) =
      ({ st with leases := setLease st.leases { personId := pid, leaseId := lid } .closed }, .leaseStatus 200) := by
    simp [step, hvalid, hnotlt, hunseen]
  rw [hstep1]
  refine ⟨rfl, rfl, ?_⟩
  simp [step, hvalid, lookupLease_setLease_self]

theorem hold_then_settle_paid_exact_conservation (st : State) (pid lid seconds used : Nat)
    (hvalid : Pricing.validLeaseDuration seconds = true)
    (hused : used ≤ seconds)
    (hnotOwner : isOwner st pid = false)
    (hunseen : lookupLease st.leases { personId := pid, leaseId := lid } = none)
    (hbal : max (Pricing.cloudForkCharge seconds) Pricing.minAdmitMicroUsd ≤ (st.accounts pid).balance) :
    let (st1, out1) := step st (.holdLease pid lid seconds)
    let (st2, out2) := step st1 (.settleLease pid lid seconds used)
    let charge := Pricing.proratedCharge (Pricing.cloudForkCharge seconds) used seconds
    out1 = .leaseStatus 200 ∧
    out2 = .leaseStatus 200 ∧
    charge ≤ Pricing.cloudForkCharge seconds ∧
    (st2.accounts pid).balance = (st.accounts pid).balance - charge ∧
    (st2.accounts pid).spent = (st.accounts pid).spent + charge := by
  have hpos : 0 < seconds := validLeaseDuration_pos hvalid
  have hnotlow : ¬ (st.accounts pid).balance < max (Pricing.cloudForkCharge seconds) Pricing.minAdmitMicroUsd := by
    omega
  have hnotlt : ¬ seconds < used := by omega
  have hmatch : Pricing.quoteMatchesDuration seconds (Pricing.cloudForkCharge seconds) = true := by
    simp [Pricing.quoteMatchesDuration, hvalid]
  have hcons := Pricing.prorated_conservation (Pricing.cloudForkCharge seconds) used seconds hpos hused
  have hle := Pricing.proratedCharge_le_reserved (Pricing.cloudForkCharge seconds) used seconds hpos hused
  have hbal' : Pricing.cloudForkCharge seconds ≤ (st.accounts pid).balance := by omega
  have hstep1 : step st (.holdLease pid lid seconds) =
      let st1 := updateAccount st pid fun a =>
        { a with
            balance := a.balance - Pricing.cloudForkCharge seconds
            spent := a.spent + Pricing.cloudForkCharge seconds
            ledgerSum := a.ledgerSum - (Pricing.cloudForkCharge seconds : Int) }
      ({ st1 with leases := setLease st1.leases { personId := pid, leaseId := lid } (.heldPaid (Pricing.cloudForkCharge seconds)) },
        .leaseStatus 200) := by
    simp [step, hvalid, hunseen, hnotOwner, hnotlow]
  rw [hstep1]
  dsimp only
  simp only [step, hvalid, hnotlt, updateAccount, lookupLease_setLease_self, hmatch,
    Bool.not_true, Bool.false_or, Bool.false_eq_true, decide_false, ↓reduceIte, beq_self_eq_true]
  refine ⟨trivial, trivial, hle, ?_, ?_⟩
  · omega
  · omega

theorem hold_then_settle_zero_used_full_refund (st : State) (pid lid seconds : Nat)
    (hvalid : Pricing.validLeaseDuration seconds = true)
    (hnotOwner : isOwner st pid = false)
    (hunseen : lookupLease st.leases { personId := pid, leaseId := lid } = none)
    (hbal : max (Pricing.cloudForkCharge seconds) Pricing.minAdmitMicroUsd ≤ (st.accounts pid).balance) :
    let (st1, _) := step st (.holdLease pid lid seconds)
    let (st2, _) := step st1 (.settleLease pid lid seconds 0)
    (st2.accounts pid).balance = (st.accounts pid).balance ∧
    (st2.accounts pid).spent = (st.accounts pid).spent := by
  have h := hold_then_settle_paid_exact_conservation st pid lid seconds 0 hvalid (Nat.zero_le _) hnotOwner hunseen hbal
  simp only [Pricing.proratedCharge_zero, Nat.sub_zero, Nat.add_zero] at h
  exact ⟨h.2.2.2.1, h.2.2.2.2⟩

theorem hold_then_settle_full_used_zero_refund (st : State) (pid lid seconds : Nat)
    (hvalid : Pricing.validLeaseDuration seconds = true)
    (hnotOwner : isOwner st pid = false)
    (hunseen : lookupLease st.leases { personId := pid, leaseId := lid } = none)
    (hbal : max (Pricing.cloudForkCharge seconds) Pricing.minAdmitMicroUsd ≤ (st.accounts pid).balance) :
    let (st1, _) := step st (.holdLease pid lid seconds)
    let (st2, _) := step st1 (.settleLease pid lid seconds seconds)
    (st2.accounts pid).balance = (st.accounts pid).balance - Pricing.cloudForkCharge seconds ∧
    (st2.accounts pid).spent = (st.accounts pid).spent + Pricing.cloudForkCharge seconds := by
  have hpos := validLeaseDuration_pos hvalid
  have h := hold_then_settle_paid_exact_conservation st pid lid seconds seconds hvalid (Nat.le_refl _) hnotOwner hunseen hbal
  rw [Pricing.proratedCharge_full _ _ hpos] at h
  exact ⟨h.2.2.2.1, h.2.2.2.2⟩

theorem sponsored_hold_pinned_across_owner_removal (st : State) (pid lid seconds used : Nat)
    (hvalid : Pricing.validLeaseDuration seconds = true)
    (hused : used ≤ seconds)
    (howner : isOwner st pid = true)
    (hunseen : lookupLease st.leases { personId := pid, leaseId := lid } = none) :
    let (st1, out1) := step st (.holdLease pid lid seconds)
    let (st2, _) := step st1 (.setOwner none)
    let (st3, out3) := step st2 (.settleLease pid lid seconds used)
    out1 = .leaseStatus 200 ∧
    out3 = .leaseStatus 200 ∧
    (st3.accounts pid).balance = (st.accounts pid).balance ∧
    (st3.accounts pid).spent = (st.accounts pid).spent ∧
    (st3.accounts pid).sponsoredUsage =
      (st.accounts pid).sponsoredUsage + Pricing.proratedCharge (Pricing.cloudForkCharge seconds) used seconds := by
  have hnotlt : ¬ seconds < used := by omega
  have hmatch : Pricing.quoteMatchesDuration seconds (Pricing.cloudForkCharge seconds) = true := by
    simp [Pricing.quoteMatchesDuration, hvalid]
  have hstep1 : step st (.holdLease pid lid seconds) =
      ({ st with leases := setLease st.leases { personId := pid, leaseId := lid } (.heldSponsored (Pricing.cloudForkCharge seconds)) },
        .leaseStatus 200) := by
    simp [step, hvalid, hunseen, howner]
  rw [hstep1]
  dsimp only
  simp only [step, hvalid, hnotlt, lookupLease_setLease_self, hmatch,
    Bool.not_true, Bool.false_or, Bool.false_eq_true, decide_false, ↓reduceIte, updateAccount, beq_self_eq_true]
  exact ⟨trivial, trivial, trivial, trivial, trivial⟩

theorem paid_hold_pinned_across_owner_promotion (st : State) (pid lid seconds used : Nat)
    (hvalid : Pricing.validLeaseDuration seconds = true)
    (hused : used ≤ seconds)
    (hnotOwner : isOwner st pid = false)
    (hunseen : lookupLease st.leases { personId := pid, leaseId := lid } = none)
    (hbal : max (Pricing.cloudForkCharge seconds) Pricing.minAdmitMicroUsd ≤ (st.accounts pid).balance) :
    let (st1, _) := step st (.holdLease pid lid seconds)
    let (st2, _) := step st1 (.setOwner (some pid))
    let (st3, out3) := step st2 (.settleLease pid lid seconds used)
    let charge := Pricing.proratedCharge (Pricing.cloudForkCharge seconds) used seconds
    out3 = .leaseStatus 200 ∧
    (st3.accounts pid).balance = (st.accounts pid).balance - charge ∧
    (st3.accounts pid).sponsoredUsage = (st.accounts pid).sponsoredUsage := by
  have hpos := validLeaseDuration_pos hvalid
  have hnotlow : ¬ (st.accounts pid).balance < max (Pricing.cloudForkCharge seconds) Pricing.minAdmitMicroUsd := by
    omega
  have hnotlt : ¬ seconds < used := by omega
  have hmatch : Pricing.quoteMatchesDuration seconds (Pricing.cloudForkCharge seconds) = true := by
    simp [Pricing.quoteMatchesDuration, hvalid]
  have hcons := Pricing.prorated_conservation (Pricing.cloudForkCharge seconds) used seconds hpos hused
  have hbal' : Pricing.cloudForkCharge seconds ≤ (st.accounts pid).balance := by omega
  have hstep1 : step st (.holdLease pid lid seconds) =
      let st1 := updateAccount st pid fun a =>
        { a with
            balance := a.balance - Pricing.cloudForkCharge seconds
            spent := a.spent + Pricing.cloudForkCharge seconds
            ledgerSum := a.ledgerSum - (Pricing.cloudForkCharge seconds : Int) }
      ({ st1 with leases := setLease st1.leases { personId := pid, leaseId := lid } (.heldPaid (Pricing.cloudForkCharge seconds)) },
        .leaseStatus 200) := by
    simp [step, hvalid, hunseen, hnotOwner, hnotlow]
  rw [hstep1]
  dsimp only
  simp only [step, hvalid, hnotlt, updateAccount, lookupLease_setLease_self, hmatch,
    Bool.not_true, Bool.false_or, Bool.false_eq_true, decide_false, ↓reduceIte, beq_self_eq_true]
  refine ⟨trivial, ?_, trivial⟩
  omega

/-! ### Sandbox Generation Settlement, Exhaustion Clamping, and Owner Immunity -/

theorem sponsored_owner_gen_wallet_immune (st : State) (gid elapsed : Nat) (g : SandboxGen)
    (hg : st.gens gid = some g)
    (howner : isOwner st g.personId = true) :
    let (st1, out) := step st (.settleGen gid elapsed)
    (st1.accounts g.personId).balance = (st.accounts g.personId).balance ∧
    (st1.accounts g.personId).spent = (st.accounts g.personId).spent ∧
    (st1.accounts g.personId).purchased = (st.accounts g.personId).purchased ∧
    out = .genCharge false 0 (st.accounts g.personId).balance false := by
  simp only [step, hg, howner, Bool.not_true, Bool.false_and, Bool.false_eq_true, ↓reduceIte]
  split
  · exact ⟨rfl, rfl, rfl, rfl⟩
  · simp [updateGen, updateAccount]

theorem settleGen_idempotent_same_elapsed (st : State) (gid elapsed : Nat) :
    let (st1, _) := step st (.settleGen gid elapsed)
    let (st2, out2) := step st1 (.settleGen gid elapsed)
    st2.accounts = st1.accounts ∧
    (match out2 with | .genCharge _ charged _ _ => charged = 0 | _ => False) := by
  cases hg : st.gens gid with
  | none =>
    simp [step, hg]
  | some g =>
    by_cases hskip : (!isOwner st g.personId && !g.paidMode) = true
    · simp [step, hg, hskip]
    · have hskipF : (!isOwner st g.personId && !g.paidMode) = false := Bool.eq_false_iff.mpr hskip
      by_cases hzero : (max g.billedSeconds elapsed - g.billedSeconds == 0) = true
      · simp [step, hg, hskipF, hzero]
      · have hzeroF : (max g.billedSeconds elapsed - g.billedSeconds == 0) = false := Bool.eq_false_iff.mpr hzero
        have hsec : (max (max g.billedSeconds elapsed) elapsed - max g.billedSeconds elapsed == 0) = true := by
          simp only [beq_iff_eq]; omega
        by_cases hown : isOwner st g.personId = true
        · simp only [step, hg, hown, hzeroF, Bool.not_true, Bool.false_and, Bool.false_eq_true, ↓reduceIte]
          simp only [isOwner, updateGen, updateAccount, beq_self_eq_true, ↓reduceIte]
          have hownEq : (st.ownerId == some g.personId) = true := hown
          simp only [hownEq, Bool.not_true, Bool.false_and, Bool.false_eq_true, ↓reduceIte, hsec]
          exact ⟨trivial, trivial⟩
        · have hownF : isOwner st g.personId = false := Bool.eq_false_iff.mpr hown
          have hpaid : g.paidMode = true := by
            cases hp : g.paidMode
            · simp [hownF, hp] at hskipF
            · rfl
          by_cases hd0 : (min (st.accounts g.personId).balance
              (Pricing.chargeMicroUsd2x g.inst (max g.billedSeconds elapsed - g.billedSeconds)) == 0) = true
          · simp only [step, hg, hownF, hpaid, hzeroF, hd0,
              Bool.not_false, Bool.not_true, Bool.and_false, Bool.false_eq_true, ↓reduceIte]
            simp only [isOwner, updateGen, beq_self_eq_true, ↓reduceIte]
            have hownEq : (st.ownerId == some g.personId) = false := hownF
            simp only [hownEq, Bool.not_false, Bool.not_true, Bool.and_false, Bool.false_eq_true, ↓reduceIte, hsec]
            exact ⟨trivial, trivial⟩
          · have hd0F : (min (st.accounts g.personId).balance
                (Pricing.chargeMicroUsd2x g.inst (max g.billedSeconds elapsed - g.billedSeconds)) == 0) = false :=
              Bool.eq_false_iff.mpr hd0
            simp only [step, hg, hownF, hpaid, hzeroF, hd0F,
              Bool.not_false, Bool.not_true, Bool.and_false, Bool.false_eq_true, ↓reduceIte]
            simp only [isOwner, updateGen, updateAccount, beq_self_eq_true, ↓reduceIte]
            have hownEq : (st.ownerId == some g.personId) = false := hownF
            simp only [hownEq, Bool.not_false, Bool.not_true, Bool.and_false, Bool.false_eq_true, ↓reduceIte, hsec]
            exact ⟨trivial, trivial⟩

theorem settleGen_paid_clamps_to_balance (st : State) (gid elapsed : Nat) (g : SandboxGen)
    (hg : st.gens gid = some g)
    (hnotOwner : isOwner st g.personId = false)
    (hpaid : g.paidMode = true) :
    let (st1, out) := step st (.settleGen gid elapsed)
    match out with
    | .genCharge paid charged nextBal exhausted =>
      paid = true ∧
      charged ≤ (st.accounts g.personId).balance ∧
      nextBal = (st.accounts g.personId).balance - charged ∧
      (st1.accounts g.personId).balance = nextBal ∧
      exhausted = (nextBal == 0)
    | _ => False := by
  by_cases hzero : (max g.billedSeconds elapsed - g.billedSeconds == 0) = true
  · simp only [step, hg, hnotOwner, hpaid, hzero,
      Bool.not_false, Bool.not_true, Bool.and_false, Bool.false_eq_true, Bool.true_and, ↓reduceIte]
    exact ⟨trivial, Nat.zero_le _, (Nat.sub_zero _).symm, trivial, trivial⟩
  · have hzeroF : (max g.billedSeconds elapsed - g.billedSeconds == 0) = false := Bool.eq_false_iff.mpr hzero
    by_cases hd0 : (min (st.accounts g.personId).balance
        (Pricing.chargeMicroUsd2x g.inst (max g.billedSeconds elapsed - g.billedSeconds)) == 0) = true
    · have h0 : min (st.accounts g.personId).balance
          (Pricing.chargeMicroUsd2x g.inst (max g.billedSeconds elapsed - g.billedSeconds)) = 0 :=
        eq_of_beq hd0
      simp only [step, hg, hnotOwner, hpaid, hzeroF, h0, beq_self_eq_true,
        Bool.not_false, Bool.not_true, Bool.and_false, Bool.false_eq_true, ↓reduceIte, updateGen, Nat.sub_zero]
      exact ⟨trivial, Nat.zero_le _, trivial, trivial, trivial⟩
    · have hd0F : (min (st.accounts g.personId).balance
          (Pricing.chargeMicroUsd2x g.inst (max g.billedSeconds elapsed - g.billedSeconds)) == 0) = false :=
        Bool.eq_false_iff.mpr hd0
      simp only [step, hg, hnotOwner, hpaid, hzeroF, hd0F,
        Bool.not_false, Bool.not_true, Bool.and_false, Bool.false_eq_true, ↓reduceIte,
        updateGen, updateAccount, beq_self_eq_true]
      exact ⟨trivial, Nat.min_le_left _ _, trivial, trivial, trivial⟩

/-! ### Cross-Person Isolation and Compute Access Gate -/

theorem cross_person_isolation_credit (st : State) {p1 p2 : Nat} (hne : p1 ≠ p2)
    (kind : CreditKind) (amount key : Nat) (cs : Option Nat) :
    ((step st (.applyCredit p1 kind amount key cs)).1.accounts p2) = st.accounts p2 := by
  have hne' : p2 ≠ p1 := Ne.symm hne
  simp only [step]
  split
  · rfl
  · split
    · rfl
    · split
      · rfl
      · rw [completeCheckout_accounts]
        simp [updateAccount, hne']

theorem cross_person_isolation_hold (st : State) {p1 p2 : Nat} (hne : p1 ≠ p2)
    (lid seconds : Nat) :
    ((step st (.holdLease p1 lid seconds)).1.accounts p2) = st.accounts p2 := by
  have hne' : p2 ≠ p1 := Ne.symm hne
  simp only [step]
  split
  · rfl
  · cases lookupLease st.leases { personId := p1, leaseId := lid } with
    | some ls =>
      cases ls with
      | closed => rfl
      | heldPaid _ => simp only; split <;> rfl
      | heldSponsored _ => simp only; split <;> rfl
    | none =>
      simp only; split
      · rfl
      · split
        · rfl
        · simp [updateAccount, hne']

theorem cross_person_isolation_settle (st : State) {p1 p2 : Nat} (hne : p1 ≠ p2)
    (lid seconds used : Nat) :
    ((step st (.settleLease p1 lid seconds used)).1.accounts p2) = st.accounts p2 := by
  have hne' : p2 ≠ p1 := Ne.symm hne
  simp only [step]
  split
  · rfl
  · cases lookupLease st.leases { personId := p1, leaseId := lid } with
    | none => rfl
    | some ls =>
      cases ls with
      | closed => rfl
      | heldSponsored _ =>
        simp only
        split
        · rfl
        · simp [updateAccount, hne']
      | heldPaid _ =>
        simp only
        split
        · rfl
        · simp [updateAccount, hne']

theorem computeAccess_member_or_owner (st : State) (p : Nat) (isMember : Bool)
    (h : isOwner st p = true ∨ isMember = true) :
    computeAccess st p isMember = .deployment ∧ canAdmit st p isMember = true := by
  rcases h with h1 | h2
  · simp [computeAccess, canAdmit, h1]
  · simp [computeAccess, canAdmit, h2]

theorem computeAccess_paid_threshold (st : State) (p : Nat)
    (hnotOwner : isOwner st p = false)
    (hbal : Pricing.minAdmitMicroUsd ≤ (st.accounts p).balance) :
    computeAccess st p false = .paid ∧ canAdmit st p false = true := by
  simp [computeAccess, canAdmit, hnotOwner, hbal]

theorem computeAccess_below_threshold_denied (st : State) (p : Nat)
    (hnotOwner : isOwner st p = false)
    (hlow : (st.accounts p).balance < Pricing.minAdmitMicroUsd) :
    computeAccess st p false = .none ∧ canAdmit st p false = false := by
  have hnotle : ¬ Pricing.minAdmitMicroUsd ≤ (st.accounts p).balance := by omega
  simp [computeAccess, canAdmit, hnotOwner, hnotle]

/-! ### Deterministic Golden Trace Vectors for TypeScript/Postgres Differential Testing -/

def encodeOutcome : Outcome → List Nat
  | .applied bal => [1, bal, 0, 0]
  | .noop bal => [0, bal, 0, 0]
  | .leaseStatus code => [2, code, 0, 0]
  | .genCharge paid charged bal exh => [3, if paid then 1 else 0, charged, bal * 2 + (if exh then 1 else 0)]
  | .ok => [4, 0, 0, 0]

def traceStep (p1 p2 : Nat) (st : State) (a : Action) : State × List Nat :=
  let (st', out) := step st a
  let a1 := st'.accounts p1
  let a2 := st'.accounts p2
  let row :=
    encodeOutcome out ++
    [ a1.balance, a1.purchased, a1.spent, a1.sponsoredUsage,
      accessModeRank (computeAccess st' p1 false),
      a2.balance, a2.spent, a2.sponsoredUsage ]
  (st', row)

def runTrace (p1 p2 : Nat) (actions : List Action) : List Nat :=
  let rec go (st : State) : List Action → List Nat
    | [] => []
    | a :: rest =>
      let (st', row) := traceStep p1 p2 st a
      row ++ go st' rest
  go initial actions

/-- Trace 1: Checkout authenticity, webhook & session replay, admin grants, and paid lease lifecycle. -/
def trace1 : List Action :=
  [ .recordCheckout 1 1 10000000
  , .applyCredit 1 .topup 10000000 101 (some 1)       -- valid top-up ($10)
  , .applyCredit 1 .topup 10000000 101 (some 1)       -- duplicate eventId replay -> noop
  , .applyCredit 1 .topup 10000000 102 (some 1)       -- distinct eventId, same completed session -> noop
  , .recordCheckout 2 1 10000000
  , .applyCredit 2 .topup 10000000 103 (some 2)       -- wrong personId -> noop
  , .applyCredit 1 .topup 25000000 104 (some 2)       -- wrong amount -> noop
  , .expireCheckout 2
  , .applyCredit 1 .topup 10000000 105 (some 2)       -- expired checkout -> noop
  , .applyCredit 1 .adminGrant 0 106 none             -- zero amount -> noop
  , .applyCredit 1 .adminGrant 500000 107 none        -- valid admin grant ($0.50)
  , .applyCredit 1 .adminGrant 500000 107 none        -- duplicate grantId -> noop
  , .holdLease 1 10 900                               -- paid 15m hold (-90_000)
  , .holdLease 1 10 900                               -- idempotent re-hold -> 200
  , .holdLease 1 10 3600                              -- duration mismatch -> 409
  , .settleLease 1 10 3600 60                         -- settle mismatch -> 409
  , .settleLease 1 10 900 60                          -- settle 60s (charge 6_000, refund 84_000)
  , .settleLease 1 10 900 120                         -- idempotent re-settle -> 200 (no change)
  , .holdLease 1 10 900                               -- terminal fence -> 409
  ]

/-- Trace 2: Cancel-before-hold fence, startup failure refund, full duration, invalid args, 402. -/
def trace2 : List Action :=
  [ .applyCredit 1 .adminGrant 400000 201 none        -- $0.40 balance
  , .settleLease 1 20 900 0                           -- cancel before hold -> 200 fence
  , .holdLease 1 20 900                               -- late hold after cancel -> 409
  , .holdLease 1 21 3600                              -- hold 60m (-360_000, bal=40_000)
  , .holdLease 1 22 900                               -- insufficient balance (40_000 < 90_000) -> 402
  , .settleLease 1 21 3600 0                          -- startup failure -> exact full refund (+360_000)
  , .holdLease 1 23 3600                              -- hold 60m (-360_000)
  , .settleLease 1 23 3600 3600                       -- full duration -> 0 refund (bal=40_000)
  , .holdLease 1 24 1800                              -- invalid duration -> 400
  , .settleLease 1 23 3600 3601                       -- used > seconds -> 400
  ]

/-- Trace 3: Sponsorship pinning across owner config flips + sandbox generation metering & exhaustion. -/
def trace3 : List Action :=
  [ .setOwner (some 1)
  , .holdLease 1 30 900                               -- sponsored hold at bal=0 -> 200
  , .holdLease 2 30 900                               -- non-owner at bal=0 -> 402
  , .setOwner none                                    -- owner disabled before settle
  , .settleLease 1 30 900 60                          -- still settles as sponsored! (+6_000 sponsoredUsage)
  , .applyCredit 1 .adminGrant 200000 301 none        -- $0.20 balance
  , .holdLease 1 31 900                               -- paid hold (-90_000, bal=110_000)
  , .setOwner (some 1)                                -- owner enabled before settle
  , .settleLease 1 31 900 60                          -- still settles as paid! (refunds +84_000, bal=194_000)
  , .createGen 1 1 .standard1 true                    -- gen owned by sponsored owner
  , .settleGen 1 60                                   -- sponsored gen: 0 wallet debit, +2468 sponsoredUsage
  , .settleGen 1 60                                   -- idempotent same elapsed -> 0
  , .setOwner none                                    -- remove owner -> paid gen now debits wallet
  , .settleGen 1 120                                  -- +60s delta -> debits 2468 from balance
  , .applyCredit 2 .adminGrant 1000 302 none          -- person 2 gets tiny balance (1000 micro-USD)
  , .createGen 2 2 .standard1 true
  , .settleGen 2 60                                   -- rawCost 2468 clamped to balance 1000, exhausted=true
  , .settleGen 2 120                                  -- already exhausted -> 0 charged, exhausted=true
  ]

/-- Trace 4: Pre-rollout legacy quote holds (Standard-1 & $0.30/hr) and duration mismatch rejection. -/
def trace4 : List Action :=
  [ .applyCredit 1 .adminGrant 1000000 401 none
  , .seedLegacyHold 1 40 37008 false                  -- legacy 900s Standard-1 hold
  , .settleLease 1 40 3600 60                         -- mismatched duration -> 409
  , .settleLease 1 40 900 60                          -- valid settle -> charge 2468, refund 34540
  , .seedLegacyHold 1 41 75000 false                  -- legacy 900s $0.30/hr hold
  , .settleLease 1 41 900 60                          -- charge 5000, refund 70000
  , .seedLegacyHold 1 42 148032 false                 -- legacy 3600s Standard-1 hold
  , .settleLease 1 42 900 60                          -- mismatched duration -> 409
  , .settleLease 1 42 3600 60                         -- charge 2468, refund 145564
  , .seedLegacyHold 1 43 300000 false                 -- legacy 3600s $0.30/hr hold
  , .settleLease 1 43 3600 60                         -- charge 5000, refund 295000
  , .seedLegacyHold 1 44 75000 true                   -- legacy sponsored 900s hold
  , .settleLease 1 44 3600 60                         -- mismatched -> 409
  , .settleLease 1 44 900 60                          -- sponsoredUsage +5000, wallet unchanged
  ]

def vectors : List Nat :=
  runTrace 1 2 trace1 ++
  runTrace 1 2 trace2 ++
  runTrace 1 2 trace3 ++
  runTrace 1 2 trace4

end BillingLedger
