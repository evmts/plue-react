/-!
A replay watch observes integer milliseconds. Silence starts at `since`,
and `floor` is the lowest observed process-tree CPU total in that window.
The clock and process table are external inputs. A missing tree is unknown.
-/
namespace Stall

structure Window where
  since : Nat
  floor : Option Nat
  deriving DecidableEq

/-- One tick or 1% of one core, whichever requires more work.
Multiply both sides by 100 to avoid rounding fractional thresholds. -/
def threshold (elapsed : Nat) : Nat := max 1000 elapsed

def baseline (w : Window) (cpu : Nat) := min (w.floor.getD cpu) cpu

def work (w : Window) (cpu : Nat) := 100 * (cpu - baseline w cpu)

/-- None means the watch stopped the command. Output and CPU take priority
over expiration, including when the entire window has just elapsed. -/
def step (w : Window) (limit now touched : Nat) (reading : Option Nat) : Option Window :=
  match reading with
  | none => some ⟨now, none⟩
  | some cpu =>
    if w.since < touched ∨ threshold (now - w.since) ≤ work w cpu then some ⟨now, some cpu⟩
    else if limit ≤ now - w.since then none
    else some ⟨w.since, some (baseline w cpu)⟩

variable (w : Window) (limit now touched cpu : Nat)

theorem unknown_resets : step w limit now touched none = some ⟨now, none⟩ := rfl

theorem stalled_iff : step w limit now touched (some cpu) = none ↔
    touched ≤ w.since ∧ work w cpu < threshold (now - w.since) ∧ limit ≤ now - w.since := by
  simp only [step]
  split
  · rename_i progress
    rcases progress with printed | busy
    · simp [Nat.not_le.mpr printed]
    · simp [Nat.not_lt.mpr busy]
  · rename_i quiet
    have output := Nat.le_of_not_lt (fun h => quiet (Or.inl h))
    have idle := Nat.lt_of_not_ge (fun h => quiet (Or.inr h))
    simp [output, idle]

theorem never_early (reading : Option Nat) (h : now - w.since < limit) :
    step w limit now touched reading ≠ none := by
  cases reading with
  | none => simp [step]
  | some c => exact fun stopped => Nat.not_le.mpr h ((stalled_iff w limit now touched c).mp stopped).2.2

theorem output_wins (h : w.since < touched) :
    step w limit now touched (some cpu) = some ⟨now, some cpu⟩ := by
  simp [step, h]

theorem cpu_wins (h : threshold (now - w.since) ≤ work w cpu) :
    step w limit now touched (some cpu) = some ⟨now, some cpu⟩ := by
  simp [step, h]

theorem cpu_at_threshold (h : work w cpu = threshold (now - w.since)) :
    step w limit now touched (some cpu) = some ⟨now, some cpu⟩ :=
  cpu_wins w limit now touched cpu (Nat.le_of_eq h.symm)

theorem decrease_is_not_work (h : cpu ≤ w.floor.getD cpu) : work w cpu = 0 := by
  simp [work, baseline, Nat.min_eq_right h]

theorem decrease_rebases (h : cpu ≤ w.floor.getD cpu) (quiet : touched ≤ w.since)
    (early : now - w.since < limit) :
    step w limit now touched (some cpu) = some ⟨w.since, some cpu⟩ := by
  have tick : 0 < threshold (now - w.since) := Nat.lt_of_lt_of_le (by decide : 0 < 1000) (Nat.le_max_left _ _)
  simp [step, Nat.not_lt.mpr quiet, decrease_is_not_work w cpu h, Nat.not_le.mpr tick,
    Nat.not_le.mpr early, baseline, Nat.min_eq_right h]

theorem unknown_grants_new_window (start : Nat) (early : now - start < limit) :
    (step w limit start touched none).bind (fun s => step s limit now touched (some cpu)) ≠ none :=
  never_early ⟨start, none⟩ limit now touched (some cpu) early

theorem exact_timeout : step ⟨0, some 8⟩ 1000 1000 0 (some 17) = none := by decide
theorem exact_work : step ⟨0, some 8⟩ 1000 1000 0 (some 18) = some ⟨1000, some 18⟩ := by decide
theorem fractional_work : step ⟨0, some 8⟩ 1000 1001 0 (some 18) = none := by decide
theorem dropped_child :
    (step ⟨0, some 20⟩ 1000 500 0 (some 1)).bind (fun s => step s 1000 1000 0 (some 11)) =
      some ⟨1000, some 11⟩ := by decide

/-- 0 means stopped. Live states pack time and an optional two-digit CPU reading. -/
private def encode : Option Window → Nat
  | none => 0
  | some s => 1 + 100 * s.since + (s.floor.map (· + 1)).getD 0

def vectors : List Nat :=
  [none, some 0, some 8, some 17, some 18].flatMap fun first =>
    let start := step ⟨0, some 8⟩ 1000 500 0 first
    [999, 1000, 1001, 1100, 1499, 1500, 1501, 2000].flatMap fun time =>
      [0, 1, 500, 501].flatMap fun output =>
        [none, some 0, some 9, some 10, some 11, some 17, some 18, some 19, some 23, some 28].map fun last =>
          encode (start.bind (fun s => step s 1000 time output last))

end Stall
