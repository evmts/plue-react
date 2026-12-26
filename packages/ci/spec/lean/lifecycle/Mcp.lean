/-!
The stdio MCP server consumes segments of decoded text, split at LF.
Lengths are UTF-16 code units. None in the accumulator means overflow.
A missing output defers dispatch. An output of zero dispatches an empty
frame, which produces a parse error for both blank and oversized lines.
-/
namespace Mcp

def limit := 65536

abbrev Pending := Option Nat

def append (pending : Pending) (units : Nat) : Pending :=
  match pending with
  | none => none
  | some n => if n + units ≤ limit then some (n + units) else none

def step (pending : Pending) (units : Nat) (newline : Bool) : Pending × Option Nat :=
  let next := append pending units
  if newline then (some 0, some (next.getD 0)) else (next, none)

theorem exact_limit (n m : Nat) (full : n + m = limit) :
    step (some n) m true = (some 0, some limit) := by
  simp [step, append, full]

theorem too_long (n m : Nat) (over : limit < n + m) :
    step (some n) m false = (none, none) := by
  simp [step, append, Nat.not_le.mpr over]

theorem no_early_dispatch (p : Pending) (m : Nat) : (step p m false).2 = none := rfl

theorem newline_resets (p : Pending) (m : Nat) : (step p m true).1 = some 0 := rfl

theorem output_bounded (p : Pending) (m n : Nat) (endLine : Bool)
    (sent : (step p m endLine).2 = some n) : n ≤ limit := by
  cases endLine with
  | false => contradiction
  | true =>
    cases p with
    | none =>
      have eq : n = 0 := (Option.some.inj sent).symm
      exact eq ▸ Nat.zero_le _
    | some k =>
      simp only [step, append, if_true] at sent
      split at sent
      · rename_i within
        have eq : k + m = n := Option.some.inj sent
        exact eq ▸ within
      · have eq : 0 = n := Option.some.inj sent
        exact eq ▸ Nat.zero_le _

theorem split_invariant (p : Pending) (a b : Nat) :
    append (append p a) b = append p (a + b) := by
  cases p with
  | none => rfl
  | some n =>
    by_cases h : n + a ≤ limit
    · simp [append, h, Nat.add_assoc]
    · have large : ¬ n + a + b ≤ limit := fun h' => h (Nat.le_trans (Nat.le_add_right _ _) h')
      simp [append, h, ← Nat.add_assoc, large]

theorem arbitrary_splits (p : Pending) (parts : List Nat) :
    parts.foldl append p = match parts with
      | [] => p
      | _ :: _ => append p parts.sum := by
  induction parts generalizing p with
  | nil => rfl
  | cons x xs ih =>
    rw [List.foldl_cons, ih]
    cases xs with
    | nil => simp
    | cons y ys => simp [split_invariant]

theorem overflow_sticky (parts : List Nat) : parts.foldl append none = none := by
  rw [arbitrary_splits]
  cases parts <;> rfl

theorem overflow_dispatch (parts : List Nat) (tail : Nat) :
    step (parts.foldl append none) tail true = (some 0, some 0) := by
  rw [overflow_sticky]
  rfl

theorem recovery (p : Pending) (tail next : Nat) (within : next ≤ limit) :
    step (step p tail true).1 next true = (some 0, some next) := by
  simp [step, append, within]

theorem two_unit_boundary : step (some 65534) 2 true = (some 0, some 65536) := by decide
theorem two_unit_overflow : step (some 65535) 2 true = (some 0, some 0) := by decide
theorem lost_prefix_not_reused : step (append (some 65536) 1) 1 true = (some 0, some 0) := by decide

/-- In base 65538, zero means no dispatch, all other digits are the dispatched length plus one. -/
private def encode (reply : Option Nat) := (reply.map (· + 1)).getD 0

private def sizes := [0, 1, 2, 65535, 65536, 65537]

def vectors : List Nat :=
  sizes.flatMap fun a => sizes.flatMap fun b => sizes.flatMap fun c =>
    [false, true].flatMap fun x => [false, true].map fun y =>
      let first := step (some 0) a x
      let second := step first.1 b y
      let third := step second.1 c true
      (encode first.2 * 65538 + encode second.2) * 65538 + encode third.2

theorem empty_newline_flush (p : Pending) (units : Nat) :
    step (step p units false).1 0 true = step p units true := by
  change (some 0, some ((append (append p units) 0).getD 0)) =
    (some 0, some ((append p units).getD 0))
  rw [split_invariant, Nat.add_zero]

end Mcp
