/-!
Exact integer micro-USD pricing, ceiling division, proration, refund bounds,
and legacy quote validation for `apps/mvp/src/features/billing/contract.ts`
and `apps/mvp/worker/billing/BillingStore.vibe`.
-/
namespace Pricing

def microUsdPerUsd : Nat := 1000000
def microUsdPerCent : Nat := 10000
def minAdmitMicroUsd : Nat := 50000
def cloudForkHourlyMicroUsd : Nat := 360000
def defaultMultiplier : Nat := 2

inductive Instance where
  | lite
  | basic
  | standard1
  | standard2
  | standard3
  | standard4
  | unknown
  deriving DecidableEq, Repr

/-- Exact rate in hundredths of a micro-USD per second at `DEFAULT_PRICE_MULTIPLIER = 2`. -/
def rateHundredths2x : Instance → Nat
  | .lite => 403
  | .basic => 1556
  | .standard1 => 4112
  | .standard2 => 7168
  | .standard3 => 12224
  | .standard4 => 22280
  | .unknown => 22280

def ceilDiv (num denom : Nat) : Nat :=
  if denom = 0 then 0 else (num + denom - 1) / denom

def chargeMicroUsd2x (inst : Instance) (seconds : Nat) : Nat :=
  ceilDiv (rateHundredths2x inst * seconds) 100

def cloudForkCharge (seconds : Nat) : Nat :=
  ceilDiv (cloudForkHourlyMicroUsd * seconds) 3600

def proratedCharge (reserved used seconds : Nat) : Nat :=
  ceilDiv (reserved * used) seconds

def leaseRefund (reserved used seconds : Nat) : Nat :=
  reserved - proratedCharge reserved used seconds

def validLeaseDuration (seconds : Nat) : Bool :=
  seconds == 900 || seconds == 3600

def isLegacyQuote (seconds reserved : Nat) : Bool :=
  if seconds == 900 then reserved == 37008 || reserved == 75000
  else if seconds == 3600 then reserved == 148032 || reserved == 300000
  else false

def quoteMatchesDuration (seconds reserved : Nat) : Bool :=
  validLeaseDuration seconds &&
    (reserved == cloudForkCharge seconds || isLegacyQuote seconds reserved)

theorem rateHundredths2x_pos (inst : Instance) : 0 < rateHundredths2x inst := by
  cases inst <;> decide

theorem ceilDiv_zero_num (d : Nat) : ceilDiv 0 d = 0 := by
  unfold ceilDiv
  split
  · rfl
  · rename_i h
    have hd : 0 < d := Nat.pos_of_ne_zero h
    have hlt : d - 1 < d := Nat.sub_lt hd (by omega)
    simpa [Nat.zero_add] using Nat.div_eq_of_lt hlt

theorem ceilDiv_zero_denom (n : Nat) : ceilDiv n 0 = 0 := by
  simp [ceilDiv]

theorem ceilDiv_mul_self (a d : Nat) (hd : 0 < d) : ceilDiv (a * d) d = a := by
  unfold ceilDiv
  have hne : d ≠ 0 := Nat.ne_of_gt hd
  simp only [hne, ↓reduceIte]
  have h1 : a * d + d - 1 = a * d + (d - 1) := by omega
  rw [h1, Nat.add_comm (a * d) (d - 1), Nat.add_mul_div_right _ _ hd]
  have hlt : d - 1 < d := Nat.sub_lt hd (by omega)
  rw [Nat.div_eq_of_lt hlt, Nat.zero_add]

theorem ceilDiv_le_of_le_mul {n k d : Nat} (hd : 0 < d) (h : n ≤ k * d) : ceilDiv n d ≤ k := by
  unfold ceilDiv
  have hne : d ≠ 0 := Nat.ne_of_gt hd
  simp only [hne, ↓reduceIte]
  have hle : n + d - 1 ≤ (d - 1) + k * d := by omega
  calc
    (n + d - 1) / d ≤ ((d - 1) + k * d) / d := Nat.div_le_div_right hle
    _ = (d - 1) / d + k := Nat.add_mul_div_right _ _ hd
    _ = 0 + k := by rw [Nat.div_eq_of_lt (Nat.sub_lt hd (by omega))]
    _ = k := Nat.zero_add k

theorem ceilDiv_monotone {a b d : Nat} (h : a ≤ b) : ceilDiv a d ≤ ceilDiv b d := by
  unfold ceilDiv
  split
  · exact Nat.le_refl 0
  · exact Nat.div_le_div_right (by omega)

theorem ceilDiv_pos {n d : Nat} (hn : 0 < n) (hd : 0 < d) : 0 < ceilDiv n d := by
  unfold ceilDiv
  have hne : d ≠ 0 := Nat.ne_of_gt hd
  simp only [hne, ↓reduceIte]
  have hge : d ≤ n + d - 1 := by omega
  exact Nat.div_pos hge hd

theorem cloudForkCharge_exact (s : Nat) : cloudForkCharge s = 100 * s := by
  unfold cloudForkCharge cloudForkHourlyMicroUsd
  have h : 360000 * s = (100 * s) * 3600 := by omega
  rw [h]
  exact ceilDiv_mul_self (100 * s) 3600 (by omega)

theorem cloudForkCharge_zero : cloudForkCharge 0 = 0 := by
  rw [cloudForkCharge_exact]

theorem cloudForkCharge_monotone {s1 s2 : Nat} (h : s1 ≤ s2) :
    cloudForkCharge s1 ≤ cloudForkCharge s2 := by
  rw [cloudForkCharge_exact, cloudForkCharge_exact]
  omega

theorem cloudForkCharge_900 : cloudForkCharge 900 = 90000 := by decide

theorem cloudForkCharge_3600 : cloudForkCharge 3600 = 360000 := by decide

theorem cloudForkCharge_ge_minAdmit_900 : minAdmitMicroUsd ≤ cloudForkCharge 900 := by decide

theorem cloudForkCharge_ge_minAdmit_3600 : minAdmitMicroUsd ≤ cloudForkCharge 3600 := by decide

theorem chargeMicroUsd2x_zero (inst : Instance) : chargeMicroUsd2x inst 0 = 0 := by
  unfold chargeMicroUsd2x
  simp [ceilDiv_zero_num]

theorem chargeMicroUsd2x_pos (inst : Instance) {s : Nat} (hs : 0 < s) :
    0 < chargeMicroUsd2x inst s := by
  unfold chargeMicroUsd2x
  exact ceilDiv_pos (Nat.mul_pos (rateHundredths2x_pos inst) hs) (by omega)

theorem chargeMicroUsd2x_monotone (inst : Instance) {s1 s2 : Nat} (h : s1 ≤ s2) :
    chargeMicroUsd2x inst s1 ≤ chargeMicroUsd2x inst s2 := by
  unfold chargeMicroUsd2x
  exact ceilDiv_monotone (Nat.mul_le_mul_left _ h)

theorem chargeMicroUsd2x_unknown_eq_standard4 (s : Nat) :
    chargeMicroUsd2x .unknown s = chargeMicroUsd2x .standard4 s := rfl

theorem proratedCharge_zero (reserved seconds : Nat) :
    proratedCharge reserved 0 seconds = 0 := by
  unfold proratedCharge
  simp [ceilDiv_zero_num]

theorem proratedCharge_full (reserved seconds : Nat) (hs : 0 < seconds) :
    proratedCharge reserved seconds seconds = reserved := by
  unfold proratedCharge
  exact ceilDiv_mul_self reserved seconds hs

theorem proratedCharge_le_reserved (reserved used seconds : Nat)
    (hs : 0 < seconds) (hu : used ≤ seconds) :
    proratedCharge reserved used seconds ≤ reserved := by
  unfold proratedCharge
  exact ceilDiv_le_of_le_mul hs (Nat.mul_le_mul_left reserved hu)

theorem proratedCharge_monotone (reserved seconds : Nat) {u1 u2 : Nat} (h : u1 ≤ u2) :
    proratedCharge reserved u1 seconds ≤ proratedCharge reserved u2 seconds := by
  unfold proratedCharge
  exact ceilDiv_monotone (Nat.mul_le_mul_left reserved h)

theorem leaseRefund_le_reserved (reserved used seconds : Nat) :
    leaseRefund reserved used seconds ≤ reserved :=
  Nat.sub_le _ _

theorem leaseRefund_zero_used (reserved seconds : Nat) :
    leaseRefund reserved 0 seconds = reserved := by
  simp [leaseRefund, proratedCharge_zero]

theorem leaseRefund_full_used (reserved seconds : Nat) (hs : 0 < seconds) :
    leaseRefund reserved seconds seconds = 0 := by
  simp [leaseRefund, proratedCharge_full reserved seconds hs]

theorem leaseRefund_antitone (reserved seconds : Nat) {u1 u2 : Nat} (h : u1 ≤ u2) :
    leaseRefund reserved u2 seconds ≤ leaseRefund reserved u1 seconds := by
  unfold leaseRefund
  exact Nat.sub_le_sub_left (proratedCharge_monotone reserved seconds h) reserved

theorem prorated_conservation (reserved used seconds : Nat)
    (hs : 0 < seconds) (hu : used ≤ seconds) :
    proratedCharge reserved used seconds + leaseRefund reserved used seconds = reserved := by
  unfold leaseRefund
  have hle := proratedCharge_le_reserved reserved used seconds hs hu
  omega

theorem legacy_900_disjoint_3600 (r : Nat) (h : quoteMatchesDuration 900 r = true) :
    quoteMatchesDuration 3600 r = false := by
  simp only [quoteMatchesDuration, validLeaseDuration, isLegacyQuote, cloudForkCharge_900,
    Bool.and_eq_true, Bool.or_eq_true, beq_iff_eq, ↓reduceIte] at h
  rcases h with ⟨_, hr | hr | hr⟩ <;> subst hr <;> decide

theorem legacy_3600_disjoint_900 (r : Nat) (h : quoteMatchesDuration 3600 r = true) :
    quoteMatchesDuration 900 r = false := by
  simp [quoteMatchesDuration, validLeaseDuration, isLegacyQuote, cloudForkCharge_3600] at h
  rcases h with hr | hr | hr <;> subst hr <;> decide

theorem standard1_hour_witness : chargeMicroUsd2x .standard1 3600 = 148032 := by decide

theorem standard1_quarter_witness : chargeMicroUsd2x .standard1 900 = 37008 := by decide

theorem legacy_60s_witness : proratedCharge 37008 60 900 = 2468 := by decide

def forkInputs : List Nat :=
  [0, 1, 59, 60, 899, 900, 1800, 3599, 3600, 7200]

def allInstances : List Instance :=
  [.lite, .basic, .standard1, .standard2, .standard3, .standard4, .unknown]

def instanceSeconds : List Nat :=
  [0, 1, 7, 60, 900, 3600]

def prorationInputs : List (Nat × Nat × Nat) :=
  [ (90000, 0, 900), (90000, 1, 900), (90000, 60, 900), (90000, 899, 900), (90000, 900, 900),
    (360000, 0, 3600), (360000, 1, 3600), (360000, 60, 3600), (360000, 3600, 3600),
    (37008, 0, 900), (37008, 1, 900), (37008, 60, 900), (37008, 900, 900),
    (75000, 60, 900), (148032, 60, 3600), (300000, 60, 3600) ]

def vectors : List Nat :=
  forkInputs.map cloudForkCharge ++
  (allInstances.flatMap fun inst => instanceSeconds.map (chargeMicroUsd2x inst)) ++
  (prorationInputs.flatMap fun (r, u, s) => [proratedCharge r u s, leaseRefund r u s])

theorem lease_refund_zero_at_or_after_expiry (reserved used seconds : Nat)
    (hs : 0 < seconds) (hu : seconds ≤ used) : leaseRefund reserved used seconds = 0 := by
  unfold leaseRefund
  apply Nat.sub_eq_zero_of_le
  calc
    reserved = proratedCharge reserved seconds seconds :=
      (proratedCharge_full reserved seconds hs).symm
    _ ≤ proratedCharge reserved used seconds := proratedCharge_monotone reserved seconds hu

end Pricing
