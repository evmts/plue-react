/-!
Saved benchmark recovery, in milliseconds. A missing owner gets a bounded
launch window. Once a live owner is known, only the heartbeat controls
whether progress is uncertain. A receipt supersedes all of these signals.

Eligibility here is the state check only. Starting a retry also requires
the pinned plan, next generation and lease. Reading a report also requires
the checksum and schema checks.
-/
namespace Recovery

inductive Receipt where
  | complete | mismatch | stopped | failed | stale
  deriving DecidableEq

inductive State where
  | starting | running | stopping | unknown | interrupted
  | finished (result : Receipt)
  deriving DecidableEq

/-- None means the worker has not yet published its owner file. -/
def alive (owner : Option Bool) (elapsed : Nat) : Bool :=
  owner.getD (decide (elapsed < 30000))

def observe (receipt : Option Receipt) (owner : Option Bool) (elapsed silence : Nat) (stop : Bool) : State :=
  match receipt with
  | some result => .finished result
  | none =>
    if alive owner elapsed then
      if stop then .stopping
      else if silence > 30000 then .unknown
      else if owner.isNone then .starting else .running
    else .interrupted

def resumable : State → Bool
  | .interrupted | .unknown | .finished .stopped => true
  | _ => false

def reportable : State → Bool
  | .finished .complete | .finished .mismatch => true
  | _ => false

variable (receipt : Option Receipt) (owner : Option Bool) (elapsed silence : Nat) (stop : Bool)

theorem receipt_wins (result : Receipt) :
    observe (some result) owner elapsed silence stop = .finished result := rfl

theorem dead_owner_interrupts :
    observe none (some false) elapsed silence stop = .interrupted := rfl

theorem launch_expires (late : elapsed ≥ 30000) :
    observe none none elapsed silence stop = .interrupted := by
  simp [observe, alive, Nat.not_lt.mpr late]

theorem stop_precedes_heartbeat (live : alive owner elapsed = true) :
    observe none owner elapsed silence true = .stopping := by
  simp [observe, live]

theorem uncertain_iff :
    observe receipt owner elapsed silence stop = .unknown ↔
    receipt = none ∧ alive owner elapsed = true ∧ stop = false ∧ silence > 30000 := by
  cases receipt <;> cases stop <;> cases h : alive owner elapsed <;> simp [observe, h]
  split <;> simp_all

theorem report_requires_receipt :
    reportable (observe receipt owner elapsed silence stop) = true ↔
    receipt = some .complete ∨ receipt = some .mismatch := by
  cases receipt with
  | some result => cases result <;> simp [observe, reportable]
  | none =>
    simp only [observe]
    split <;> repeat' first | split | decide

theorem retry_of_finished_requires_stop (result : Receipt) :
    resumable (observe (some result) owner elapsed silence stop) = true ↔ result = .stopped := by
  cases result <;> simp [observe, resumable]

theorem report_excludes_retry (s : State) (h : reportable s = true) : resumable s = false := by
  cases s with
  | finished result => cases result <;> first | rfl | contradiction
  | _ => contradiction

theorem live_owner_retry_requires_missed_pulse
    (h : resumable (observe none (some true) elapsed silence stop) = true) :
    stop = false ∧ silence > 30000 := by
  by_cases late : 30000 < silence <;> cases stop <;> simp [observe, alive, late, resumable] at h ⊢

theorem launch_last_millisecond : observe none none 29999 29999 false = .starting := by decide
theorem launch_at_timeout : observe none none 30000 1 false = .interrupted := by decide
theorem pulse_at_timeout : observe none (some true) 90000 30000 false = .running := by decide
theorem pulse_after_timeout : observe none (some true) 90000 30001 false = .unknown := by decide
theorem mismatch_report : reportable (observe (some .mismatch) none 90000 90000 true) = true := by decide

/-- Units encode state, tens encode which command is eligible. -/
def code : State → Nat
  | .starting => 0
  | .running => 1
  | .stopping => 2
  | .unknown => 3
  | .interrupted => 4
  | .finished .complete => 5
  | .finished .mismatch => 6
  | .finished .stopped => 7
  | .finished .failed => 8
  | .finished .stale => 9

def vectors : List Nat :=
  let receipts : List (Option Receipt) := [none, some .complete, some .mismatch, some .stopped, some .failed, some .stale]
  let times := [29999, 30000, 30001]
  receipts.flatMap fun result =>
  [none, some true, some false].flatMap fun live =>
  times.flatMap fun age =>
  times.flatMap fun gap =>
  [false, true].map fun stopping =>
    let state := observe result live age gap stopping
    code state + 10 * (resumable state).toNat + 20 * (reportable state).toNat

end Recovery
