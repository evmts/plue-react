/-!
GitHub writer job after validating the environment. A revision is an opaque
identity. Missing and malformed receipts have no decoded value. Size is in
UTF-16 code units, as measured before the schema decoder runs.
-/
namespace Reporting

inductive Job where
  | missing | skipped | cancelled | failure | success
  deriving DecidableEq

structure Receipt where
  revision : Nat
  ok : Bool
  ran : Nat
  reused : Nat
  failed : Nat
  incomplete : Nat
  deriving DecidableEq

inductive Update where
  | cancelled | stopped | finished (receipt : Receipt)
  deriving DecidableEq

inductive Verdict where
  | cancelled | failure | neutral | success
  deriving DecidableEq

def consistent (head : Nat) (job : Job) (r : Receipt) : Prop :=
  r.revision = head ∧
    ((job = .failure ∧ r.ok = false) ∨
     (job = .success ∧ r.ok = true ∧ r.failed = 0 ∧ r.incomplete = 0))

def terminal (head : Nat) (job : Job) (size : Nat) (decoded : Option Receipt) : Update :=
  if job = .cancelled then .cancelled
  else if size = 0 ∨ size > 8192 then .stopped
  else match decoded with
    | none => .stopped
    | some r =>
      if r.revision ≠ head then .stopped
      else if r.ok then
        if job = .success ∧ r.failed + r.incomplete = 0 then .finished r else .stopped
      else if job = .failure then .finished r else .stopped

def conclusion : Update → Verdict
  | .cancelled => .cancelled
  | .stopped => .failure
  | .finished r =>
    if ¬r.ok ∨ r.failed > 0 ∨ r.incomplete > 0 then .failure
    else if r.ran + r.reused = 0 then .neutral else .success

variable (head : Nat) (job : Job) (size : Nat) (decoded : Option Receipt)

theorem cancellation_wins : terminal head .cancelled size decoded = .cancelled := by
  simp [terminal]

theorem missing_receipt (h : job ≠ .cancelled) : terminal head job size none = .stopped := by
  simp [terminal, h]

theorem too_large (h : job ≠ .cancelled) (large : size > 8192) :
    terminal head job size decoded = .stopped := by
  simp [terminal, h, large]

theorem wrong_revision (h : job ≠ .cancelled) (r : Receipt) (other : r.revision ≠ head) :
    terminal head job size (some r) = .stopped := by
  simp [terminal, h, other]

theorem finished_iff (r : Receipt) :
    terminal head job size decoded = .finished r ↔
      0 < size ∧ size ≤ 8192 ∧ decoded = some r ∧ consistent head job r := by
  cases decoded <;> simp only [terminal, consistent] <;> grind

theorem success_iff :
    conclusion (terminal head job size decoded) = .success ↔
      job = .success ∧ 0 < size ∧ size ≤ 8192 ∧
      ∃ r, decoded = some r ∧ r.revision = head ∧ r.ok ∧
        r.failed = 0 ∧ r.incomplete = 0 ∧ r.ran + r.reused > 0 := by
  cases update : terminal head job size decoded with
  | cancelled | stopped =>
    simp only [conclusion]
    have no : ∀ r, ¬ (0 < size ∧ size ≤ 8192 ∧ decoded = some r ∧ consistent head job r) := by
      intro r
      rw [← finished_iff]
      simp [update]
    unfold consistent at no
    grind
  | finished r =>
    have accepted := (finished_iff head job size decoded r).mp update
    unfold consistent at accepted
    simp only [conclusion]
    grind

theorem independent_success_required (green : conclusion (terminal head job size decoded) = .success) :
    job = .success := ((success_iff ..).mp green).1

theorem no_green_without_job : conclusion (terminal head .missing size decoded) ≠ .success := by
  simp [success_iff]

theorem no_green_without_receipt : conclusion (terminal head job size none) ≠ .success := by
  simp [success_iff]

theorem empty_is_neutral :
    conclusion (terminal 1 .success 100 (some ⟨1,true,0,0,0,0⟩)) = .neutral := by decide

theorem reused_is_work :
    conclusion (terminal 1 .success 8192 (some ⟨1,true,0,1,0,0⟩)) = .success := by decide

theorem contradictory_success :
    terminal 1 .success 100 (some ⟨1,true,1,0,0,1⟩) = .stopped := by decide

theorem failed_job_witness :
    terminal 1 .failure 100 (some ⟨1,false,1,0,1,0⟩) = .finished ⟨1,false,1,0,1,0⟩ := by decide

def encode (update : Update) : Nat :=
  match update with
  | .cancelled => 0
  | .stopped => 1
  | .finished _ => match conclusion update with
    | .failure => 2
    | .neutral => 3
    | .success => 4
    | .cancelled => 5

/-- The first eight examples for each job exercise empty input and decoder rejections. -/
def vectors : List Nat :=
  [Job.missing, .skipped, .cancelled, .failure, .success].flatMap fun job =>
    let invalid := [0,0,1,2,256,256,256,256].map fun len => encode (terminal 1 job len none)
    let valid := [8191,8192,8193].flatMap fun len =>
      [0,1].flatMap fun revision =>
      [false,true].flatMap fun ok =>
      [0,1].flatMap fun ran =>
      [0,1000000].flatMap fun reused =>
      [0,1].flatMap fun failed =>
      [0,1].map fun incomplete =>
        encode (terminal 1 job len (some ⟨revision, ok, ran, reused, failed, incomplete⟩))
    invalid ++ valid

end Reporting
