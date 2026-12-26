/-!
Cost ceiling and 20% spendable holdback arithmetic for `apps/sh/worker/cloud/Cost.ts`
and `apps/sh/worker/cloud/Gifts.ts`.
-/
namespace Cost

def providerMax : Nat := 67
def setupTeardownSeconds : Nat := 180
def forkSeconds : Nat := 900
def forkWindowMs : Nat := (forkSeconds + setupTeardownSeconds) * 1000
def periodMs : Nat := 30 * 24 * 60 * 60 * 1000

def ceiling (seconds overhead : Nat) : Nat :=
  (seconds + setupTeardownSeconds) * providerMax + overhead

def spendable (amount : Nat) : Nat :=
  (amount / 5) * 4

def unitCost (overhead : Nat) : Nat :=
  ceiling forkSeconds overhead

def limitFor (budget overhead : Nat) : Nat :=
  spendable budget / unitCost overhead

theorem spendable_le (amount : Nat) : spendable amount ≤ amount := by
  unfold spendable
  omega

theorem spendable_holdback (amount : Nat) : 5 * spendable amount ≤ 4 * amount := by
  unfold spendable
  omega

theorem holdback_at_least_fifth (amount : Nat) : amount / 5 ≤ amount - spendable amount := by
  unfold spendable
  omega

theorem spendable_monotone {a b : Nat} (h : a ≤ b) : spendable a ≤ spendable b := by
  unfold spendable
  omega

theorem ceiling_pos (seconds overhead : Nat) : 0 < ceiling seconds overhead := by
  unfold ceiling setupTeardownSeconds providerMax
  omega

theorem unitCost_pos (overhead : Nat) : 0 < unitCost overhead :=
  ceiling_pos forkSeconds overhead

theorem limit_cost_le_spendable (budget overhead : Nat) :
    limitFor budget overhead * unitCost overhead ≤ spendable budget :=
  Nat.div_mul_le_self (spendable budget) (unitCost overhead)

theorem limit_cost_le_gross (budget overhead : Nat) :
    limitFor budget overhead * unitCost overhead ≤ budget :=
  Nat.le_trans (limit_cost_le_spendable budget overhead) (spendable_le budget)

theorem pilot_unit_witness : unitCost 3000 = 75360 := by decide

theorem pilot_spendable_witness : spendable 94200 = 75360 := by decide

theorem pilot_limit_witness : limitFor 94200 3000 = 1 := by decide

def spendableInputs : List Nat :=
  [0, 1, 4, 5, 9, 10, 94199, 94200, 188400, 500000, 1000000]

def ceilingInputs : List (Nat × Nat) :=
  [(0, 1), (10, 3000), (900, 1), (900, 3000), (3600, 3000)]

def limitInputs : List (Nat × Nat) :=
  [(94199, 3000), (94200, 3000), (188400, 3000), (500000, 3000), (1000000, 5000)]

def vectors : List Nat :=
  spendableInputs.map spendable ++
  ceilingInputs.map (fun p => ceiling p.1 p.2) ++
  limitInputs.map (fun p => limitFor p.1 p.2)

theorem spendable_lt_next_limit (budget overhead : Nat) :
    spendable budget < (limitFor budget overhead + 1) * unitCost overhead := by
  calc
    spendable budget = spendable budget % unitCost overhead +
        unitCost overhead * limitFor budget overhead :=
      (Nat.mod_add_div _ _).symm
    _ < unitCost overhead + unitCost overhead * limitFor budget overhead :=
      Nat.add_lt_add_right (Nat.mod_lt _ (unitCost_pos overhead)) _
    _ = (limitFor budget overhead + 1) * unitCost overhead := by
      rw [Nat.add_mul, Nat.one_mul, Nat.mul_comm (limitFor budget overhead), Nat.add_comm]

end Cost
