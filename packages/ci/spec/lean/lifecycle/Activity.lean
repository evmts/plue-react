/- Baseline pass progress in replay/Activity.ts. Active jobs are in insertion
   order. Updating a step retains that position, which breaks clock ties. -/
namespace Activity

inductive Step where
  | setup | cleanup | numbered (n : Nat)
  deriving DecidableEq

structure Entry where
  job : Nat
  step : Step
  since : Nat
  deriving DecidableEq

structure Pass where
  total : Nat
  finished : Nat
  blocked : Nat
  active : List Entry
  deriving DecidableEq

inductive Event where
  | beginPass (jobs : Nat)
  | start (e : Entry)
  | settle (job : Nat)
  | endPass

def keys (xs : List Entry) := xs.map Entry.job

def put (e : Entry) : List Entry → List Entry
  | [] => [e]
  | x :: xs => if x.job = e.job then e :: xs else x :: put e xs

def remove (j : Nat) (xs : List Entry) := xs.filter (fun x => x.job != j)

def next (s : Pass) : Event → Pass
  | .beginPass jobs => ⟨jobs, 0, 0, []⟩
  | .start e => {s with active := put e s.active}
  | .settle j =>
    if j ∈ keys s.active then
      {s with finished := s.finished + 1, active := remove j s.active}
    else {s with blocked := s.blocked + 1}
  | .endPass => {s with total := 0, active := []}

def run (s : Pass) (events : List Event) := events.foldl next s

def winner (best : Entry) : List Entry → Entry
  | [] => best
  | x :: xs => winner (if x.since < best.since then x else best) xs

/-- A fixed-width observation. The job field adds one,
    leaving job zero to mean that no operation is active. -/
def view (s : Pass) (now : Nat) : List Nat :=
  if s.total = 0 then [0,0,0,0,0,0,0] else
    [s.total, s.finished, s.blocked, s.active.length] ++
    match s.active with
    | [] => [0,0,0]
    | x :: xs =>
      let e := winner x xs
      let step := match e.step with
        | .setup => 0 | .cleanup => 1 | .numbered n => n + 2
      [e.job + 1, step, (now - e.since) / 1000]

theorem reset_erases_history (a b : Pass) (n : Nat) (events : List Event) :
    run a (.beginPass n :: events) = run b (.beginPass n :: events) := rfl

theorem end_suppresses_progress (s : Pass) (now : Nat) :
    view (next s .endPass) now = [0,0,0,0,0,0,0] := rfl

theorem put_keys (j : Nat) (e : Entry) (xs : List Entry) :
    j ∈ keys (put e xs) ↔ j = e.job ∨ j ∈ keys xs := by
  induction xs with
  | nil => simp [keys, put]
  | cons x xs ih =>
    simp only [put]
    split <;> simp [keys] at * <;> grind only

theorem put_distinct (e : Entry) (xs : List Entry) (h : (keys xs).Nodup) :
    (keys (put e xs)).Nodup := by
  induction xs with
  | nil => simp [keys, put]
  | cons x xs ih =>
    obtain ⟨absent, unique⟩ := List.nodup_cons.mp h
    simp only [put]
    split
    · rename_i eq
      exact List.nodup_cons.mpr ⟨eq ▸ absent, unique⟩
    · rename_i ne
      exact List.nodup_cons.mpr ⟨fun m => (put_keys _ _ _).mp m |>.elim ne absent, ih unique⟩

theorem remove_distinct (j : Nat) (xs : List Entry) (h : (keys xs).Nodup) :
    (keys (remove j xs)).Nodup :=
  h.sublist ((List.filter_sublist (p := fun e : Entry => e.job != j) (l := xs)).map Entry.job)

theorem active_jobs_distinct (s : Pass) (events : List Event) (h : (keys s.active).Nodup) :
    (keys (run s events).active).Nodup := by
  induction events generalizing s with
  | nil => exact h
  | cons e es ih =>
    apply ih (next s e)
    cases e with
    | start entry => exact put_distinct entry _ h
    | settle j =>
      simp only [next]
      split
      · exact remove_distinct j _ h
      · exact h
    | _ => exact List.nodup_nil

theorem settle_accounts_once (s : Pass) (j : Nat) :
    let t := next s (.settle j)
    t.finished + t.blocked = s.finished + s.blocked + 1 ∧
    (t.finished = s.finished + 1 ↔ j ∈ keys s.active) ∧
    (t.blocked = s.blocked + 1 ↔ j ∉ keys s.active) := by
  by_cases h : j ∈ keys s.active <;> simp [next, h] <;> omega

theorem settled_inactive (s : Pass) (j : Nat) :
    j ∉ keys (next s (.settle j)).active := by
  by_cases h : j ∈ keys s.active
  · simp [next, keys, remove] at *
    grind
  · simp [next, h]

theorem oldest_active (best : Entry) (xs : List Entry) :
    winner best xs ∈ best :: xs := by
  induction xs generalizing best with
  | nil => simp [winner]
  | cons x xs ih =>
    simp only [winner]
    split
    · exact List.mem_cons_of_mem _ (ih x)
    · exact List.mem_cons.mpr ((List.mem_cons.mp (ih best)).imp_right (List.mem_cons_of_mem _))

theorem oldest_minimum (best : Entry) (xs : List Entry) :
    ∀ x ∈ best :: xs, (winner best xs).since ≤ x.since := by
  induction xs generalizing best with
  | nil => simp [winner]
  | cons x xs ih =>
    let first := if x.since < best.since then x else best
    have bound := ih first first List.mem_cons_self
    intro y member
    change (winner first xs).since ≤ y.since
    rcases List.mem_cons.mp member with rfl | rest
    · exact Nat.le_trans bound (by unfold first; split <;> omega)
    rcases List.mem_cons.mp rest with rfl | tail
    · exact Nat.le_trans bound (by unfold first; split <;> omega)
    exact ih first _ (List.mem_cons_of_mem _ tail)

theorem equal_times_keep_first (first second : Entry) (h : first.since = second.since) :
    winner first [second] = first := by simp [winner, h]

def initial : Pass := ⟨0,0,0,[]⟩
def events : List Event := [.start ⟨2,.setup,1000⟩, .start ⟨1,.cleanup,2000⟩,
  .start ⟨2,.numbered 7,2000⟩, .settle 1, .settle 2]

theorem refreshed_tie :
    view (run initial [.beginPass 4, .start ⟨2,.setup,1000⟩, .start ⟨1,.cleanup,2000⟩,
      .start ⟨2,.numbered 7,2000⟩]) 2999 = [4,0,0,2,3,9,0] := by decide

theorem blocked_after_finish :
    view (run initial [.beginPass 4, .start ⟨2,.setup,1000⟩, .settle 2, .settle 2]) 3000 =
    [4,1,1,0,0,0,0] := by decide

/-- Every word of length three plus lifecycle transitions on a pass with
    completed, blocked and active jobs. -/
def vectors : List Nat :=
  let words := events.flatMap fun a => events.flatMap fun b => events.map fun c => [a,b,c]
  let dirty : List Event := [.start ⟨2,.setup,1000⟩, .settle 2, .settle 3, .start ⟨1,.cleanup,2000⟩]
  let tails : List (List Event) := [[], [.endPass], [.beginPass 2], [.beginPass 0],
    [.endPass, .beginPass 1, .start ⟨1,.numbered 1,3000⟩]]
  let observe := fun es now => view (run initial (.beginPass 4 :: es)) now
  (words.flatMap fun es => observe es 2999) ++
  (tails.flatMap fun es => [0,3000,15999].flatMap fun now => observe (dirty ++ es) now)

end Activity
