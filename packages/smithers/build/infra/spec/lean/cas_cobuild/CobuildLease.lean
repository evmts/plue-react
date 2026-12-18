/-!
Formal specification of distributed cobuild leases (`D1CobuildStore.ts`),
fenced first-writer-wins action-cache publications (`D1ActionCache.ts`),
and expired-lease retention sweeps (`RetentionSweep.ts`).

Models:
- Server-clock lease lifecycle (`leased`, `finished`, `failed`), strict expiry boundary
  (`now < expiresAt` active; `expiresAt ≤ now` expired), and ghost monotonic fencing-token
  generations (`maxGen`) strictly incremented on every fresh acquire or expired takeover.
- Atomic stale-owner fencing of participating `PUT /ac/{key}` publications, first-writer-wins
  action-cache immutability, and idempotent completion/publication classification.
- Bounded inline cleanup (grace window + excluded key) and scheduled retention sweeps
  (`min(cutoffMs, now)`), plus cross-key and cross-table isolation.
-/
namespace CobuildLease

def leaseMs : Nat := 30000
def renewIntervalMs : Nat := 10000
def busyRetryMaxMs : Nat := 2000
def terminalTtlMs : Nat := 3600000
def cleanupGraceMs : Nat := 60000
def cleanupBatchRows : Nat := 16

inductive LeaseStatus where
  | leased
  | finished
  | failed
  deriving DecidableEq, Repr

structure LeaseRow where
  status : LeaseStatus
  owner : Nat
  gen : Nat
  expiresAt : Nat
  updatedAt : Nat
  deriving DecidableEq, Repr

structure AcEntry where
  body : Nat
  result : Nat
  deriving DecidableEq, Repr

structure SysState where
  now : Nat
  leases : Nat → Option LeaseRow
  maxGen : Nat → Nat
  ac : Nat → Option AcEntry

def emptyState (initialNow : Nat := 0) : SysState :=
  { now := initialNow
    leases := fun _ => none
    maxGen := fun _ => 0
    ac := fun _ => none }

def setLease (st : SysState) (cid : Nat) (row : Option LeaseRow) : SysState :=
  { st with leases := fun k => if k = cid then row else st.leases k }

def setLeaseAndGen (st : SysState) (cid : Nat) (row : LeaseRow) (g : Nat) : SysState :=
  { st with
    leases := fun k => if k = cid then some row else st.leases k
    maxGen := fun k => if k = cid then g else st.maxGen k }

def setAc (st : SysState) (key : Nat) (entry : Option AcEntry) : SysState :=
  { st with ac := fun k => if k = key then entry else st.ac k }

inductive CobuildOp where
  | acquire
  | renew
  | finish
  | fail
  deriving DecidableEq, Repr

inductive OutcomeState where
  | owned
  | busy
  | finished
  | failed
  | lost
  deriving DecidableEq, Repr

structure CobuildOutcome where
  state : OutcomeState
  retryAfterMs : Nat
  deriving DecidableEq, Repr

inductive PutOutcome where
  | inserted
  | identical
  | conflict
  | fenced
  deriving DecidableEq, Repr

def clampBusyRetry (remainingMs : Nat) : Nat :=
  max 1 (min remainingMs busyRetryMaxMs)

/-- Exact model of `heldCobuildLeaseSql` (`status = 'leased' AND owner = ? AND expires_at_ms > now_ms`). -/
def holdsLease (st : SysState) (cid owner : Nat) : Bool :=
  match st.leases cid with
  | some r => r.status == .leased && r.owner == owner && decide (st.now < r.expiresAt)
  | none => false

/-- Exact model of `D1CobuildStore.transition` (`acquire`, `renew`, `finish`, `fail`). -/
def stepCobuild (st : SysState) (cid : Nat) (op : CobuildOp) (owner : Nat) : SysState × CobuildOutcome :=
  match op with
  | .acquire =>
    match st.leases cid with
    | none =>
      let g := st.maxGen cid + 1
      let row : LeaseRow :=
        { status := .leased, owner := owner, gen := g, expiresAt := st.now + leaseMs, updatedAt := st.now }
      (setLeaseAndGen st cid row g, { state := .owned, retryAfterMs := renewIntervalMs })
    | some r =>
      if r.expiresAt ≤ st.now then
        if r.owner = owner then
          (st, { state := .lost, retryAfterMs := 0 })
        else
          let g := st.maxGen cid + 1
          let row : LeaseRow :=
            { status := .leased, owner := owner, gen := g, expiresAt := st.now + leaseMs, updatedAt := st.now }
          (setLeaseAndGen st cid row g, { state := .owned, retryAfterMs := renewIntervalMs })
      else
        match r.status with
        | .finished => (st, { state := .finished, retryAfterMs := 0 })
        | .failed => (st, { state := .failed, retryAfterMs := 0 })
        | .leased =>
          if r.owner = owner then
            let row : LeaseRow :=
              { r with expiresAt := st.now + leaseMs, updatedAt := st.now }
            (setLease st cid (some row), { state := .owned, retryAfterMs := renewIntervalMs })
          else
            (st, { state := .busy, retryAfterMs := clampBusyRetry (r.expiresAt - st.now) })
  | .renew =>
    match st.leases cid with
    | some r =>
      if r.status = .leased ∧ r.owner = owner ∧ st.now < r.expiresAt then
        let row : LeaseRow :=
          { r with expiresAt := st.now + leaseMs, updatedAt := st.now }
        (setLease st cid (some row), { state := .owned, retryAfterMs := renewIntervalMs })
      else
        (st, { state := .lost, retryAfterMs := 0 })
    | none =>
      (st, { state := .lost, retryAfterMs := 0 })
  | .finish =>
    match st.leases cid with
    | some r =>
      if r.status = .leased ∧ r.owner = owner ∧ st.now < r.expiresAt then
        let row : LeaseRow :=
          { r with status := .finished, expiresAt := st.now + terminalTtlMs, updatedAt := st.now }
        (setLease st cid (some row), { state := .finished, retryAfterMs := 0 })
      else if r.status = .finished ∧ r.owner = owner ∧ st.now < r.expiresAt then
        (st, { state := .finished, retryAfterMs := 0 })
      else
        (st, { state := .lost, retryAfterMs := 0 })
    | none =>
      (st, { state := .lost, retryAfterMs := 0 })
  | .fail =>
    match st.leases cid with
    | some r =>
      if r.status = .leased ∧ r.owner = owner ∧ st.now < r.expiresAt then
        let row : LeaseRow :=
          { r with status := .failed, expiresAt := st.now + terminalTtlMs, updatedAt := st.now }
        (setLease st cid (some row), { state := .failed, retryAfterMs := 0 })
      else if r.status = .failed ∧ r.owner = owner ∧ st.now < r.expiresAt then
        (st, { state := .failed, retryAfterMs := 0 })
      else
        (st, { state := .lost, retryAfterMs := 0 })
    | none =>
      (st, { state := .lost, retryAfterMs := 0 })

/-- Unfenced `D1ActionCache.put`: first-writer-wins head arbitration. -/
def stepAcPutUnfenced (st : SysState) (key body result : Nat) : SysState × PutOutcome :=
  match st.ac key with
  | none => (setAc st key (some { body := body, result := result }), .inserted)
  | some existing =>
    if existing.result = result then (st, .identical) else (st, .conflict)

/-- Fenced `D1ActionCache.put`: succeeds or classifies only while `holdsLease st cid owner`. -/
def stepAcPutFenced (st : SysState) (key body result cid owner : Nat) : SysState × PutOutcome :=
  if holdsLease st cid owner then
    stepAcPutUnfenced st key body result
  else
    (st, .fenced)

/-- Unfenced `D1ActionCache.delete`. -/
def stepAcDelete (st : SysState) (key : Nat) : SysState × Bool :=
  match st.ac key with
  | none => (st, false)
  | some _ => (setAc st key none, true)

/-- Inline cleanup (`pruneExpiredBatch` in `D1CobuildStore.ts`): removes rows expired at least
`cleanupGraceMs` ago, excluding `excludeCid`. -/
def stepPruneInline (st : SysState) (excludeCid : Nat) : SysState :=
  { st with
    leases := fun k =>
      match st.leases k with
      | none => none
      | some r =>
        if k ≠ excludeCid ∧ r.expiresAt + cleanupGraceMs ≤ st.now then none else some r }

/-- Scheduled retention (`pruneExpiredCobuildLeases` in `RetentionSweep.ts`): removes rows with
`expiresAt ≤ min cutoffMs now`. -/
def stepPruneRetention (st : SysState) (cutoffMs : Nat) : SysState :=
  let effectiveCutoff := min cutoffMs st.now
  { st with
    leases := fun k =>
      match st.leases k with
      | none => none
      | some r =>
        if r.expiresAt ≤ effectiveCutoff then none else some r }

/-- Monotonic server-clock advance. -/
def stepAdvance (st : SysState) (dt : Nat) : SysState :=
  { st with now := st.now + dt }

inductive Action where
  | advance (dt : Nat)
  | cobuild (cid : Nat) (op : CobuildOp) (owner : Nat)
  | acPutUnfenced (key body result : Nat)
  | acPutFenced (key body result cid owner : Nat)
  | acDelete (key : Nat)
  | pruneInline (excludeCid : Nat)
  | pruneRetention (cutoffMs : Nat)
  deriving DecidableEq, Repr

def applyAction (st : SysState) : Action → SysState
  | .advance dt => stepAdvance st dt
  | .cobuild cid op owner => (stepCobuild st cid op owner).1
  | .acPutUnfenced key body result => (stepAcPutUnfenced st key body result).1
  | .acPutFenced key body result cid owner => (stepAcPutFenced st key body result cid owner).1
  | .acDelete key => (stepAcDelete st key).1
  | .pruneInline excludeCid => stepPruneInline st excludeCid
  | .pruneRetention cutoffMs => stepPruneRetention st cutoffMs

def applyTrace (st : SysState) : List Action → SysState
  | [] => st
  | a :: rest => applyTrace (applyAction st a) rest

/-- Global well-formedness invariant: every live lease row has a positive generation bounded
by `maxGen cid` and `updatedAt ≤ expiresAt` with `updatedAt ≤ now`. -/
def SysWellFormed (st : SysState) : Prop :=
  ∀ cid r, st.leases cid = some r →
    1 ≤ r.gen ∧ r.gen ≤ st.maxGen cid ∧ r.updatedAt ≤ r.expiresAt ∧ r.updatedAt ≤ st.now

-- ============================================================================
-- Core Safety Proofs
-- ============================================================================

/-- Single-active-lease mutual exclusion: at most one owner holds an active lease per `cobuildId`. -/
theorem single_active_owner_mutex
    (st : SysState) (cid o1 o2 : Nat)
    (h1 : holdsLease st cid o1 = true)
    (h2 : holdsLease st cid o2 = true) :
    o1 = o2 := by
  unfold holdsLease at h1 h2
  cases hRow : st.leases cid with
  | none => simp [hRow] at h1
  | some r =>
    simp [hRow] at h1 h2
    omega

/-- `clampBusyRetry` always lies in `[1, busyRetryMaxMs]`. -/
theorem clampBusyRetry_bounds (rem : Nat) :
    1 ≤ clampBusyRetry rem ∧ clampBusyRetry rem ≤ busyRetryMaxMs := by
  unfold clampBusyRetry busyRetryMaxMs
  omega

/-- Every cobuild transition returns a `retryAfterMs` within `[0, leaseMs]` (matching `validateCobuildOutcome`). -/
theorem stepCobuild_retryAfterMs_bounded
    (st : SysState) (cid : Nat) (op : CobuildOp) (owner : Nat) :
    (stepCobuild st cid op owner).2.retryAfterMs ≤ leaseMs := by
  cases op with
  | acquire =>
    cases hRow : st.leases cid with
    | none => simp [stepCobuild, hRow, renewIntervalMs, leaseMs]
    | some r =>
      by_cases hExp : r.expiresAt ≤ st.now
      · by_cases hOwn : r.owner = owner <;> simp [stepCobuild, hRow, hExp, hOwn, renewIntervalMs, leaseMs]
      · cases hStat : r.status with
        | finished => simp [stepCobuild, hRow, hExp, hStat, leaseMs]
        | failed => simp [stepCobuild, hRow, hExp, hStat, leaseMs]
        | leased =>
          by_cases hOwn : r.owner = owner
          · simp [stepCobuild, hRow, hExp, hStat, hOwn, renewIntervalMs, leaseMs]
          · simp only [stepCobuild, hRow, hExp, hStat, hOwn, ↓reduceIte]
            have hB := (clampBusyRetry_bounds (r.expiresAt - st.now)).2
            simp only [busyRetryMaxMs, leaseMs] at hB ⊢
            omega
  | renew =>
    cases hRow : st.leases cid with
    | none => simp [stepCobuild, hRow, leaseMs]
    | some r =>
      by_cases hC : r.status = .leased ∧ r.owner = owner ∧ st.now < r.expiresAt <;>
        simp [stepCobuild, hRow, hC, renewIntervalMs, leaseMs]
  | finish =>
    cases hRow : st.leases cid with
    | none => simp [stepCobuild, hRow, leaseMs]
    | some r =>
      by_cases hC1 : r.status = .leased ∧ r.owner = owner ∧ st.now < r.expiresAt
      · simp [stepCobuild, hRow, hC1, leaseMs]
      · by_cases hC2 : r.status = .finished ∧ r.owner = owner ∧ st.now < r.expiresAt <;>
          simp [stepCobuild, hRow, hC1, hC2, leaseMs]
  | fail =>
    cases hRow : st.leases cid with
    | none => simp [stepCobuild, hRow, leaseMs]
    | some r =>
      by_cases hC1 : r.status = .leased ∧ r.owner = owner ∧ st.now < r.expiresAt
      · simp [stepCobuild, hRow, hC1, leaseMs]
      · by_cases hC2 : r.status = .failed ∧ r.owner = owner ∧ st.now < r.expiresAt <;>
          simp [stepCobuild, hRow, hC1, hC2, leaseMs]

/-- When `acquire` returns `owned`, the caller exclusively holds the active lease. -/
theorem acquire_grants_exclusive_ownership
    (st : SysState) (cid owner : Nat)
    (hOwned : (stepCobuild st cid .acquire owner).2.state = .owned) :
    let st' := (stepCobuild st cid .acquire owner).1
    holdsLease st' cid owner = true ∧ ∀ other, other ≠ owner → holdsLease st' cid other = false := by
  have hLeasePos : st.now < st.now + leaseMs := by simp [leaseMs]
  cases hRow : st.leases cid with
  | none =>
    simp only [stepCobuild, hRow]
    constructor
    · simp [holdsLease, setLeaseAndGen, hLeasePos]
    · intro other hNe
      simp [holdsLease, setLeaseAndGen, hNe.symm]
  | some r =>
    by_cases hExp : r.expiresAt ≤ st.now
    · by_cases hOwn : r.owner = owner
      · simp [stepCobuild, hRow, hExp, hOwn] at hOwned
      · simp only [stepCobuild, hRow, hExp, hOwn, ↓reduceIte]
        constructor
        · simp [holdsLease, setLeaseAndGen, hLeasePos]
        · intro other hNe
          simp [holdsLease, setLeaseAndGen, hNe.symm]
    · cases hStat : r.status with
      | finished => simp [stepCobuild, hRow, hExp, hStat] at hOwned
      | failed => simp [stepCobuild, hRow, hExp, hStat] at hOwned
      | leased =>
        by_cases hOwn : r.owner = owner
        · simp only [stepCobuild, hRow, hExp, hStat, hOwn, ↓reduceIte]
          constructor
          · simp [holdsLease, setLease, hLeasePos]
          · intro other hNe
            simp [holdsLease, setLease, hNe.symm]
        · simp [stepCobuild, hRow, hExp, hStat, hOwn] at hOwned

/-- While `o1` holds an active lease, `acquire` by `o2 ≠ o1` returns `busy` with bounded retry
and does not mutate state. -/
theorem acquire_busy_while_other_active
    (st : SysState) (cid o1 o2 : Nat)
    (hHeld : holdsLease st cid o1 = true)
    (hNe : o2 ≠ o1) :
    let (st', out) := stepCobuild st cid .acquire o2
    st' = st ∧ out.state = .busy ∧ 1 ≤ out.retryAfterMs ∧ out.retryAfterMs ≤ busyRetryMaxMs := by
  unfold holdsLease at hHeld
  cases hRow : st.leases cid with
  | none => simp [hRow] at hHeld
  | some r =>
    simp [hRow] at hHeld
    rcases hHeld with ⟨⟨hStat, hOwn⟩, hLt⟩
    have hNotExp : ¬ r.expiresAt ≤ st.now := by omega
    have hOwnNe : r.owner ≠ o2 := by omega
    simp only [stepCobuild, hRow, hNotExp, ↓reduceIte, hStat, hOwnNe]
    exact ⟨trivial, trivial, clampBusyRetry_bounds (r.expiresAt - st.now)⟩

/-- Idempotent acquire retry by the current active owner preserves generation and extends expiry. -/
theorem acquire_idempotent_same_active_owner
    (st : SysState) (cid owner : Nat) (r : LeaseRow)
    (hRow : st.leases cid = some r)
    (hStat : r.status = .leased)
    (hOwn : r.owner = owner)
    (hUnexp : st.now < r.expiresAt) :
    let (st', out) := stepCobuild st cid .acquire owner
    out = { state := .owned, retryAfterMs := renewIntervalMs } ∧
      st'.leases cid = some { r with expiresAt := st.now + leaseMs, updatedAt := st.now } ∧
      st'.maxGen cid = st.maxGen cid := by
  have hNotExp : ¬ r.expiresAt ≤ st.now := by omega
  unfold stepCobuild
  simp [hRow, hNotExp, hStat, hOwn, setLease]

/-- Expired same-owner rejection: once a row expires, the previous owner cannot acquire, renew,
finish, or fail it — every operation returns `lost` without mutating state. -/
theorem expired_same_owner_rejected
    (st : SysState) (cid owner : Nat) (op : CobuildOp) (r : LeaseRow)
    (hRow : st.leases cid = some r)
    (hOwn : r.owner = owner)
    (hExp : r.expiresAt ≤ st.now) :
    stepCobuild st cid op owner = (st, { state := .lost, retryAfterMs := 0 }) := by
  have hNotLt : ¬ st.now < r.expiresAt := by omega
  cases op <;> unfold stepCobuild <;> simp [hRow, hOwn, hExp, hNotLt]

/-- Fresh acquire strictly increments the fencing token (`maxGen`). -/
theorem fresh_acquire_strictly_monotone_gen
    (st : SysState) (cid owner : Nat)
    (hNone : st.leases cid = none) :
    let (st', out) := stepCobuild st cid .acquire owner
    out.state = .owned ∧
      st'.maxGen cid = st.maxGen cid + 1 ∧
      st.maxGen cid < st'.maxGen cid ∧
      ∃ r', st'.leases cid = some r' ∧ r'.owner = owner ∧ r'.gen = st'.maxGen cid := by
  unfold stepCobuild
  simp [hNone, setLeaseAndGen]

/-- Expired-lease takeover safety: when a row is expired and a distinct owner acquires,
takeover succeeds, installs the new owner, and strictly increments the fencing token above `r.gen`. -/
theorem expired_takeover_strictly_monotone_gen
    (st : SysState) (cid owner : Nat) (r : LeaseRow)
    (hWf : SysWellFormed st)
    (hRow : st.leases cid = some r)
    (hExp : r.expiresAt ≤ st.now)
    (hNe : owner ≠ r.owner) :
    let (st', out) := stepCobuild st cid .acquire owner
    out.state = .owned ∧
      st'.maxGen cid = st.maxGen cid + 1 ∧
      ∃ r', st'.leases cid = some r' ∧ r'.owner = owner ∧ r.gen < r'.gen ∧ r'.gen = st'.maxGen cid := by
  have hBound := (hWf cid r hRow).2.1
  have hOwnNe : ¬ r.owner = owner := fun h => hNe h.symm
  simp only [stepCobuild, hRow, hExp, hOwnNe, ↓reduceIte, setLeaseAndGen]
  refine ⟨trivial, trivial, _, rfl, rfl, ?_, rfl⟩
  dsimp only
  omega

/-- Renew succeeds iff the caller holds the active lease; otherwise it returns `lost` unchanged. -/
theorem renew_only_by_active_owner
    (st : SysState) (cid owner : Nat) :
    ((stepCobuild st cid .renew owner).2.state = .owned ↔ holdsLease st cid owner = true) ∧
      (holdsLease st cid owner = false →
        stepCobuild st cid .renew owner = (st, { state := .lost, retryAfterMs := 0 })) := by
  unfold stepCobuild holdsLease
  cases hRow : st.leases cid with
  | none => simp
  | some r =>
    by_cases hCond : r.status = .leased ∧ r.owner = owner ∧ st.now < r.expiresAt
    · rcases hCond with ⟨hS, hO, hT⟩
      simp [hS, hO, hT]
    · simp only [hCond, ↓reduceIte]
      have hBoolFalse : (r.status == .leased && r.owner == owner && decide (st.now < r.expiresAt)) = false := by
        cases hS : (r.status == .leased)
        · rfl
        · cases hO : (r.owner == owner)
          · rfl
          · cases hT : decide (st.now < r.expiresAt)
            · rfl
            · exfalso
              exact hCond ⟨beq_iff_eq.mp hS, beq_iff_eq.mp hO, of_decide_eq_true hT⟩
      simp [hBoolFalse]

/-- Renewing an active lease extends expiry monotonically when `r.expiresAt = r.updatedAt + leaseMs`
and `r.updatedAt ≤ st.now`. -/
theorem renew_extends_expiry_monotone
    (st : SysState) (cid owner : Nat) (r : LeaseRow)
    (hRow : st.leases cid = some r)
    (hStat : r.status = .leased)
    (hOwn : r.owner = owner)
    (hUnexp : st.now < r.expiresAt)
    (hUpd : r.updatedAt ≤ st.now)
    (hSpan : r.expiresAt = r.updatedAt + leaseMs) :
    ∃ r', (stepCobuild st cid .renew owner).1.leases cid = some r' ∧
      r.expiresAt ≤ r'.expiresAt ∧ r'.owner = r.owner ∧ r'.gen = r.gen := by
  simp only [stepCobuild, hRow, hStat, hOwn, hUnexp, and_self, ↓reduceIte, setLease]
  refine ⟨_, rfl, ?_, rfl, rfl⟩
  dsimp only
  omega

/-- Idempotent completion (`finish`): calling `finish` twice by the active owner returns `finished`
both times and leaves the terminal row untouched on retry. -/
theorem finish_idempotent
    (st : SysState) (cid owner : Nat)
    (hHeld : holdsLease st cid owner = true) :
    let (st1, out1) := stepCobuild st cid .finish owner
    let (st2, out2) := stepCobuild st1 cid .finish owner
    out1 = { state := .finished, retryAfterMs := 0 } ∧
      out2 = { state := .finished, retryAfterMs := 0 } ∧
      st2 = st1 := by
  unfold holdsLease at hHeld
  cases hRow : st.leases cid with
  | none => simp [hRow] at hHeld
  | some r =>
    simp [hRow] at hHeld
    rcases hHeld with ⟨⟨hS, hO⟩, hT⟩
    have hTermLt : st.now < st.now + terminalTtlMs := by simp [terminalTtlMs]
    unfold stepCobuild
    simp [hRow, hS, hO, hT, setLease, hTermLt]

/-- Idempotent failure (`fail`): calling `fail` twice by the active owner returns `failed`
both times and leaves the terminal row untouched on retry. -/
theorem fail_idempotent
    (st : SysState) (cid owner : Nat)
    (hHeld : holdsLease st cid owner = true) :
    let (st1, out1) := stepCobuild st cid .fail owner
    let (st2, out2) := stepCobuild st1 cid .fail owner
    out1 = { state := .failed, retryAfterMs := 0 } ∧
      out2 = { state := .failed, retryAfterMs := 0 } ∧
      st2 = st1 := by
  unfold holdsLease at hHeld
  cases hRow : st.leases cid with
  | none => simp [hRow] at hHeld
  | some r =>
    simp [hRow] at hHeld
    rcases hHeld with ⟨⟨hS, hO⟩, hT⟩
    have hTermLt : st.now < st.now + terminalTtlMs := by simp [terminalTtlMs]
    unfold stepCobuild
    simp [hRow, hS, hO, hT, setLease, hTermLt]

/-- Once a lease is unexpired `finished`, `fail` and `renew` by any owner return `lost` unchanged. -/
theorem finished_blocks_fail_and_renew
    (st : SysState) (cid anyOwner : Nat) (r : LeaseRow)
    (hRow : st.leases cid = some r)
    (hFin : r.status = .finished) :
    stepCobuild st cid .fail anyOwner = (st, { state := .lost, retryAfterMs := 0 }) ∧
      stepCobuild st cid .renew anyOwner = (st, { state := .lost, retryAfterMs := 0 }) := by
  unfold stepCobuild
  simp [hRow, hFin]

/-- Once a lease is unexpired `failed`, `finish` and `renew` by any owner return `lost` unchanged. -/
theorem failed_blocks_finish_and_renew
    (st : SysState) (cid anyOwner : Nat) (r : LeaseRow)
    (hRow : st.leases cid = some r)
    (hFail : r.status = .failed) :
    stepCobuild st cid .finish anyOwner = (st, { state := .lost, retryAfterMs := 0 }) ∧
      stepCobuild st cid .renew anyOwner = (st, { state := .lost, retryAfterMs := 0 }) := by
  unfold stepCobuild
  simp [hRow, hFail]

/-- Waiters polling `acquire` while a terminal row (`finished`/`failed`) is unexpired observe
that terminal status with zero mutation. -/
theorem terminal_visible_to_waiters
    (st : SysState) (cid waiter : Nat) (r : LeaseRow)
    (hRow : st.leases cid = some r)
    (hUnexp : st.now < r.expiresAt) :
    (r.status = .finished → stepCobuild st cid .acquire waiter = (st, { state := .finished, retryAfterMs := 0 })) ∧
      (r.status = .failed → stepCobuild st cid .acquire waiter = (st, { state := .failed, retryAfterMs := 0 })) := by
  have hNotExp : ¬ r.expiresAt ≤ st.now := by omega
  constructor
  · intro hS
    unfold stepCobuild
    simp [hRow, hNotExp, hS]
  · intro hS
    unfold stepCobuild
    simp [hRow, hNotExp, hS]

/-- A non-owner can never mutate an active lease via any cobuild operation. -/
theorem non_owner_cannot_mutate_active_lease
    (st : SysState) (cid o1 o2 : Nat) (op : CobuildOp)
    (hHeld : holdsLease st cid o1 = true)
    (hNe : o2 ≠ o1) :
    (stepCobuild st cid op o2).1 = st := by
  unfold holdsLease at hHeld
  cases hRow : st.leases cid with
  | none => simp [hRow] at hHeld
  | some r =>
    simp [hRow] at hHeld
    rcases hHeld with ⟨⟨hS, hO⟩, hT⟩
    have hNotExp : ¬ r.expiresAt ≤ st.now := by omega
    have hOwnNe : r.owner ≠ o2 := by omega
    cases op <;> unfold stepCobuild <;> simp [hRow, hNotExp, hS, hOwnNe]

/-- Fenced `/ac` publication requires an active lease: any owner not holding the lease gets
`fenced` and leaves `/ac` completely unchanged. -/
theorem fenced_put_requires_held_lease
    (st : SysState) (key body res cid owner : Nat)
    (hNotHeld : holdsLease st cid owner = false) :
    stepAcPutFenced st key body res cid owner = (st, .fenced) := by
  simp [stepAcPutFenced, hNotHeld]

/-- After expired-lease takeover by `o2 ≠ o1`, stale `o1` is always fenced from publishing to `/ac`. -/
theorem fenced_put_stale_owner_after_takeover
    (st : SysState) (cid o1 o2 key body res : Nat) (r : LeaseRow)
    (hRow : st.leases cid = some r)
    (hExp : r.expiresAt ≤ st.now)
    (hOld : r.owner = o1)
    (hNe : o2 ≠ o1) :
    let st1 := (stepCobuild st cid .acquire o2).1
    stepAcPutFenced st1 key body res cid o1 = (st1, .fenced) := by
  have hNe' : o1 ≠ o2 := hNe.symm
  have hOwned : (stepCobuild st cid .acquire o2).2.state = .owned := by
    unfold stepCobuild
    simp [hRow, hExp, hOld, hNe']
  have hNotHeld := (acquire_grants_exclusive_ownership st cid o2 hOwned).2 o1 hNe'
  exact fenced_put_requires_held_lease (stepCobuild st cid .acquire o2).1 key body res cid o1 hNotHeld

/-- First-writer-wins immutability of `/ac`: once a key is stored, neither unfenced nor fenced
publication ever overwrites its stored entry. -/
theorem ac_first_writer_wins_immutable
    (st : SysState) (key body res cid owner : Nat) (e : AcEntry)
    (hStored : st.ac key = some e) :
    (stepAcPutUnfenced st key body res).1 = st ∧
      (stepAcPutFenced st key body res cid owner).1 = st := by
  constructor
  · unfold stepAcPutUnfenced
    simp only [hStored]
    split <;> rfl
  · unfold stepAcPutFenced
    split
    · unfold stepAcPutUnfenced
      simp only [hStored]
      split <;> rfl
    · rfl

/-- Idempotent publication classification: publishing to an existing key yields `identical`
iff the canonical result matches, and `conflict` otherwise, without mutating `/ac`. -/
theorem ac_put_idempotent_classification
    (st : SysState) (key body res : Nat) (e : AcEntry)
    (hStored : st.ac key = some e) :
    (res = e.result → stepAcPutUnfenced st key body res = (st, .identical)) ∧
      (res ≠ e.result → stepAcPutUnfenced st key body res = (st, .conflict)) := by
  constructor
  · intro hEq
    unfold stepAcPutUnfenced
    simp [hStored, hEq]
  · intro hNe
    have hNe' : e.result ≠ res := fun h => hNe h.symm
    unfold stepAcPutUnfenced
    simp [hStored, hNe']

/-- Separation of domains: cobuild transitions never mutate `/ac`, and `/ac` operations never mutate leases. -/
theorem cobuild_ac_domain_separation
    (st : SysState) (cid owner key body res : Nat) (op : CobuildOp) :
    (stepCobuild st cid op owner).1.ac = st.ac ∧
      (stepAcPutUnfenced st key body res).1.leases = st.leases ∧
      (stepAcPutFenced st key body res cid owner).1.leases = st.leases ∧
      (stepAcDelete st key).1.leases = st.leases := by
  refine ⟨?_, ?_, ?_, ?_⟩
  · cases op with
    | acquire =>
      cases hRow : st.leases cid with
      | none => simp [stepCobuild, hRow, setLeaseAndGen]
      | some r =>
        by_cases hExp : r.expiresAt ≤ st.now
        · by_cases hOwn : r.owner = owner <;> simp [stepCobuild, hRow, hExp, hOwn, setLeaseAndGen]
        · cases hStat : r.status with
          | finished => simp [stepCobuild, hRow, hExp, hStat]
          | failed => simp [stepCobuild, hRow, hExp, hStat]
          | leased => by_cases hOwn : r.owner = owner <;> simp [stepCobuild, hRow, hExp, hStat, hOwn, setLease]
    | renew =>
      cases hRow : st.leases cid with
      | none => simp [stepCobuild, hRow]
      | some r =>
        by_cases hC : r.status = .leased ∧ r.owner = owner ∧ st.now < r.expiresAt <;>
          simp [stepCobuild, hRow, hC, setLease]
    | finish =>
      cases hRow : st.leases cid with
      | none => simp [stepCobuild, hRow]
      | some r =>
        by_cases hC1 : r.status = .leased ∧ r.owner = owner ∧ st.now < r.expiresAt
        · simp [stepCobuild, hRow, hC1, setLease]
        · by_cases hC2 : r.status = .finished ∧ r.owner = owner ∧ st.now < r.expiresAt <;>
            simp [stepCobuild, hRow, hC1, hC2]
    | fail =>
      cases hRow : st.leases cid with
      | none => simp [stepCobuild, hRow]
      | some r =>
        by_cases hC1 : r.status = .leased ∧ r.owner = owner ∧ st.now < r.expiresAt
        · simp [stepCobuild, hRow, hC1, setLease]
        · by_cases hC2 : r.status = .failed ∧ r.owner = owner ∧ st.now < r.expiresAt <;>
            simp [stepCobuild, hRow, hC1, hC2]
  · cases hA : st.ac key with
    | none => simp [stepAcPutUnfenced, hA, setAc]
    | some e => by_cases hEq : e.result = res <;> simp [stepAcPutUnfenced, hA, hEq]
  · by_cases hH : holdsLease st cid owner = true
    · cases hA : st.ac key with
      | none => simp [stepAcPutFenced, hH, stepAcPutUnfenced, hA, setAc]
      | some e => by_cases hEq : e.result = res <;> simp [stepAcPutFenced, hH, stepAcPutUnfenced, hA, hEq]
    · simp [stepAcPutFenced, hH]
  · cases hA : st.ac key <;> simp [stepAcDelete, hA, setAc]

/-- Cleanup safety: neither inline cleanup nor scheduled retention (even with a future cutoff)
ever deletes an active lease or an unexpired terminal marker. -/
theorem prune_never_deletes_unexpired
    (st : SysState) (cid excludeCid cutoffMs : Nat) (r : LeaseRow)
    (hRow : st.leases cid = some r)
    (hUnexp : st.now < r.expiresAt) :
    (stepPruneInline st excludeCid).leases cid = some r ∧
      (stepPruneRetention st cutoffMs).leases cid = some r := by
  constructor
  · have hNotGrace : ¬ (cid ≠ excludeCid ∧ r.expiresAt + cleanupGraceMs ≤ st.now) := by
      intro ⟨_, hG⟩
      omega
    simp [stepPruneInline, hRow, hNotGrace]
  · have hNotCut : ¬ r.expiresAt ≤ min cutoffMs st.now := by omega
    simp [stepPruneRetention, hRow, hNotCut]

/-- Inline cleanup strictly respects the excluded target key and the 60s cleanup grace window. -/
theorem pruneInline_respects_grace_and_exclude
    (st : SysState) (cid excludeCid : Nat) (r : LeaseRow)
    (hRow : st.leases cid = some r)
    (hGuard : cid = excludeCid ∨ st.now < r.expiresAt + cleanupGraceMs) :
    (stepPruneInline st excludeCid).leases cid = some r := by
  have hNotDel : ¬ (cid ≠ excludeCid ∧ r.expiresAt + cleanupGraceMs ≤ st.now) := by
    intro ⟨hNe, hLe⟩
    cases hGuard with
    | inl hEq => exact hNe hEq
    | inr hLt => omega
  simp [stepPruneInline, hRow, hNotDel]

/-- Cross-key isolation for cobuild leases: operating on `cid` never touches any `cid' ≠ cid`. -/
theorem cross_key_isolation_cobuild
    (st : SysState) (cid cid' owner : Nat) (op : CobuildOp)
    (hNe : cid' ≠ cid) :
    (stepCobuild st cid op owner).1.leases cid' = st.leases cid' ∧
      (stepCobuild st cid op owner).1.maxGen cid' = st.maxGen cid' := by
  cases op with
  | acquire =>
    cases hRow : st.leases cid with
    | none => simp [stepCobuild, hRow, setLeaseAndGen, hNe]
    | some r =>
      by_cases hExp : r.expiresAt ≤ st.now
      · by_cases hOwn : r.owner = owner <;> simp [stepCobuild, hRow, hExp, hOwn, setLeaseAndGen, hNe]
      · cases hStat : r.status with
        | finished => simp [stepCobuild, hRow, hExp, hStat]
        | failed => simp [stepCobuild, hRow, hExp, hStat]
        | leased => by_cases hOwn : r.owner = owner <;> simp [stepCobuild, hRow, hExp, hStat, hOwn, setLease, hNe]
  | renew =>
    cases hRow : st.leases cid with
    | none => simp [stepCobuild, hRow]
    | some r =>
      by_cases hC : r.status = .leased ∧ r.owner = owner ∧ st.now < r.expiresAt <;>
        simp [stepCobuild, hRow, hC, setLease, hNe]
  | finish =>
    cases hRow : st.leases cid with
    | none => simp [stepCobuild, hRow]
    | some r =>
      by_cases hC1 : r.status = .leased ∧ r.owner = owner ∧ st.now < r.expiresAt
      · simp [stepCobuild, hRow, hC1, setLease, hNe]
      · by_cases hC2 : r.status = .finished ∧ r.owner = owner ∧ st.now < r.expiresAt <;>
          simp [stepCobuild, hRow, hC1, hC2]
  | fail =>
    cases hRow : st.leases cid with
    | none => simp [stepCobuild, hRow]
    | some r =>
      by_cases hC1 : r.status = .leased ∧ r.owner = owner ∧ st.now < r.expiresAt
      · simp [stepCobuild, hRow, hC1, setLease, hNe]
      · by_cases hC2 : r.status = .failed ∧ r.owner = owner ∧ st.now < r.expiresAt <;>
          simp [stepCobuild, hRow, hC1, hC2]

/-- Cross-key isolation for action cache: mutating `key` never touches any `key' ≠ key`. -/
theorem cross_key_isolation_ac
    (st : SysState) (key key' body res cid owner : Nat)
    (hNe : key' ≠ key) :
    (stepAcPutUnfenced st key body res).1.ac key' = st.ac key' ∧
      (stepAcPutFenced st key body res cid owner).1.ac key' = st.ac key' ∧
      (stepAcDelete st key).1.ac key' = st.ac key' := by
  refine ⟨?_, ?_, ?_⟩
  · cases hA : st.ac key with
    | none => simp [stepAcPutUnfenced, hA, setAc, hNe]
    | some e => by_cases hEq : e.result = res <;> simp [stepAcPutUnfenced, hA, hEq]
  · by_cases hH : holdsLease st cid owner = true
    · cases hA : st.ac key with
      | none => simp [stepAcPutFenced, hH, stepAcPutUnfenced, hA, setAc, hNe]
      | some e => by_cases hEq : e.result = res <;> simp [stepAcPutFenced, hH, stepAcPutUnfenced, hA, hEq]
    · simp [stepAcPutFenced, hH]
  · cases hA : st.ac key <;> simp [stepAcDelete, hA, setAc, hNe]

/-- Monotonicity of server clock and fencing-token ceiling across every single action. -/
theorem action_monotone_now_and_maxGen (st : SysState) (a : Action) :
    st.now ≤ (applyAction st a).now ∧ ∀ cid, st.maxGen cid ≤ (applyAction st a).maxGen cid := by
  cases a with
  | advance dt =>
    exact ⟨Nat.le_add_right st.now dt, fun _ => Nat.le_refl _⟩
  | cobuild cid op owner =>
    cases op with
    | acquire =>
      cases hRow : st.leases cid with
      | none =>
        refine ⟨by simp [applyAction, stepCobuild, hRow, setLeaseAndGen], fun k => ?_⟩
        by_cases hK : k = cid <;> simp [applyAction, stepCobuild, hRow, setLeaseAndGen, hK]
      | some r =>
        by_cases hExp : r.expiresAt ≤ st.now
        · by_cases hOwn : r.owner = owner
          · simp [applyAction, stepCobuild, hRow, hExp, hOwn]
          · refine ⟨by simp [applyAction, stepCobuild, hRow, hExp, hOwn, setLeaseAndGen], fun k => ?_⟩
            by_cases hK : k = cid <;> simp [applyAction, stepCobuild, hRow, hExp, hOwn, setLeaseAndGen, hK]
        · cases hStat : r.status with
          | finished => simp [applyAction, stepCobuild, hRow, hExp, hStat]
          | failed => simp [applyAction, stepCobuild, hRow, hExp, hStat]
          | leased => by_cases hOwn : r.owner = owner <;> simp [applyAction, stepCobuild, hRow, hExp, hStat, hOwn, setLease]
    | renew =>
      cases hRow : st.leases cid with
      | none => simp [applyAction, stepCobuild, hRow]
      | some r =>
        by_cases hC : r.status = .leased ∧ r.owner = owner ∧ st.now < r.expiresAt <;>
          simp [applyAction, stepCobuild, hRow, hC, setLease]
    | finish =>
      cases hRow : st.leases cid with
      | none => simp [applyAction, stepCobuild, hRow]
      | some r =>
        by_cases hC1 : r.status = .leased ∧ r.owner = owner ∧ st.now < r.expiresAt
        · simp [applyAction, stepCobuild, hRow, hC1, setLease]
        · by_cases hC2 : r.status = .finished ∧ r.owner = owner ∧ st.now < r.expiresAt <;>
            simp [applyAction, stepCobuild, hRow, hC1, hC2]
    | fail =>
      cases hRow : st.leases cid with
      | none => simp [applyAction, stepCobuild, hRow]
      | some r =>
        by_cases hC1 : r.status = .leased ∧ r.owner = owner ∧ st.now < r.expiresAt
        · simp [applyAction, stepCobuild, hRow, hC1, setLease]
        · by_cases hC2 : r.status = .failed ∧ r.owner = owner ∧ st.now < r.expiresAt <;>
            simp [applyAction, stepCobuild, hRow, hC1, hC2]
  | acPutUnfenced key body result =>
    cases hA : st.ac key with
    | none => simp [applyAction, stepAcPutUnfenced, hA, setAc]
    | some e => by_cases hEq : e.result = result <;> simp [applyAction, stepAcPutUnfenced, hA, hEq]
  | acPutFenced key body result cid owner =>
    by_cases hH : holdsLease st cid owner = true
    · cases hA : st.ac key with
      | none => simp [applyAction, stepAcPutFenced, hH, stepAcPutUnfenced, hA, setAc]
      | some e => by_cases hEq : e.result = result <;> simp [applyAction, stepAcPutFenced, hH, stepAcPutUnfenced, hA, hEq]
    · simp [applyAction, stepAcPutFenced, hH]
  | acDelete key =>
    cases hA : st.ac key <;> simp [applyAction, stepAcDelete, hA, setAc]
  | pruneInline excludeCid =>
    exact ⟨Nat.le_refl _, fun _ => Nat.le_refl _⟩
  | pruneRetention cutoffMs =>
    exact ⟨Nat.le_refl _, fun _ => Nat.le_refl _⟩

/-- Every system action preserves `SysWellFormed`. -/
theorem action_preserves_wellFormed (st : SysState) (a : Action) (hWf : SysWellFormed st) :
    SysWellFormed (applyAction st a) := by
  intro k r hRow
  cases a with
  | advance dt =>
    rcases hWf k r hRow with ⟨h1, h2, h3, h4⟩
    exact ⟨h1, h2, h3, Nat.le_trans h4 (Nat.le_add_right st.now dt)⟩
  | cobuild cid op owner =>
    by_cases hK : k = cid
    · subst hK
      cases op with
      | acquire =>
        cases hCur : st.leases k with
        | none =>
          simp only [applyAction, stepCobuild, hCur, setLeaseAndGen, ↓reduceIte] at hRow ⊢
          cases hRow
          exact ⟨Nat.succ_pos _, Nat.le_refl _, by simp [leaseMs], Nat.le_refl _⟩
        | some rOld =>
          by_cases hExp : rOld.expiresAt ≤ st.now
          · by_cases hOwn : rOld.owner = owner
            · simp only [applyAction, stepCobuild, hCur, hExp, hOwn, ↓reduceIte] at hRow ⊢
              cases hRow
              exact hWf k r hCur
            · simp only [applyAction, stepCobuild, hCur, hExp, hOwn, ↓reduceIte, setLeaseAndGen] at hRow ⊢
              cases hRow
              exact ⟨Nat.succ_pos _, Nat.le_refl _, by simp [leaseMs], Nat.le_refl _⟩
          · cases hStat : rOld.status with
            | finished =>
              simp only [applyAction, stepCobuild, hCur, hExp, hStat, ↓reduceIte] at hRow ⊢
              cases hRow
              exact hWf k r hCur
            | failed =>
              simp only [applyAction, stepCobuild, hCur, hExp, hStat, ↓reduceIte] at hRow ⊢
              cases hRow
              exact hWf k r hCur
            | leased =>
              by_cases hOwn : rOld.owner = owner
              · simp only [applyAction, stepCobuild, hCur, hExp, hStat, hOwn, ↓reduceIte, setLease] at hRow ⊢
                cases hRow
                rcases hWf k rOld hCur with ⟨h1, h2, _, _⟩
                exact ⟨h1, h2, by simp [leaseMs], Nat.le_refl _⟩
              · simp only [applyAction, stepCobuild, hCur, hExp, hStat, hOwn, ↓reduceIte] at hRow ⊢
                cases hRow
                exact hWf k r hCur
      | renew =>
        cases hCur : st.leases k with
        | none =>
          simp only [applyAction, stepCobuild, hCur] at hRow
          cases hRow
        | some rOld =>
          by_cases hCond : rOld.status = .leased ∧ rOld.owner = owner ∧ st.now < rOld.expiresAt
          · simp [applyAction, stepCobuild, hCur, hCond, setLease] at hRow ⊢
            subst hRow
            rcases hWf k rOld hCur with ⟨h1, h2, _, _⟩
            exact ⟨h1, h2, by simp [leaseMs], Nat.le_refl _⟩
          · simp only [applyAction, stepCobuild, hCur, hCond, ↓reduceIte] at hRow ⊢
            cases hRow
            exact hWf k r hCur
      | finish =>
        cases hCur : st.leases k with
        | none =>
          simp only [applyAction, stepCobuild, hCur] at hRow
          cases hRow
        | some rOld =>
          by_cases hCond : rOld.status = .leased ∧ rOld.owner = owner ∧ st.now < rOld.expiresAt
          · simp [applyAction, stepCobuild, hCur, hCond, setLease] at hRow ⊢
            subst hRow
            rcases hWf k rOld hCur with ⟨h1, h2, _, _⟩
            exact ⟨h1, h2, by simp [terminalTtlMs], Nat.le_refl _⟩
          · by_cases hCond2 : rOld.status = .finished ∧ rOld.owner = owner ∧ st.now < rOld.expiresAt
            · simp [applyAction, stepCobuild, hCur, hCond2] at hRow ⊢
              subst hRow
              exact hWf k rOld hCur
            · simp only [applyAction, stepCobuild, hCur, hCond, hCond2, ↓reduceIte] at hRow ⊢
              cases hRow
              exact hWf k r hCur
      | fail =>
        cases hCur : st.leases k with
        | none =>
          simp only [applyAction, stepCobuild, hCur] at hRow
          cases hRow
        | some rOld =>
          by_cases hCond : rOld.status = .leased ∧ rOld.owner = owner ∧ st.now < rOld.expiresAt
          · simp [applyAction, stepCobuild, hCur, hCond, setLease] at hRow ⊢
            subst hRow
            rcases hWf k rOld hCur with ⟨h1, h2, _, _⟩
            exact ⟨h1, h2, by simp [terminalTtlMs], Nat.le_refl _⟩
          · by_cases hCond2 : rOld.status = .failed ∧ rOld.owner = owner ∧ st.now < rOld.expiresAt
            · simp [applyAction, stepCobuild, hCur, hCond2] at hRow ⊢
              subst hRow
              exact hWf k rOld hCur
            · simp only [applyAction, stepCobuild, hCur, hCond, hCond2, ↓reduceIte] at hRow ⊢
              cases hRow
              exact hWf k r hCur
    · have ⟨hL, hG⟩ := cross_key_isolation_cobuild st cid k owner op hK
      have hNow : (stepCobuild st cid op owner).1.now = st.now := by
        cases op with
        | acquire =>
          cases hCur : st.leases cid with
          | none => simp [stepCobuild, hCur, setLeaseAndGen]
          | some rOld =>
            by_cases hExp : rOld.expiresAt ≤ st.now
            · by_cases hOwn : rOld.owner = owner <;> simp [stepCobuild, hCur, hExp, hOwn, setLeaseAndGen]
            · cases hStat : rOld.status with
              | finished => simp [stepCobuild, hCur, hExp, hStat]
              | failed => simp [stepCobuild, hCur, hExp, hStat]
              | leased => by_cases hOwn : rOld.owner = owner <;> simp [stepCobuild, hCur, hExp, hStat, hOwn, setLease]
        | renew =>
          cases hCur : st.leases cid with
          | none => simp [stepCobuild, hCur]
          | some rOld =>
            by_cases hC : rOld.status = .leased ∧ rOld.owner = owner ∧ st.now < rOld.expiresAt <;>
              simp [stepCobuild, hCur, hC, setLease]
        | finish =>
          cases hCur : st.leases cid with
          | none => simp [stepCobuild, hCur]
          | some rOld =>
            by_cases hC1 : rOld.status = .leased ∧ rOld.owner = owner ∧ st.now < rOld.expiresAt
            · simp [stepCobuild, hCur, hC1, setLease]
            · by_cases hC2 : rOld.status = .finished ∧ rOld.owner = owner ∧ st.now < rOld.expiresAt <;>
                simp [stepCobuild, hCur, hC1, hC2]
        | fail =>
          cases hCur : st.leases cid with
          | none => simp [stepCobuild, hCur]
          | some rOld =>
            by_cases hC1 : rOld.status = .leased ∧ rOld.owner = owner ∧ st.now < rOld.expiresAt
            · simp [stepCobuild, hCur, hC1, setLease]
            · by_cases hC2 : rOld.status = .failed ∧ rOld.owner = owner ∧ st.now < rOld.expiresAt <;>
                simp [stepCobuild, hCur, hC1, hC2]
      simp only [applyAction, hL, hG, hNow] at hRow ⊢
      exact hWf k r hRow
  | acPutUnfenced key body result =>
    unfold applyAction stepAcPutUnfenced at hRow ⊢
    cases hA : st.ac key with
    | none =>
      simp only [hA, setAc] at hRow ⊢
      exact hWf k r hRow
    | some _ =>
      simp only [hA] at hRow ⊢
      split at hRow <;> split <;> exact hWf k r hRow
  | acPutFenced key body result cid owner =>
    unfold applyAction stepAcPutFenced at hRow ⊢
    by_cases hH : holdsLease st cid owner = true
    · simp only [hH, ↓reduceIte] at hRow ⊢
      unfold stepAcPutUnfenced at hRow ⊢
      cases hA : st.ac key with
      | none =>
        simp only [hA, setAc] at hRow ⊢
        exact hWf k r hRow
      | some _ =>
        simp only [hA] at hRow ⊢
        split at hRow <;> split <;> exact hWf k r hRow
    · simp only [hH, Bool.false_eq_true, ↓reduceIte] at hRow ⊢
      exact hWf k r hRow
  | acDelete key =>
    unfold applyAction stepAcDelete at hRow ⊢
    cases hA : st.ac key with
    | none =>
      simp only [hA] at hRow ⊢
      exact hWf k r hRow
    | some _ =>
      simp only [hA, setAc] at hRow ⊢
      exact hWf k r hRow
  | pruneInline excludeCid =>
    simp only [applyAction, stepPruneInline] at hRow ⊢
    cases hCur : st.leases k with
    | none => simp [hCur] at hRow
    | some rOld =>
      simp only [hCur] at hRow
      split at hRow
      · cases hRow
      · cases hRow
        exact hWf k r hCur
  | pruneRetention cutoffMs =>
    simp only [applyAction, stepPruneRetention] at hRow ⊢
    cases hCur : st.leases k with
    | none => simp [hCur] at hRow
    | some rOld =>
      simp only [hCur] at hRow
      split at hRow
      · cases hRow
      · cases hRow
        exact hWf k r hCur

/-- Multi-step induction: starting from an empty state, every reachable state along any finite
action trace preserves `SysWellFormed`, monotonic server time, monotonic fencing tokens,
and single-active-owner mutual exclusion. -/
theorem trace_preserves_invariants (initialNow : Nat) (trace : List Action) :
    let st0 := emptyState initialNow
    let stN := applyTrace st0 trace
    SysWellFormed stN ∧
      st0.now ≤ stN.now ∧
      (∀ cid, st0.maxGen cid ≤ stN.maxGen cid) ∧
      (∀ cid o1 o2, holdsLease stN cid o1 = true → holdsLease stN cid o2 = true → o1 = o2) := by
  have hInitWf : SysWellFormed (emptyState initialNow) := by
    intro cid r h
    simp [emptyState] at h
  suffices hGen : ∀ (st : SysState) (tr : List Action),
      SysWellFormed st →
      SysWellFormed (applyTrace st tr) ∧
        st.now ≤ (applyTrace st tr).now ∧
        (∀ cid, st.maxGen cid ≤ (applyTrace st tr).maxGen cid) by
    rcases hGen (emptyState initialNow) trace hInitWf with ⟨hWf, hNow, hMax⟩
    exact ⟨hWf, hNow, hMax, fun cid o1 o2 h1 h2 => single_active_owner_mutex _ cid o1 o2 h1 h2⟩
  intro st tr
  induction tr generalizing st with
  | nil =>
    intro hWf
    exact ⟨hWf, Nat.le_refl _, fun _ => Nat.le_refl _⟩
  | cons a rest ih =>
    intro hWf
    have hWf1 := action_preserves_wellFormed st a hWf
    have ⟨hNow1, hMax1⟩ := action_monotone_now_and_maxGen st a
    rcases ih (applyAction st a) hWf1 with ⟨hWfN, hNowN, hMaxN⟩
    exact ⟨hWfN, Nat.le_trans hNow1 hNowN, fun cid => Nat.le_trans (hMax1 cid) (hMaxN cid)⟩

-- ============================================================================
-- Executable Golden Traces for Differential Oracle
-- ============================================================================

def encodeOutcomeState : OutcomeState → Nat
  | .owned => 1
  | .busy => 2
  | .finished => 3
  | .failed => 4
  | .lost => 5

def encodePutOutcome : PutOutcome → Nat
  | .inserted => 1
  | .identical => 2
  | .conflict => 3
  | .fenced => 4

def encodeStatusOpt : Option LeaseRow → Nat
  | none => 0
  | some r =>
    match r.status with
    | .leased => 1
    | .finished => 2
    | .failed => 3

def encodeOwnerOpt : Option LeaseRow → Nat
  | none => 0
  | some r => r.owner

def encodeAcResOpt : Option AcEntry → Nat
  | none => 0
  | some e => e.result

def runObservedAction (st : SysState) (a : Action) : SysState × List Nat :=
  let (st', tag, v1, v2) :=
    match a with
    | .advance dt => (stepAdvance st dt, 1, dt, 0)
    | .cobuild cid op owner =>
      let (s, out) := stepCobuild st cid op owner
      (s, 2, encodeOutcomeState out.state, out.retryAfterMs)
    | .acPutUnfenced key body res =>
      let (s, out) := stepAcPutUnfenced st key body res
      (s, 3, encodePutOutcome out, 0)
    | .acPutFenced key body res cid owner =>
      let (s, out) := stepAcPutFenced st key body res cid owner
      (s, 4, encodePutOutcome out, 0)
    | .acDelete key =>
      let (s, ok) := stepAcDelete st key
      (s, 5, if ok then 1 else 0, 0)
    | .pruneInline excludeCid => (stepPruneInline st excludeCid, 6, 0, 0)
    | .pruneRetention cutoffMs => (stepPruneRetention st cutoffMs, 7, 0, 0)
  let obs := [
    tag, v1, v2,
    encodeStatusOpt (st'.leases 1), encodeOwnerOpt (st'.leases 1),
    encodeStatusOpt (st'.leases 2), encodeOwnerOpt (st'.leases 2),
    encodeAcResOpt (st'.ac 1), encodeAcResOpt (st'.ac 2)
  ]
  (st', obs)

def runTrace (initialNow : Nat) (actions : List Action) : List Nat :=
  let rec go (st : SysState) : List Action → List Nat
    | [] => []
    | a :: rest =>
      let (st', obs) := runObservedAction st a
      obs ++ go st' rest
  go (emptyState initialNow) actions

/-- Trace 1: Mutual exclusion, busy retry clamping (full, partial, 1ms boundary), idempotent
acquire retry, non-owner rejection, renewal, finish idempotence, and cross-key isolation. -/
def trace1 : List Action := [
  .cobuild 1 .acquire 1,
  .cobuild 1 .acquire 2,
  .advance 28500,
  .cobuild 1 .acquire 2,
  .advance 1499,
  .cobuild 1 .acquire 2,
  .cobuild 1 .acquire 1,
  .cobuild 1 .renew 2,
  .cobuild 1 .finish 2,
  .cobuild 1 .fail 2,
  .advance 5000,
  .cobuild 1 .renew 1,
  .cobuild 2 .acquire 2,
  .cobuild 1 .finish 1,
  .cobuild 1 .finish 1,
  .cobuild 1 .acquire 2,
  .cobuild 1 .renew 1,
  .cobuild 1 .fail 1,
  .cobuild 1 .finish 2,
  .cobuild 2 .renew 2
]

/-- Trace 2: Exact expiry boundary, stale same-owner rejection, expired-lease takeover,
fenced `/ac` publication by active vs stale owner, first-writer-wins immutability,
post-finish fencing, and unfenced `/ac` deletion & republication. -/
def trace2 : List Action := [
  .cobuild 1 .acquire 1,
  .acPutFenced 1 10 100 1 2,
  .advance 29999,
  .cobuild 1 .acquire 2,
  .advance 1,
  .cobuild 1 .acquire 1,
  .cobuild 1 .renew 1,
  .cobuild 1 .finish 1,
  .cobuild 1 .fail 1,
  .acPutFenced 1 10 100 1 1,
  .cobuild 1 .acquire 2,
  .acPutFenced 1 10 100 1 1,
  .acPutFenced 1 20 200 1 2,
  .acPutFenced 1 21 200 1 2,
  .acPutFenced 1 22 201 1 2,
  .acPutFenced 1 10 100 1 1,
  .cobuild 1 .finish 2,
  .acPutFenced 2 30 300 1 2,
  .acPutUnfenced 2 30 300,
  .acPutUnfenced 2 31 301,
  .acDelete 2,
  .acPutUnfenced 2 31 301
]

/-- Trace 3: Fail path, terminal expiry & reclaim, inline cleanup grace window,
and scheduled retention with future cutoff preserving unexpired leases. -/
def trace3 : List Action := [
  .cobuild 1 .acquire 1,
  .cobuild 1 .fail 1,
  .cobuild 1 .fail 1,
  .cobuild 1 .finish 1,
  .cobuild 1 .acquire 2,
  .cobuild 2 .acquire 2,
  .advance 30000,
  .pruneRetention 999999999,
  .cobuild 2 .acquire 3,
  .advance 30000,
  .advance 59999,
  .pruneInline 3,
  .advance 1,
  .pruneInline 4,
  .advance 3480000,
  .cobuild 1 .acquire 1,
  .cobuild 1 .acquire 3
]

def vectors : List Nat :=
  runTrace 1000000 trace1 ++
  runTrace 2000000 trace2 ++
  runTrace 3000000 trace3

end CobuildLease
