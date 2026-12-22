/-! Decision contracts of the five installed engineering patterns.
Inputs have already passed the bounded decoders. These predicates do not
assert authenticity of evidence, compiler equivalence, or provider uptime. -/
namespace PatternsSpec.Engineering

inductive Gate where
  | missing | failed | pending | passed
  deriving DecidableEq

def ready (gates : List Gate) (publicLaunch : Bool) (faster total : Nat) : Prop :=
  (∀ g ∈ gates, g = .passed) ∧
  (publicLaunch = true → total = 1000 ∧ 999 ≤ faster ∧ faster ≤ total)

theorem missing_holds {gs : List Gate} {p : Bool} {n t : Nat}
    (h : Gate.missing ∈ gs) : ¬ ready gs p n t := by
  intro r
  cases r.1 .missing h

theorem public_denominator {gs : List Gate} {n t : Nat} (h : ready gs true n t) :
    t = 1000 ∧ 999 ≤ n ∧ n ≤ 1000 := by
  obtain ⟨ht, h1, h2⟩ := h.2 rfl
  exact ⟨ht, h1, ht ▸ h2⟩

def sidecar (primary : String) (expected : String) (shadow : Option String) :=
  (primary, shadow.map fun value => (primary == expected, value == expected))

theorem primary_preserved (p e : String) (s : Option String) :
    (sidecar p e s).1 = p := rfl

theorem fault_unscored (p e : String) : (sidecar p e none).2 = none := rfl

def notify (selfOrFamily closed seen sameRepo sharedGoal sharedFile sharedContract : Bool) :=
  !(selfOrFamily || closed || seen) && ((sameRepo && (sharedGoal || sharedFile)) || sharedContract)

theorem suppress_own (a b c d e f : Bool) : notify true a b c d e f = false := by
  simp [notify]

theorem separate_repositories (a b c d e : Bool) : notify a b c false d e false = false := by
  simp [notify]

inductive Life where
  | active | maintained | dormant | archived | uncertain
  deriving DecidableEq

def classify (archived : Bool) (override : Option Life) (recent supported : Option Bool) : Life :=
  if archived then
    if override.isSome && override != some .archived then .uncertain else .archived
  else override.getD (if recent == some true then .active else
    if supported == some true then .maintained else
    if recent.isNone || supported.isNone then .uncertain else .dormant)

theorem unknown_activity (b : Option Bool) : classify false none none b ≠ .dormant := by
  cases b with
  | none => decide
  | some x => cases x <;> decide

theorem archive_conflict (r s : Option Bool) :
    classify true (some .active) r s = .uncertain := rfl

def eligible (changes train held failures before after setup heldBefore heldAfter : Nat) : Prop :=
  changes > 0 ∧ train > 0 ∧ held > 0 ∧ failures = 0 ∧
    heldBefore > heldAfter ∧ before > after + setup

theorem no_regressions {c t h f b a s x y : Nat} (ok : eligible c t h f b a s x y) :
    f = 0 ∧ x > y ∧ b - a > s := by
  unfold eligible at ok
  omega

end PatternsSpec.Engineering
