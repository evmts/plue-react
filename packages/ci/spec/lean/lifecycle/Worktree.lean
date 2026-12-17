/- Worktree cleanup after identity validation. The working files, index and
   HEAD are independent: a clean working copy does not rule out a staged
   edit or a new commit. The result records where inspection can stop. -/
namespace Worktree

inductive Flag where
  | tracked | skipWorktree | assumeUnchanged | both
  deriving DecidableEq

inductive Decision where
  | preserveLocal | preserveCommit | preserveIndex | preserveStatus | remove
  deriving DecidableEq

structure Evidence where
  session : Bool
  edits : Nat
  ignored : Nat
  base : Nat
  head : Nat
  flags : List Flag
  pending : Bool

def inspect (e : Evidence) : Decision :=
  if e.session || e.edits + e.ignored != 0 then .preserveLocal
  else if e.head ≠ e.base then .preserveCommit
  else if e.flags.any (· != .tracked) then .preserveIndex
  else if e.pending then .preserveStatus
  else .remove

/-- A clean working tree alone is never sufficient for removal. -/
theorem removable_iff (e : Evidence) :
    inspect e = .remove ↔ e.session = false ∧ e.edits = 0 ∧ e.ignored = 0 ∧
    e.head = e.base ∧ (∀ flag ∈ e.flags, flag = .tracked) ∧ e.pending = false := by
  simp [inspect]
  repeat' split
  all_goals grind

theorem local_evidence_short_circuits (e : Evidence) (h : e.session ∨ e.edits > 0 ∨ e.ignored > 0) :
    inspect e = .preserveLocal := by
  simp [inspect]
  grind

theorem new_commit_survives (e : Evidence) (h : e.head ≠ e.base) : inspect e ≠ .remove :=
  fun yes => h ((removable_iff e).mp yes).2.2.2.1

theorem hidden_file_survives (e : Evidence) (f : Flag) (member : f ∈ e.flags) (hidden : f ≠ .tracked) :
    inspect e ≠ .remove := fun yes => hidden (((removable_iff e).mp yes).2.2.2.2.1 f member)

theorem staged_edit_survives (e : Evidence) (h : e.pending = true) : inspect e ≠ .remove := by
  simp [removable_iff, h]

theorem more_files_cannot_clear (e : Evidence) (more : List Flag) (refusal : inspect e ≠ .remove) :
    inspect { e with flags := more ++ e.flags } ≠ .remove := by
  simp [removable_iff] at *
  grind

theorem clean_witness : inspect ⟨false,0,0,1,1,[.tracked],false⟩ = .remove := by decide
theorem masked_witness :
    inspect ⟨false,0,0,1,1,[.tracked,.both,.tracked],false⟩ = .preserveIndex := by decide
theorem staged_only_witness : inspect ⟨false,0,0,1,1,[],true⟩ = .preserveStatus := by decide

/-- Number of additional Git reads. Four distinguishes a successful final
    status check from a refusal after the same three reads. -/
def encode : Decision → Nat
  | .preserveLocal => 0
  | .preserveCommit => 1
  | .preserveIndex => 2
  | .preserveStatus => 3
  | .remove => 4

def vectors : List Nat := Id.run do
  let indexes : List (List Flag) := [[], [.tracked], [.tracked, .tracked], [.skipWorktree],
    [.tracked, .assumeUnchanged], [.both, .tracked]]
  let mut out := []
  for started in [false,true] do
    for edits in [0,1,32] do
      for ignored in [0,1,32] do
        for head in [7,8] do
          for flags in indexes do
            for pending in [false,true] do
              out := encode (inspect ⟨started, edits, ignored, 7, head, flags, pending⟩) :: out
  return out.reverse

end Worktree
