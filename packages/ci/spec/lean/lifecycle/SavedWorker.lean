/- Saved benchmark finalization and generation bounds in cli/SavedProgram.vibe.
   "verified" means the worker decoded the report, checked its checkpoint
   count and final revision, matched the pinned plan and took a digest.
   The generation model takes natural numbers in canonical decimal notation. -/
namespace SavedWorker

inductive State where
  | complete | mismatch | stopped | stale | failed
  deriving DecidableEq

abbrev Outcome := State × Nat

def finish (code : Nat) (verified changed stop : Bool) : Outcome :=
  if code = 0 ∧ verified then (.complete, 0)
  else if code = 1 ∧ verified then (.mismatch, 1)
  else if changed then (.stale, 4)
  else if stop ∨ code = 130 ∨ code = 143 then (.stopped, 143)
  else (.failed, if code < 2 then 4 else code)

variable (code : Nat) (verified changed stop : Bool)

theorem complete_iff :
    (finish code verified changed stop).1 = .complete ↔ code = 0 ∧ verified := by
  unfold finish
  repeat' split
  all_goals grind

theorem mismatch_iff :
    (finish code verified changed stop).1 = .mismatch ↔ code = 1 ∧ verified := by
  unfold finish
  repeat' split
  all_goals grind

theorem stale_beats_cancellation : finish code false true stop = (.stale, 4) := by
  simp [finish]

theorem cancellation_normalized (h : stop ∨ code = 130 ∨ code = 143) :
    finish code false false stop = (.stopped, 143) := by
  simp [finish, h]

theorem no_report_no_success : (finish code false changed stop).2 ≥ 2 := by
  unfold finish
  repeat' split
  all_goals grind

theorem verified_result_pinned (h : code ≤ 1) :
    finish code true changed stop = finish code true false false := by
  have cases : code = 0 ∨ code = 1 := by omega
  rcases cases with rfl | rfl <;> rfl

def readable (n : Nat) : Bool := decide (1 ≤ n ∧ n ≤ 99999999)

def next (current : Nat) : Option Nat :=
  if readable (current + 1) then some (current + 1) else none

theorem next_iff (current attempt : Nat) :
    next current = some attempt ↔ attempt = current + 1 ∧ attempt ≤ 99999999 := by
  simp [next, readable]
  omega

theorem published_readable (current attempt : Nat) (h : next current = some attempt) :
    readable attempt = true := by
  have bounds := (next_iff current attempt).mp h
  simp [readable]
  omega

theorem exhausted_iff (current : Nat) : next current = none ↔ current ≥ 99999999 := by
  simp [next, readable]
  omega

theorem first_launch : next 0 = some 1 := by decide
theorem last_launch : next 99999998 = some 99999999 := by decide
theorem no_unreadable_retry : next 99999999 = none := by decide
theorem changed_head_after_capture : finish 1 true true true = (.mismatch, 1) := by decide
theorem invalid_success : finish 0 false false false = (.failed, 4) := by decide

def encode (outcome : Outcome) : Nat :=
  let state := match outcome.1 with
    | .complete => 0 | .mismatch => 1 | .stopped => 2 | .stale => 3 | .failed => 4
  1000 * state + outcome.2

def vectors : List Nat := Id.run do
  let mut out := []
  for c in [0,1,2,3,4,7,124,129,130,137,143,255] do
    for valid in [false,true] do
      for stale in [false,true] do
        for stopped in [false,true] do
          out := encode (finish c valid stale stopped) :: out
  for n in [0,1,2,9,10,9999999,10000000,99999998,99999999,100000000] do
    out := (readable n).toNat :: out
    out := (next n).getD 0 :: out
  return out.reverse

end SavedWorker
