/- Admission to the coordinator's FIFO, independent of when a queued job
   finishes. Queued cancellations mark a matching job before dispatch.
   We model protocol errors before admission, not runtime load failures. -/
namespace Worker

inductive Input where
  | hello | invalid | cancel (id : Nat) | run (id : Nat) | shutdown

abbrev Job := Nat × Bool  -- request ID and cancellation bit

def mark (id : Nat) (job : Job) : Job :=
  (job.1, job.2 || job.1 == id)

inductive Session where
  | waiting | serving (ids : List Job) | draining (ids : List Job) | rejected
  deriving DecidableEq

open Session

def step : Session → Input → Session
  | .rejected, _ => .rejected
  | .draining ids, _ => .draining ids
  | .waiting, .hello => .serving []
  | .waiting, _ => .rejected
  | .serving ids, .run id => .serving (ids ++ [(id,false)])
  | .serving ids, .cancel id => .serving (ids.map (mark id))
  | .serving ids, .shutdown => .draining ids
  | .serving _, _ => .rejected

def after (s : Session) (xs : List Input) := xs.foldl step s

theorem rejected_forever (xs : List Input) : after rejected xs = rejected := by
  induction xs <;> simp_all [after, step]

theorem shutdown_is_final (ids : List Job) (xs : List Input) :
    after (serving ids) (.shutdown :: xs) = draining ids := by
  change after (draining ids) xs = draining ids
  induction xs <;> simp_all [after, step]

theorem requires_handshake (x : Input) (xs : List Input)
    (h : after waiting (x :: xs) ≠ rejected) : x = .hello := by
  cases x <;> first | rfl | exact False.elim (h (rejected_forever xs))

theorem at_most_one_handshake (ids : List Job) (xs : List Input) :
    after (serving ids) (.hello :: xs) = rejected := rejected_forever xs

theorem fifo (ids : List Job) (more : List Nat) :
    after (serving ids) (more.map Input.run) = serving (ids ++ more.map (fun id => (id, false))) := by
  induction more generalizing ids with
  | nil => simp [after]
  | cons a rest ih =>
    change after (serving (ids ++ [(a,false)])) (rest.map Input.run) = _
    rw [ih]
    simp

theorem cancel_preserves_order (ids : List Job) (id : Nat) :
    (ids.map (mark id)).map Prod.fst = ids.map Prod.fst := by
  simp [List.map_map, Function.comp_def, mark]

theorem cancel_matches (ids : List Job) (id : Nat) (job : Job)
    (h : job ∈ ids.map (mark id)) (same : job.1 = id) : job.2 = true := by
  obtain ⟨old, _, rfl⟩ := List.mem_map.mp h
  simp [mark] at same ⊢
  simp [same]

theorem other_job_unchanged (job : Job) (id : Nat) (h : job.1 ≠ id) :
    mark id job = job := by
  have miss : (job.1 == id) = false := by simp [h]
  simp [mark, miss]

-- Rejection has exit code 2. A successful shutdown starts with a 1, followed
-- by a digit per terminal request ID plus five for cancellation. A session
-- still accepting requests gets 0, so ignoring an invalid input fails the test.
-- These examples use only request IDs 1..4.
def observe (xs : List Input) : Nat :=
  match after waiting xs with
  | draining jobs => jobs.foldl (fun code j => 10 * code + j.1 + (if j.2 then 5 else 0)) 1
  | rejected => 2
  | _ => 0

def vectors : List Nat :=
  [ [.invalid], [.run 1], [.cancel 1], [.shutdown], [.hello, .hello], [.hello, .invalid],
    [.hello, .run 1, .cancel 1, .cancel 2, .run 2, .run 3, .run 1,
      .shutdown, .hello, .run 4] ].map observe

theorem witnesses : vectors = [2,2,2,2,2,2,16231] := by decide

end Worker
