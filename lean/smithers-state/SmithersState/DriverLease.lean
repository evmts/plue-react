/-!
# The single-driver lease of a shared terminal

A model of who may drive (write to, resize) a shared sandbox terminal.

Source read (canonical `main` at 72db8cfb):

* `apps/sh/worker/DriverLease.ts`: `joinLease`, `claimDriver`,
  `releaseDriver`, `leaveLease`, `isDriver`. The functions are pure, so each
  definition below follows its source branch by branch.
* `apps/sh/worker/SandboxObject.ts`: the callers, which gate input on
  `isDriver(lease, client.principal.id)`.

The model is an abstraction written by hand. Nothing here is extracted from,
or checked against, the TypeScript. `acquiredAt` is left out: no decision
reads it. A principal's `type` (`human` or `agent`) is the `agent` flag.

Self contained: Lean 4 core only, no proof placeholders or additional axioms.
-/

namespace SmithersState.DriverLease

structure Principal where
  id : Nat
  agent : Bool
  deriving DecidableEq, Repr

structure Lease where
  driver : Option Principal
  viewers : List Principal
  deriving DecidableEq, Repr

def Lease.empty : Lease := { driver := none, viewers := [] }

/-- `withoutPrincipal`: equality is `samePrincipal`, the id and the type. -/
def without (list : List Principal) (p : Principal) : List Principal :=
  list.filter (fun q => decide (q ≠ p))

def priorOf : Option Principal → List Principal
  | some d => [d]
  | none => []

/-- `joinLease`. -/
def join (lease : Lease) (p : Principal) (canDrive : Bool) : Lease :=
  if lease.driver = some p then { lease with viewers := without lease.viewers p }
  else if lease.driver = none then
    if canDrive = true then { driver := some p, viewers := without lease.viewers p }
    else { lease with viewers := without lease.viewers p ++ [p] }
  else { lease with viewers := without lease.viewers p ++ [p] }

/-- `claimDriver`: the lease and whether the claim was granted. -/
def claimDriver (lease : Lease) (p : Principal) (canDrive force : Bool) : Lease × Bool :=
  if canDrive = false then (lease, false)
  else if lease.driver = some p then (lease, true)
  else if lease.driver = none then
    ({ driver := some p, viewers := without lease.viewers p }, true)
  else if force = true then
    ({ driver := some p, viewers := without lease.viewers p ++ priorOf lease.driver }, true)
  else (lease, false)

/-- `releaseDriver`. -/
def release (lease : Lease) (p : Principal) : Lease :=
  if lease.driver = some p then { driver := none, viewers := without lease.viewers p ++ [p] }
  else lease

/-- `leaveLease`. -/
def leave (lease : Lease) (p : Principal) : Lease :=
  { driver := if lease.driver = some p then none else lease.driver
    viewers := without lease.viewers p }

/-- `isDriver`: compares the principal's id only. -/
def isDriver (lease : Lease) (id : Nat) : Bool :=
  match lease.driver with
  | some d => d.id == id
  | none => false

/-! ## Who becomes the driver -/

/-- A principal that may not drive is never granted the lease. -/
theorem cannot_drive_never_granted (lease : Lease) (p : Principal) (force : Bool) :
    claimDriver lease p false force = (lease, false) := by
  simp [claimDriver]

/-- Joining without the right to drive never changes the driver. -/
theorem join_without_right_keeps_driver (lease : Lease) (p : Principal) :
    (join lease p false).driver = lease.driver := by
  by_cases h1 : lease.driver = some p
  · simp [join, h1]
  · by_cases h2 : lease.driver = none
    · simp [join, h2]
    · simp [join, h1, h2]

/-- Joining never displaces a driver. -/
theorem join_never_displaces (lease : Lease) (p d : Principal) (canDrive : Bool)
    (hd : lease.driver = some d) : (join lease p canDrive).driver = some d := by
  by_cases h : d = p
  · simp [join, hd, h]
  · simp [join, hd, h]

/-- Without force, a claim against another driver is refused and changes nothing. -/
theorem claim_refused_without_force (lease : Lease) (p d : Principal)
    (hd : lease.driver = some d) (ne : d ≠ p) :
    claimDriver lease p true false = (lease, false) := by
  simp [claimDriver, hd, ne]

/-- The driver's own claim is granted and changes nothing. -/
theorem own_claim_is_idempotent (lease : Lease) (p : Principal) (force : Bool)
    (hd : lease.driver = some p) : claimDriver lease p true force = (lease, true) := by
  simp [claimDriver, hd]

/-- A forced claim replaces the driver and keeps the prior driver as a viewer. -/
theorem forced_claim_demotes_prior (lease : Lease) (p d : Principal)
    (hd : lease.driver = some d) (ne : d ≠ p) :
    claimDriver lease p true true
      = ({ driver := some p, viewers := without lease.viewers p ++ [d] }, true) := by
  simp [claimDriver, hd, ne, priorOf]

/-- A free lease goes to the first principal that may drive and claims it. -/
theorem free_lease_is_granted (lease : Lease) (p : Principal) (force : Bool)
    (hd : lease.driver = none) :
    claimDriver lease p true force
      = ({ driver := some p, viewers := without lease.viewers p }, true) := by
  simp [claimDriver, hd]

/-- Only the driver releases the lease. -/
theorem release_by_other_changes_nothing (lease : Lease) (p : Principal)
    (h : lease.driver ≠ some p) : release lease p = lease := by
  simp [release, h]

/-- Somebody else leaving does not remove the driver. -/
theorem leave_keeps_other_driver (lease : Lease) (p d : Principal)
    (hd : lease.driver = some d) (ne : d ≠ p) : (leave lease p).driver = some d := by
  simp [leave, hd, ne]

/-! ## The id-only check -/

/-- Witness: `isDriver` answers true for a principal that is not the driver,
when it shares the driver's id and differs in type. Every other function in
the module compares the id and the type. Whether two principals of different
types can carry one id depends on how ids are minted, which this model does
not cover. -/
theorem id_check_admits_another_principal :
    ∃ (lease : Lease) (p : Principal), lease.driver ≠ some p ∧ isDriver lease p.id = true :=
  ⟨{ driver := some { id := 7, agent := false }, viewers := [] }, { id := 7, agent := true },
    by decide, by decide⟩

/-- When ids are unique across types, the id check and the lease agree. -/
theorem id_check_sound_when_ids_unique (lease : Lease) (p d : Principal)
    (hd : lease.driver = some d) (unique : d.id = p.id → d = p)
    (h : isDriver lease p.id = true) : lease.driver = some p := by
  have e : d.id = p.id := by
    simp [isDriver, hd] at h
    exact h
  rw [hd, unique e]

end SmithersState.DriverLease
