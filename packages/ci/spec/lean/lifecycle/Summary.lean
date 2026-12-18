import Live
import Reporting

/-!
The handoff from Feedback.reduceSummary to GitHub.terminal. We model the
counts and verdict fields of a successfully decoded receipt. Transport,
schema bounds, timing and diagnostics are outside this projection.
-/
namespace Summary

open Live (Row verified passed)

def reduce (revision : Nat) (ok stale : Bool) : List Row → Reporting.Receipt
  | [] => ⟨revision, ok && !stale, 0, 0, 0, 0⟩
  | (_, status) :: rest =>
    let r := reduce revision ok stale rest
    match status with
    | .ran => { r with ran := r.ran + 1 }
    | .hit => { r with reused := r.reused + 1 }
    | .failed => { r with failed := r.failed + 1 }
    | .skipped => { r with incomplete := r.incomplete + 1 }

theorem counts (rev : Nat) (ok stale : Bool) (rs : List Row) :
    let r := reduce rev ok stale rs
    r.revision = rev ∧ r.ok = (ok && !stale) ∧
    r.ran + r.reused + r.failed + r.incomplete = rs.length ∧
    (r.failed = 0 ∧ r.incomplete = 0 ↔ rs.all passed) := by
  induction rs with
  | nil => simp [reduce]
  | cons row rest ih =>
    obtain ⟨label, status⟩ := row
    cases status <;> simp [reduce, Live.passed] at ih ⊢ <;> grind

/-- With the decoded summary, the writer can only publish a live success
for the same revision, a successful job and a receipt within the size limit. -/
theorem green_iff (head rev size : Nat) (job : Reporting.Job) (x s stale : Bool)
    (rs : List Row) (plan : Option (List Nat)) :
    Reporting.conclusion (Reporting.terminal head job size
      (some (reduce rev (verified x s rs plan) stale rs))) = .success ↔
    job = .success ∧ 0 < size ∧ size ≤ 8192 ∧ rev = head ∧
      Live.finish x s stale rs plan = .success := by
  obtain ⟨revision, ok, total, clean⟩ := counts rev (verified x s rs plan) stale rs
  rw [Reporting.success_iff, Live.green_iff]
  simp [revision, ok]
  have nonempty : rs ≠ [] ↔ rs.length > 0 := List.length_pos_iff.symm
  simp [Live.verified] at clean total ⊢
  grind

-- Every pair of statuses, plus empty, single, duplicate and mixed receipts.
def rows : List (List Row) :=
  let statuses := [Live.Status.ran, .hit, .failed, .skipped]
  [[], [(0,.hit), (0,.ran)], [(0,.ran), (1,.hit), (2,.failed), (3,.skipped)]] ++
    statuses.flatMap fun a => [[(0,a)]] ++ statuses.map fun b => [(0,a), (1,b)]

def vectors : List Nat := rows.flatMap fun rs =>
  [[], [0,1]].flatMap fun plan =>
  [false,true].flatMap fun stale =>
    let r := reduce 1 (verified true true rs (some plan)) stale rs
    [r.ran, r.reused, r.failed, r.incomplete, if r.ok then 1 else 0] ++
      [Reporting.Job.success, .failure].map fun job =>
        Reporting.encode (Reporting.terminal 1 job 256 (some r))

end Summary
