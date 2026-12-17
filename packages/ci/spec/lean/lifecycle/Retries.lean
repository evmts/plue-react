/- contract/RunRecord: retry evidence and the order-independent verdict of a split check. -/
namespace Retries

inductive Status where
  | ran | hit | failed | skipped
  deriving DecidableEq

inductive Verdict where
  | skipped | pass | flaky | fail
  deriving DecidableEq

open Verdict

def verdict (status : Status) (attempts : List Bool) : Verdict :=
  if status = .skipped then skipped
  else if attempts.isEmpty then (if status = .failed then fail else pass)
  else if true ∈ attempts then (if false ∈ attempts then flaky else pass)
  else fail

theorem mixed_iff (s : Status) (xs : List Bool) :
    verdict s xs = flaky ↔ s ≠ .skipped ∧ true ∈ xs ∧ false ∈ xs := by
  unfold verdict
  cases xs <;> simp <;> grind only

def join : Verdict → Verdict → Verdict
  | fail, _ | _, fail => fail
  | flaky, _ | _, flaky => flaky
  | pass, _ | _, pass => pass
  | _, _ => skipped

def combine (vs : List Verdict) : Verdict := vs.foldr join skipped

theorem commutative (a b : Verdict) : join a b = join b a := by
  cases a <;> cases b <;> rfl

theorem associative (a b c : Verdict) : join (join a b) c = join a (join b c) := by
  cases a <;> cases b <;> cases c <;> rfl

theorem merge_shards (xs ys : List Verdict) :
    combine (xs ++ ys) = join (combine xs) (combine ys) := by
  induction xs with
  | nil => simp [combine]; cases ys.foldr join skipped <;> rfl
  | cons a xs ih => simp [combine, associative] at ih ⊢; rw [ih]

theorem failure_iff (xs : List Verdict) : combine xs = fail ↔ fail ∈ xs := by
  induction xs with
  | nil => simp [combine]
  | cons v xs ih =>
    change join v (combine xs) = fail ↔ _
    rw [List.mem_cons, ← ih]
    cases v <;> cases combine xs <;> decide

theorem witnesses :
    verdict .failed [false,true] = flaky ∧ combine [pass,flaky,pass] = flaky ∧
    combine [flaky,fail,pass] = fail ∧ combine [] = skipped := by decide

def words {α : Type} (alphabet : List α) : Nat → List (List α)
  | 0 => [[]]
  | n+1 => [] :: (alphabet.flatMap fun a => (words alphabet n).map (a :: ·))

def encode : Verdict → Nat
  | skipped => 0 | pass => 1 | flaky => 2 | fail => 3

def vectors : List Nat :=
  ([Status.ran, .hit, .failed, .skipped].flatMap fun s =>
    (words [false,true] 5).map fun xs => encode (verdict s xs)) ++
  ((words [skipped,pass,flaky,fail] 4).map fun xs => encode (combine xs))

end Retries
