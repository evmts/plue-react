/-
Reference for createLineSplitter in replay/CoordinatorProtocol.ts. A push consists
of UTF-8 bytes, and a flush is a separate event. The pending bytes and completed
lines are stored newest first. Only the final CR of a line is a delimiter.
-/
namespace Framing

abbrev Line := List Nat

inductive Event where
  | byte (value : Nat)
  | flush
  deriving DecidableEq

inductive State where
  | active (pending : Line) (sent : List Line)
  | rejected (sent : List Line)
  deriving DecidableEq

def initial : State := .active [] []

def payload : Line → Line
  | 13 :: rest => rest
  | other => other

def emit (pending : Line) (sent : List Line) : State :=
  .active [] ((payload pending).reverse :: sent)

def step (limit : Nat) : State → Event → State
  | .rejected sent, _ => .rejected sent
  | .active pending sent, .flush => if pending = [] then .active [] sent else emit pending sent
  | .active pending sent, .byte b =>
    if b = 10 then emit pending sent
    else if (payload (b :: pending)).length ≤ limit then .active (b :: pending) sent
    else .rejected sent

def run (limit : Nat) (state : State) (events : List Event) : State :=
  events.foldl (step limit) state

def push (bytes : Line) := bytes.map Event.byte

def bounded (limit : Nat) (lines : List Line) := ∀ line ∈ lines, line.length ≤ limit

def safe (limit : Nat) : State → Prop
  | .rejected sent => bounded limit sent
  | .active pending sent => (payload pending).length ≤ limit ∧ bounded limit sent

theorem initial_safe (limit : Nat) : safe limit initial := by
  simp [safe, initial, bounded, payload]

theorem emit_safe (limit : Nat) (p : Line) (sent : List Line) (h : safe limit (.active p sent)) :
    safe limit (emit p sent) := by
  simp only [safe] at h
  refine ⟨Nat.zero_le _, ?_⟩
  intro line member
  rcases List.mem_cons.mp member with rfl | prev
  · rw [List.length_reverse]
    exact h.1
  · exact h.2 line prev

theorem step_safe (limit : Nat) (s : State) (e : Event) (h : safe limit s) :
    safe limit (step limit s e) := by
  cases s with
  | rejected => exact h
  | active p sent =>
    have out : bounded limit sent := h.2
    have ok := emit_safe limit p sent h
    cases e with
    | flush =>
      simp only [step]
      split
      · exact ⟨Nat.zero_le _, out⟩
      · exact ok
    | byte b =>
      simp only [step]
      split
      · exact ok
      · split
        · exact ⟨by assumption, out⟩
        · exact out

theorem run_safe (limit : Nat) (s : State) (events : List Event) (h : safe limit s) :
    safe limit (run limit s events) := by
  induction events generalizing s with
  | nil => exact h
  | cons e es ih => exact ih _ (step_safe limit s e h)

theorem every_trace_safe (limit : Nat) (events : List Event) : safe limit (run limit initial events) :=
  run_safe limit initial events (initial_safe limit)

theorem rejection_terminal (limit : Nat) (sent : List Line) (events : List Event) :
    run limit (.rejected sent) events = .rejected sent := by
  induction events with
  | nil => rfl
  | cons _ _ ih => exact ih

theorem overflow_discards_suffix (limit b : Nat) (p : Line) (sent : List Line) (rest : List Event)
    (data : b ≠ 10) (over : limit < (payload (b :: p)).length) :
    run limit (.active p sent) (.byte b :: rest) = .rejected sent := by
  have h : step limit (.active p sent) (.byte b) = .rejected sent := by
    simp [step, data, Nat.not_le_of_lt over]
  change run limit (step limit (.active p sent) (.byte b)) rest = _
  rw [h, rejection_terminal]

theorem split_push (limit : Nat) (s : State) (left right : Line) :
    run limit s (push (left ++ right)) = run limit (run limit s (push left)) (push right) := by
  simp [run, push, List.foldl_append]

theorem flush_idempotent (limit : Nat) (s : State) :
    step limit (step limit s .flush) .flush = step limit s .flush := by
  cases s with
  | rejected => rfl
  | active p sent => cases p <;> simp [step, emit]

theorem crlf_at_limit (limit : Nat) (p : Line) (sent : List Line) (h : p.length = limit) :
    run limit (.active p sent) (push [13, 10]) = .active [] (p.reverse :: sent) := by
  simp [run, push, step, payload, h, emit]

theorem blank_line : run 0 initial (push [10]) = .active [] [[]] := by decide
theorem trailing_cr : run 1 initial (push [97, 13] ++ [.flush]) = .active [] [[97]] := by decide
theorem doubled_cr : run 1 initial (push [13, 13, 10]) = .active [] [[13]] := by decide
theorem oversized_cr : run 1 initial (push [97, 13, 13, 10]) = .rejected [] := by decide
theorem reuse_after_flush : run 1 initial [.byte 97, .flush, .byte 98, .flush] = .active [] [[98], [97]] := by decide

/-
Differential corpus. Enumerate three operations and an implicit final flush.
Each output byte uses one decimal digit in this alphabet, 6 ends a line,
7 ends a flush, 8 accepts a push and 9 rejects one. At most fourteen digits.
-/
private def digit : Nat → Nat
  | 13 => 1
  | 97 => 2
  | 98 => 3
  | 195 => 4
  | 169 => 5
  | _ => 0

private def putLine (code : Nat) (line : Line) : Nat :=
  line.foldl (fun n byte => 10 * n + digit byte) code * 10 + 6

private def observe (limit : Nat) (acc : State × Nat) (chunk : Option Line) : State × Nat :=
  let events := match chunk with | none => [.flush] | some bytes => push bytes
  match run limit acc.1 events with
  | .active pending sent =>
    (.active pending [], sent.reverse.foldl putLine acc.2 * 10 + if chunk.isNone then 7 else 8)
  | .rejected sent =>
    (.rejected [], sent.reverse.foldl putLine acc.2 * 10 + if chunk.isNone then 7 else 9)

private def chunks : List (Option Line) :=
  [some [97], some [195, 169], some [13], some [10], some [97, 10, 98], none]

def vectors : List Nat :=
  [0, 1, 2].flatMap fun limit =>
    chunks.flatMap fun a => chunks.flatMap fun b => chunks.map fun c =>
      ([a, b, c, none].foldl (observe limit) (initial, 0)).2

end Framing
