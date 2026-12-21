/-!
# External writes whose outcome may be unknown

Three models of one product question: when a write to another service loses
its answer, how many times can the write happen?

Source read (canonical `main` at 72db8cfb):

* Part A, the connector failure table:
  `packages/smithers/agent/integrations/src/connectors/Service.ts`
  (`fault`, `classify`).
* Part B, the effect boundary of an irreversible step:
  `packages/smithers/flows/engine-store/src/internal/ActionPersistence.ts`
  (`answer`, `crossingBody`, `closeCrossing`).
* Part C, find-or-make by key:
  `packages/smithers/flows/flow/src/Action/once.ts` (`once`).

Each part is an abstraction written by hand from that code. Nothing here is
extracted from, or checked against, the TypeScript. Counters saturate at
`many`, so every state space is finite and every step lemma is decided by
evaluation.

Self contained: Lean 4 core only, no proof placeholders or additional axioms.
-/

namespace SmithersState.EffectOnce

/-- A counter that only needs to tell zero, one and more than one apart. -/
inductive Count where
  | zero
  | one
  | many
  deriving DecidableEq, Repr

def Count.succ : Count → Count
  | .zero => .one
  | .one => .many
  | .many => .many

def Count.atMostOne : Count → Bool
  | .many => false
  | _ => true

/-- An invariant of every step is an invariant of every run. -/
theorem foldl_inv {σ ε : Type} (f : σ → ε → σ) (P : σ → Prop)
    (hstep : ∀ s e, P s → P (f s e)) : ∀ (es : List ε) (s : σ), P s → P (es.foldl f s) := by
  intro es
  induction es with
  | nil =>
    intro s h
    exact h
  | cons e es ih =>
    intro s h
    exact ih (f s e) (hstep s e h)

/-! ## Part A. The connector failure table -/

inductive Kind where
  | read
  | write
  | event
  deriving DecidableEq, Repr

inductive Reason where
  | denied
  | rateLimited
  | rejected
  | unavailable
  deriving DecidableEq, Repr

/-- The delivery facts of a `Failure`. -/
structure Failure where
  reason : Reason
  outcomeUnknown : Bool
  retryable : Bool
  deriving DecidableEq, Repr

/-- `fault`: no usable reply. A read may be repeated when the reply was lost;
a write or an event has an unknown outcome and is not marked repeatable. -/
def fault : Kind → Reason → Failure
  | .read, .unavailable => ⟨.unavailable, false, true⟩
  | .read, r => ⟨r, false, false⟩
  | .write, r => ⟨r, true, false⟩
  | .event, r => ⟨r, true, false⟩

/-- The branches of `classify`, as classes of HTTP status. -/
inductive StatusClass where
  | ok
  | timeout
  | auth
  | rateLimited
  | client
  | other
  deriving DecidableEq, Repr

/-- Which branch of `classify` a status takes. The order differs from the
source; the conditions are disjoint, so the result is the same. -/
def statusClass (status : Nat) : StatusClass :=
  if status < 200 then .other
  else if status < 300 then .ok
  else if status = 401 then .auth
  else if status = 403 then .auth
  else if status = 408 then .timeout
  else if status = 429 then .rateLimited
  else if status < 400 then .other
  else if status < 500 then .client
  else .other

/-- `classify`: `none` for a 2xx reply, otherwise the failure. -/
def classify : Kind → StatusClass → Option Failure
  | _, .ok => none
  | k, .timeout => some (fault k .unavailable)
  | _, .auth => some ⟨.denied, false, false⟩
  | _, .rateLimited => some ⟨.rateLimited, false, true⟩
  | _, .client => some ⟨.rejected, false, false⟩
  | k, .other => some (fault k .unavailable)

def unknownAndRetryable : Option Failure → Bool
  | none => false
  | some f => f.outcomeUnknown && f.retryable

def isUnknown : Option Failure → Bool
  | none => false
  | some f => f.outcomeUnknown

def isRetryable : Option Failure → Bool
  | none => false
  | some f => f.retryable

/-- No connector failure is both "the write may have happened" and "safe to
repeat". -/
theorem never_unknown_and_retryable (k : Kind) (c : StatusClass) :
    unknownAndRetryable (classify k c) = false := by
  cases k <;> cases c <;> rfl

/-- A read never reports an unknown outcome. -/
theorem read_outcome_known (c : StatusClass) : isUnknown (classify Kind.read c) = false := by
  cases c <;> rfl

/-- A write is marked repeatable only when the provider answered 429. -/
theorem write_retryable_only_when_rate_limited (c : StatusClass)
    (h : isRetryable (classify Kind.write c) = true) : c = StatusClass.rateLimited := by
  cases c
  · cases h
  · cases h
  · cases h
  · rfl
  · cases h
  · cases h

/-- Every status from 500 up takes the last branch. -/
theorem server_error_class (status : Nat) (h : 500 ≤ status) :
    statusClass status = StatusClass.other := by
  unfold statusClass
  repeat' split
  all_goals first | rfl | omega

/-- A write answered with a server error has an unknown outcome and is not
marked repeatable. -/
theorem write_server_error_is_unknown (status : Nat) (h : 500 ≤ status) :
    classify Kind.write (statusClass status) = some ⟨Reason.unavailable, true, false⟩ :=
  (congrArg (classify Kind.write) (server_error_class status h)).trans rfl

theorem timeout_class : statusClass 408 = StatusClass.timeout := by decide

theorem rate_limit_class : statusClass 429 = StatusClass.rateLimited := by decide

/-- A write that timed out at the provider (408) has an unknown outcome. -/
theorem write_timeout_is_unknown :
    classify Kind.write (statusClass 408) = some ⟨Reason.unavailable, true, false⟩ := by
  decide

/-! ## Part B. The effect boundary of an irreversible step

The attempt row of one irreversible dispatch, with its crossing record. -/

inductive Row where
  /-- No attempt row yet. -/
  | absent
  /-- `running`, no crossing record. -/
  | admitted
  /-- `running`, crossing `intended`: the body was dispatched and nothing says how it ended. -/
  | intended
  /-- `running`, crossing `succeeded`: the result is recorded, the attempt is not yet finished. -/
  | crossed
  /-- `running`, crossing `parked`: the body is waiting and the next drive re-enters it. -/
  | parked
  | succeeded
  | failed
  deriving DecidableEq, Repr

structure World where
  row : Row
  /-- Ghost: how many times the body started. -/
  runs : Count
  /-- The dispatch stopped with `IrreversibleRetryRequiresIdempotencyKey`. -/
  refused : Bool
  deriving DecidableEq, Repr

def World.init : World := { row := Row.absent, runs := Count.zero, refused := false }

/-- How one incarnation's dispatch ends once it is allowed to run the body. -/
inductive Outcome where
  /-- The process died after admitting the attempt, before `intended` committed. -/
  | crashBeforeIntended
  /-- It died after `intended` committed, before the body started. -/
  | crashAfterIntended
  /-- It died after the body started. The external write may have happened. -/
  | crashAfterBody
  /-- It died after `succeeded` committed, before the attempt finished. -/
  | crashAfterSucceeded
  | success
  /-- The body failed, an unknown outcome included: the attempt records the failure. -/
  | failure
  deriving DecidableEq, Repr

def admit : Row → Row
  | .absent => .admitted
  | r => r

def runBody (w : World) : Outcome → World
  | .crashBeforeIntended => { w with row := admit w.row }
  | .crashAfterIntended => { w with row := Row.intended }
  | .crashAfterBody => { w with row := Row.intended, runs := w.runs.succ }
  | .crashAfterSucceeded => { w with row := Row.crossed, runs := w.runs.succ }
  | .success => { w with row := Row.succeeded, runs := w.runs.succ }
  | .failure => { w with row := Row.failed, runs := w.runs.succ }

/-- One drive of the dispatch by whichever incarnation owns the run.
`keyed` says whether the action declares an idempotency key. -/
def dispatch (keyed : Bool) (w : World) (o : Outcome) : World :=
  match w.row with
  | .succeeded => w
  | .failed => w
  | .crossed => { w with row := Row.succeeded }
  | .intended =>
    match keyed with
    | true => runBody w o
    | false => { w with refused := true }
  | .absent => runBody w o
  | .admitted => runBody w o
  | .parked => runBody w o

/-- The body parks: it started, it waits, and the row says so. -/
def park (keyed : Bool) (w : World) : World :=
  match w.row with
  | .succeeded => w
  | .failed => w
  | .crossed => { w with row := Row.succeeded }
  | .intended =>
    match keyed with
    | true => { w with row := Row.parked, runs := w.runs.succ }
    | false => { w with refused := true }
  | .absent => { w with row := Row.parked, runs := w.runs.succ }
  | .admitted => { w with row := Row.parked, runs := w.runs.succ }
  | .parked => { w with row := Row.parked, runs := w.runs.succ }

/-- The invariant of a keyless dispatch that never parks: the body has not
started, or it started once and the row records a crossing or an end. -/
def keylessInv (w : World) : Bool :=
  match w.runs, w.row with
  | .zero, _ => true
  | .one, .intended => true
  | .one, .crossed => true
  | .one, .succeeded => true
  | .one, .failed => true
  | _, _ => false

theorem keyless_step (w : World) (o : Outcome) :
    keylessInv w = true → keylessInv (dispatch false w o) = true := by
  cases w with
  | mk row runs refused =>
    cases row <;> cases runs <;> cases refused <;> cases o <;> decide

theorem keylessInv_bounds (w : World) (h : keylessInv w = true) : w.runs.atMostOne = true := by
  cases w with
  | mk row runs refused =>
    cases runs
    · rfl
    · rfl
    · cases row <;> cases h

/-- **A keyless irreversible body starts at most once**, across any number of
crashes, takeovers and re-drives, as long as it never parks. -/
theorem keyless_body_starts_at_most_once (os : List Outcome) :
    (os.foldl (dispatch false) World.init).runs.atMostOne = true := by
  apply keylessInv_bounds
  exact foldl_inv (dispatch false) (fun w => keylessInv w = true) keyless_step os World.init rfl

/-- An unresolved crossing of a keyless step is refused, never dispatched again. -/
theorem unresolved_crossing_refused (runs : Count) (refused : Bool) (o : Outcome) :
    dispatch false ⟨Row.intended, runs, refused⟩ o = ⟨Row.intended, runs, true⟩ := rfl

/-- A recorded success is settled from the record: the body does not run again. -/
theorem recorded_success_settles (keyed : Bool) (runs : Count) (refused : Bool) (o : Outcome) :
    dispatch keyed ⟨Row.crossed, runs, refused⟩ o = ⟨Row.succeeded, runs, refused⟩ := rfl

/-- A finished attempt answers every later dispatch unchanged. -/
theorem finished_attempt_replays (keyed : Bool) (runs : Count) (refused : Bool) (o : Outcome) :
    dispatch keyed ⟨Row.succeeded, runs, refused⟩ o = ⟨Row.succeeded, runs, refused⟩
      ∧ dispatch keyed ⟨Row.failed, runs, refused⟩ o = ⟨Row.failed, runs, refused⟩ :=
  ⟨rfl, rfl⟩

/-- Witness: with an idempotency key the body does start twice after a crash
mid-body. The key is what must make the repeat safe; see Part C. -/
theorem keyed_body_may_start_twice :
    (dispatch true (dispatch true World.init Outcome.crashAfterBody) Outcome.success).runs
      = Count.many := rfl

/-- Witness: a keyless body that parks starts again on resume. Whatever it
wrote to another service before parking is written again. The engine does not
refuse this path, so the property "at most once" rests on the body making no
external write before it parks. -/
theorem keyless_park_restarts_body :
    (dispatch false (park false World.init) Outcome.success).runs = Count.many := rfl

/-! ## Part C. Find or make, by key

`Action.once`: look for the object the key made; make it only when the lookup
proves there is none; look again when making it failed. `objects` counts the
objects at the provider that carry the key. -/

/-- What a lookup answers. -/
inductive Find where
  /-- A complete search: it reports the object if there is one. -/
  | complete
  /-- The lookup failed or was cut short: it cannot tell. -/
  | cannotTell
  deriving DecidableEq, Repr

/-- How one `perform` ends. -/
inductive Perform where
  /-- The object was made and the answer arrived. -/
  | answered
  /-- The object was made and the answer was lost, or the process died. -/
  | lostAnswer
  /-- Nothing was made. -/
  | refused
  deriving DecidableEq, Repr

/-- One run of `once` by the single writer that holds the step. -/
def once (objects : Count) (run : Find × Perform) : Count :=
  match run.1, objects, run.2 with
  | .cannotTell, n, _ => n
  | .complete, .zero, .answered => .one
  | .complete, .zero, .lostAnswer => .one
  | .complete, .zero, .refused => .zero
  | .complete, n, _ => n

theorem once_step (objects : Count) (run : Find × Perform) :
    objects.atMostOne = true → (once objects run).atMostOne = true := by
  cases run with
  | mk f p => cases objects <;> cases f <;> cases p <;> decide

/-- **At most one object per key**, however many times the step runs again
and whichever answers are lost, when runs do not overlap. -/
theorem once_makes_at_most_one (runs : List (Find × Perform)) :
    (runs.foldl once Count.zero).atMostOne = true :=
  foldl_inv once (fun n => n.atMostOne = true) once_step runs Count.zero rfl

/-- A lookup that cannot tell never leads to a write. -/
theorem cannot_tell_never_writes (objects : Count) (p : Perform) :
    once objects (Find.cannotTell, p) = objects := by
  cases objects <;> cases p <;> rfl

/-- Retrying without looking: every attempt that reaches the provider makes an object. -/
def blindRetry (objects : Count) : Perform → Count
  | .answered => objects.succ
  | .lostAnswer => objects.succ
  | .refused => objects

/-- Witness: repeating a write whose answer was lost, without looking first,
makes a second object. -/
theorem blind_retry_duplicates :
    ([Perform.lostAnswer, Perform.answered].foldl blindRetry Count.zero) = Count.many := rfl

/-! ### Two writers at once

`once` serializes callers inside one process only. Across processes, either
the provider enforces the key atomically or the host fences writers. -/

structure Race where
  objects : Count
  /-- Writer A looked and found nothing. -/
  aClear : Bool
  /-- Writer B looked and found nothing. -/
  bClear : Bool
  deriving DecidableEq, Repr

def Race.init : Race := { objects := Count.zero, aClear := false, bClear := false }

inductive Op where
  | findA
  | findB
  | performA
  | performB
  deriving DecidableEq, Repr

def sawNone : Count → Bool
  | .zero => true
  | _ => false

/-- What the provider does with a create that carries the key. -/
def create (atomic : Bool) (objects : Count) : Count :=
  match atomic, objects with
  | true, .zero => .one
  | true, n => n
  | false, n => n.succ

def raceStep (atomic : Bool) (r : Race) (op : Op) : Race :=
  match op, r.aClear, r.bClear with
  | .findA, _, _ => { r with aClear := sawNone r.objects }
  | .findB, _, _ => { r with bClear := sawNone r.objects }
  | .performA, true, _ => { r with objects := create atomic r.objects, aClear := false }
  | .performA, false, _ => r
  | .performB, _, true => { r with objects := create atomic r.objects, bClear := false }
  | .performB, _, false => r

/-- Witness: two unfenced writers against a provider that does not enforce
the key both look, both find nothing, and both create. -/
theorem unfenced_writers_duplicate :
    ([Op.findA, Op.findB, Op.performA, Op.performB].foldl (raceStep false) Race.init).objects
      = Count.many := rfl

theorem atomic_step (r : Race) (op : Op) :
    r.objects.atMostOne = true → (raceStep true r op).objects.atMostOne = true := by
  cases r with
  | mk objects aClear bClear =>
    cases objects <;> cases aClear <;> cases bClear <;> cases op <;> decide

/-- When the provider enforces the key atomically, no interleaving of two
writers makes a second object. -/
theorem atomic_provider_makes_at_most_one (ops : List Op) :
    (ops.foldl (raceStep true) Race.init).objects.atMostOne = true :=
  foldl_inv (raceStep true) (fun r => r.objects.atMostOne = true) atomic_step ops Race.init rfl

end SmithersState.EffectOnce
