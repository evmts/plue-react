/-!
Risk hints after line parsing, in the order monitor receives the events.
Weights are nonnegative integer units indexed by the planned label. The
differential traces use exact binary fractions, avoiding Float rounding.
This models the risk and failure callbacks, not diagnostic collection.
-/
namespace Progress

inductive Event where
  | pass (label : Nat)
  | fail (label : Nat)
  | ignored
  deriving DecidableEq

inductive Notice where
  | hint (percent : Nat)
  | red (label : Nat)
  deriving DecidableEq

open Event Notice

def threshold (checked total : Nat) : Nat :=
  if total = 0 then 0
  else if 100 * checked ≥ 90 * total then 90
  else if 100 * checked ≥ 75 * total then 75
  else if 100 * checked ≥ 50 * total then 50
  else if 100 * checked ≥ 25 * total then 25
  else 0

theorem threshold_90 (c t : Nat) : threshold c t = 90 ↔ t > 0 ∧ 100 * c ≥ 90 * t := by
  unfold threshold
  repeat' first | split | omega

theorem threshold_75 (c t : Nat) : threshold c t = 75 ↔ 75 * t ≤ 100 * c ∧ 100 * c < 90 * t := by
  unfold threshold
  repeat' first | split | omega

theorem threshold_50 (c t : Nat) : threshold c t = 50 ↔ 50 * t ≤ 100 * c ∧ 100 * c < 75 * t := by
  unfold threshold
  repeat' first | split | omega

theorem threshold_25 (c t : Nat) : threshold c t = 25 ↔ 25 * t ≤ 100 * c ∧ 100 * c < 50 * t := by
  unfold threshold
  repeat' first | split | omega

def record (seen : List Nat) (label : Nat) : List Nat :=
  if label ∈ seen then seen else label :: seen

theorem checked_once (seen : List Nat) (label : Nat) (unique : seen.Nodup) : (record seen label).Nodup := by
  unfold record
  split <;> simp_all

theorem record_idempotent (seen : List Nat) (label : Nat) : record (record seen label) label = record seen label := by
  by_cases h : label ∈ seen <;> simp [record, h]

def level (weights seen : List Nat) : Nat :=
  threshold (seen.map (fun label => weights[label]?.getD 0)).sum weights.sum

def report (weights seen : List Nat) : List Event → List Notice
  | [] => []
  | ignored :: rest => report weights seen rest
  | fail label :: _ => [red label]
  | pass label :: rest =>
    let next := record seen label
    let tail := report weights next rest
    if level weights seen < level weights next then hint (level weights next) :: tail else tail

theorem duplicate_silent (weights seen : List Nat) (label : Nat) (rest : List Event) (done : label ∈ seen) :
    report weights seen (pass label :: rest) = report weights seen rest := by
  simp [report, record, done]

theorem failure_latch (weights seen : List Nat) (label : Nat) (before after : List Event) :
    report weights seen (before ++ fail label :: after) = report weights seen (before ++ [fail label]) := by
  induction before generalizing seen with
  | nil => rfl
  | cons event rest ih => cases event <;> simp [report, ih]

theorem no_green_hint (weights seen : List Nat) (events : List Event) (n : Nat)
    (sent : hint n ∈ report weights seen events) : n ≤ 90 := by
  induction events generalizing seen with
  | nil => simp [report] at sent
  | cons event rest ih =>
    cases event with
    | ignored => exact ih seen sent
    | fail label => simp [report] at sent
    | pass label =>
      simp only [report] at sent
      split at sent
      · simp only [List.mem_cons, Notice.hint.injEq] at sent
        rcases sent with h | h
        · rw [h]
          unfold level threshold
          repeat' first | split | decide
        · exact ih _ h
      · exact ih _ sent

theorem zero_risk_silent (weights seen : List Nat) (events : List Event) (empty : weights.sum = 0) (n : Nat) :
    hint n ∉ report weights seen events := by
  induction events generalizing seen with
  | nil => simp [report]
  | cons event rest ih => cases event <;> simp [report, level, threshold, empty, ih]

theorem threshold_witness :
    report [5,5,5,3,2] [] [pass 0, pass 1, pass 2, pass 3, pass 4] =
    [hint 25, hint 50, hint 75, hint 90] := by decide

theorem first_failure_witness :
    report [1,1] [] [pass 0, pass 0, fail 1, pass 1, fail 0] = [hint 50, red 1] := by decide

def traces : List (List Nat × List Event) := [
  ([], []),
  ([], [pass 0, fail 3]),
  ([0,0], [pass 0, pass 1]),
  ([1], [ignored, pass 9, pass 0]),
  ([1,1], [pass 0, pass 0, fail 1, pass 1, fail 0]),
  ([1,1], [fail 0, pass 1, fail 1]),
  ([1,1], [pass 1, pass 0, fail 0]),
  ([5,5,5,3,2], [pass 0, pass 1, pass 2, pass 3, pass 4]),
  ([24,1,24,1,24,1,14,1,10], [pass 0,pass 1,pass 2,pass 3,pass 4,pass 5,pass 6,pass 7,pass 8]),
  ([24,76], [pass 0, pass 0, fail 1]),
  ([49,51], [pass 0, fail 2]),
  ([74,26], [pass 0, ignored, fail 1]),
  ([89,11], [pass 0, pass 0, fail 1]),
  ([2,6], [pass 1, pass 0]),
  ([1,9], [pass 1, pass 0, pass 1]),
  ([0,1,3], [pass 0, ignored, pass 1, pass 2])
]

/-- One length-prefixed list per trace. Failure labels are offset by 100. -/
def vectors : List Nat := traces.flatMap fun (weights, events) =>
  let notices := report weights [] events
  notices.length :: notices.map fun
    | hint n => n
    | red label => 100 + label

end Progress
