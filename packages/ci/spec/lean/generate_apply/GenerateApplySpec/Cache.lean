/-! A generated workflow's reader and its separately protected publisher.
    The empty string models an unset secret or a job GitHub skips. -/
namespace GenerateApplySpec.Cache

def token (publisher enabled push branch defaultName : Bool) (read write : String) : String :=
  if !publisher then read
  else if enabled && push && branch && defaultName then write else ""

theorem verification_reads (enabled push branch defaultName : Bool) (read write : String) :
    token false enabled push branch defaultName read write = read := by simp [token]

theorem tag_never_publishes (enabled push defaultName : Bool) (read write : String) :
    token true enabled push false defaultName read write = "" := by simp [token]

theorem nonpush_never_publishes (enabled branch defaultName : Bool) (read write : String) :
    token true enabled false branch defaultName read write = "" := by simp [token]

theorem disabled_never_publishes (push branch defaultName : Bool) (read write : String) :
    token true false push branch defaultName read write = "" := by simp [token]

theorem publisher_token_nonempty_iff (enabled push branch defaultName : Bool)
    (read write : String) :
    token true enabled push branch defaultName read write ≠ "" ↔
      (enabled && push && branch && defaultName) = true ∧ write ≠ "" := by
  cases enabled <;> cases push <;> cases branch <;> cases defaultName <;>
    simp [token]

end GenerateApplySpec.Cache
