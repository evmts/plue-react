/-! Timeline arithmetic for the three video formats. Encoding and file decoding
    are host operations outside the scope of this model. -/
namespace PatternsSpec.Video

def durations : List (List Nat) := [[2,5,3], [3,5,5,3], [3,6,6,6,4]]

theorem delivery_times : durations.map List.sum = [10,16,25] := by decide
theorem valid_ranges : ∀ plan ∈ durations, (∀ n ∈ plan, n > 0) ∧ plan.sum < 60 := by decide

def span (start len frame : Nat) : Prop := start ≤ frame ∧ frame < start + len

theorem exclusive_cut {t a b f : Nat} (h : span t a f) : ¬ span (t+a) b f := by
  unfold span at *
  omega

theorem contiguous {t a b f : Nat} :
    span t (a+b) f ↔ span t a f ∨ span (t+a) b f := by
  unfold span
  omega

theorem reading_budget {n seconds : Nat} (h : n ≤ min 52 (17*seconds)) :
    n ≤ 52 ∧ n ≤ 17*seconds := by omega

theorem span_overlap {t a u b : Nat} :
    (∃ f, span t a f ∧ span u b f) ↔ max t u < min (t+a) (u+b) := by
  unfold span
  constructor
  · rintro ⟨f, hf, hg⟩
    omega
  · intro h
    exact ⟨max t u, by omega, by omega⟩

end PatternsSpec.Video
