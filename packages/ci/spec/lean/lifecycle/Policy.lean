/-!
Predictive CI policy after environment detection and scoring. The model proposes
which targets to omit. The dispatch gate takes the effective mode, so a proposal
in a shadow plan need not give permission to skip a real check.
-/
namespace Policy

inductive Stage where
  | agent | localRun | draft | pr | merge | release
  deriving DecidableEq

def rank : Stage → Nat
  | .agent => 0
  | .localRun => 1
  | .draft => 2
  | .pr => 3
  | .merge => 4
  | .release => 5

def resolve (detected : Stage) : Option Stage → Stage
  | none => detected
  | some requested => if rank detected < rank requested then requested else detected

theorem no_downgrade (detected : Stage) (request : Option Stage) :
    rank detected ≤ rank (resolve detected request) := by
  cases request with
  | none => exact Nat.le_refl _
  | some requested =>
    simp only [resolve]
    split
    · exact Nat.le_of_lt (by assumption)
    · exact Nat.le_refl _

theorem requested_floor (detected requested : Stage) :
    rank requested ≤ rank (resolve detected (some requested)) := by
  simp only [resolve]
  split
  · exact Nat.le_refl _
  · exact Nat.le_of_not_gt (by assumption)

theorem release_stays_release (request : Option Stage) : resolve .release request = .release := by
  cases request with
  | none => rfl
  | some requested => cases requested <;> decide

inductive Mode where
  | off | prioritize | shadow | select
  deriving DecidableEq

inductive Model where
  | missing | healthy | warning | drifted | stale | insufficient
  deriving DecidableEq

def usable : Model → Bool
  | .healthy | .warning => true
  | _ => false

structure Request where
  stage : Stage
  mode : Mode
  model : Model
  killed : Bool
  diffUnknown : Bool

structure Outcome where
  mode : Mode
  fallback : Bool
  deriving DecidableEq

def policy (r : Request) : Outcome :=
  if r.killed || r.mode == .off then ⟨.off, r.mode != .off⟩
  else if r.stage == .release then ⟨.prioritize, false⟩
  else if r.diffUnknown then ⟨.shadow, true⟩
  else if !usable r.model || r.mode == .select then ⟨.shadow, r.mode == .select⟩
  else ⟨r.mode, false⟩

theorem killed_is_off (r : Request) (h : r.killed = true) : (policy r).mode = .off := by
  simp [policy, h]

theorem release_mode (r : Request) (h : r.stage = .release) :
    (policy r).mode = .off ∨ (policy r).mode = .prioritize := by
  simp [policy, h]
  split <;> simp

theorem no_live_selection (r : Request) : (policy r).mode ≠ .select := by
  unfold policy
  split
  · simp
  split
  · simp
  split
  · simp
  split
  · simp
  · intro selected
    have h : r.mode = .select := selected
    simp [h] at *

/-- Eligibility abstracts the score, top-K floor, novelty and recent-failure guards. -/
def shadowSkip (r : Request) (mandatory eligible : Bool) : Bool :=
  (policy r).mode != .off && r.stage != .release && !r.diffUnknown && !mandatory && eligible

def liveSkip (r : Request) (mandatory eligible : Bool) : Bool :=
  (policy r).mode == .select && shadowSkip r mandatory eligible

theorem mandatory_protected (r : Request) (eligible : Bool) : shadowSkip r true eligible = false := by
  simp [shadowSkip]

theorem missing_diff_protected (r : Request) (mandatory eligible : Bool) (h : r.diffUnknown = true) :
    shadowSkip r mandatory eligible = false := by
  simp [shadowSkip, h]

theorem release_protected (r : Request) (mandatory eligible : Bool) (h : r.stage = .release) :
    shadowSkip r mandatory eligible = false := by
  simp [shadowSkip, h]

theorem no_live_skip (r : Request) (mandatory eligible : Bool) : liveSkip r mandatory eligible = false := by
  simp [liveSkip, no_live_selection]

theorem dispatch_preserves_all (r : Request) (targets : List α) (mandatory eligible : α → Bool) :
    targets.filter (fun t => !liveSkip r (mandatory t) (eligible t)) = targets := by
  simp [no_live_skip]

theorem strict_request_witness : resolve .agent (some .merge) = .merge := by decide

theorem healthy_selection_witness : policy ⟨.pr, .select, .healthy, false, false⟩ = ⟨.shadow, true⟩ := by decide

theorem shadow_only_witness :
    let r : Request := ⟨.localRun, .select, .missing, false, false⟩
    shadowSkip r false true = true ∧ liveSkip r false true = false := by decide

def stages : List Stage := [.agent, .localRun, .draft, .pr, .merge, .release]
def modes : List Mode := [.off, .prioritize, .shadow, .select]
def models : List Model := [.missing, .healthy, .warning, .drifted, .stale, .insufficient]

def modeCode : Mode → Nat
  | .off => 0
  | .prioritize => 1
  | .shadow => 2
  | .select => 3

/-- The differential case has six low-risk peers and one mandatory target.
    A missing model protects five peers. The empty trained model's cutoff protects all six. -/
def observe (r : Request) : List Nat :=
  let outcome := policy r
  let eligible := r.model == .missing
  [modeCode outcome.mode, outcome.fallback.toNat,
   (shadowSkip r false eligible).toNat, (liveSkip r false eligible).toNat]

def vectors : List Nat :=
  let resolutions := stages.flatMap fun stage =>
    (none :: stages.map some).map fun requested => rank (resolve stage requested)
  let plans := stages.flatMap fun stage =>
    modes.flatMap fun mode =>
    models.flatMap fun model =>
    [false, true].flatMap fun killed =>
    [false, true].flatMap fun unknown => observe ⟨stage, mode, model, killed, unknown⟩
  resolutions ++ plans

end Policy
