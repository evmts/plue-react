/- The label gate in live/Selection, freshness in live/Check and the public verdict
   in live/Feedback. Labels are arbitrary IDs. A hint is never a final receipt. -/
namespace Live

inductive Status where
  | ran | hit | failed | skipped
  deriving DecidableEq

abbrev Row := Nat × Status

def passed (r : Row) : Bool := r.2 == .ran || r.2 == .hit

def complete (labels : List Nat) : Option (List Nat) → Bool
  | none => !labels.isEmpty
  | some plan => plan.all (labels.contains ·)

def verified (exitOK summaryOK : Bool) (rows : List Row) (plan : Option (List Nat)) : Bool :=
  let labels := rows.map Prod.fst
  exitOK && summaryOK && decide labels.Nodup && rows.all passed && complete labels plan

inductive Verdict where
  | pending | failure | cancelled | neutral | success
  deriving DecidableEq

inductive Phase where
  | running (completed : Nat) (failureSeen : Bool)
  | stopped | stale | cancelled
  | finished (ok stale : Bool) (rows : List Row)

def publish : Phase → Verdict
  | .running .. => .pending
  | .stopped | .stale => .failure
  | .cancelled => .cancelled
  | .finished ok stale rows =>
      if !ok || stale || !(rows.all passed) then .failure
      else if rows.isEmpty then .neutral else .success

def finish (exitOK summaryOK stale : Bool) (rows : List Row) (plan : Option (List Nat)) : Verdict :=
  publish (.finished (verified exitOK summaryOK rows plan) stale rows)

theorem running_never_green (n : Nat) (seen : Bool) : publish (.running n seen) ≠ .success := by
  simp [publish]

theorem green_iff (x s stale : Bool) (rs : List Row) (plan : Option (List Nat)) :
    finish x s stale rs plan = .success ↔
    x ∧ s ∧ stale = false ∧ (rs.map Prod.fst).Nodup ∧ rs.all passed ∧
      complete (rs.map Prod.fst) plan ∧ rs ≠ [] := by
  simp only [finish, publish, verified]
  split <;> simp_all <;> grind only

theorem green_covers_plan {x s stale : Bool} {rs : List Row} {plan : List Nat}
    (green : finish x s stale rs (some plan) = .success) :
    ∀ label ∈ plan, ∃ row ∈ rs, row.1 = label ∧ passed row := by
  obtain ⟨_, _, _, _, ok, all, _⟩ := (green_iff ..).mp green
  simp [complete] at all
  intro label member
  obtain ⟨status, inside⟩ := all label member
  exact ⟨(label,status), inside, rfl, List.all_eq_true.mp ok _ inside⟩

theorem witnesses :
    finish true true false [(0,.ran), (1,.hit)] (some [1,0]) = .success ∧
    finish true true false [(0,.ran)] (some [0,1]) = .failure ∧
    finish true true false [] (some []) = .neutral ∧
    finish true true true [(0,.hit)] none = .failure := by decide

-- Two labels, all receipt sequences of length 0..2, every subset of required
-- labels (and no plan), all exit/summary/freshness combinations.
def vectors : List Nat := Id.run do
  let alphabet : List Row := [0,1].flatMap fun l =>
    [Status.ran, .hit, .failed, .skipped].map fun s => (l,s)
  let mut out := []
  for rows in [[]] ++ (alphabet.map fun a => [a]) ++
      (alphabet.flatMap fun a => alphabet.map fun b => [a,b]) do
    for plan in [none, some [], some [0], some [1], some [0,1]] do
      for x in [false,true] do
        for s in [false,true] do
          for stale in [false,true] do
            let code := match finish x s stale rows plan with
              | .success => 2 | .neutral => 1 | _ => 0
            out := (code + (if verified x s rows plan then 4 else 0)) :: out
  return out.reverse

end Live
