/-!
# Outbox: one offline write, across handoffs and lost answers

A model of one queued write in the device outbox, and of the server that
receives it.

Source read (canonical `main` at 72db8cfb):

* `packages/effect-tanstack-db/src/Outbox.ts`: the send claim (`claim`,
  `inFlight`), the `Retry` path, and `takeBack` (`withdraw`, `handoff`).
* `apps/mvp/src/outbox.vibe`, `apps/mvp/src/outboxAdmission.vibe`: how the app
  uses it.

The model is an abstraction written by hand. Nothing here is extracted from,
or checked against, the TypeScript. It follows one write under one
idempotency key. A send is atomic in the model, which matches the permit
that keeps `withdraw` out while a send is in flight. Leadership is exclusive
by assumption; the Web Lock that enforces it is not modelled.

The server either deduplicates by idempotency key (`idem = true`) or applies
every delivery (`idem = false`). The existing proof
`lean/smithers-state/SmithersState/Sync.lean` (`resubmit_is_duplicate`) covers
the deduplicating case for the shard authority's own model.

Self contained: Lean 4 core only, no proof placeholders or additional axioms.
-/

namespace SmithersState.OutboxHandoff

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

/-- Where the device believes the write is. -/
inductive Phase where
  /-- Stored durably, waiting to be sent, by whichever tab leads. -/
  | waiting
  /-- The server acknowledged it. -/
  | sent
  /-- The server refused it for good; its optimistic rows rolled back. -/
  | refused
  /-- `withdraw` took it back; its optimistic rows rolled back. -/
  | withdrawn
  deriving DecidableEq, Repr

structure Write where
  phase : Phase
  /-- How many times the server applied the write. -/
  server : Count
  /-- A send was started at least once. The shipped outbox keeps no such marker. -/
  attempted : Bool
  deriving DecidableEq, Repr

def Write.init : Write := { phase := Phase.waiting, server := Count.zero, attempted := false }

inductive Event where
  /-- Delivered, applied, acknowledged. -/
  | sendAcked
  /-- Delivered and applied; the answer was lost (network, deadline, 5xx). The outbox sees `Retry`. -/
  | sendLost
  /-- Never reached the server. The outbox sees `Retry`. -/
  | sendDropped
  /-- The server refused it for good. -/
  | sendRefused
  /-- The leading tab died after the server applied the write; the stored write survives. -/
  | leaderDied
  /-- Leadership moved to another tab, or the app reloaded. -/
  | handoff
  /-- The person took the write back. -/
  | withdraw
  deriving DecidableEq, Repr

/-- One delivery reaching the server. -/
def deliver (idem : Bool) (server : Count) : Count :=
  match idem, server with
  | true, .zero => .one
  | true, n => n
  | false, n => n.succ

/-- `guarded = false` is the shipped rule: a waiting write may be withdrawn.
`guarded = true` is a stricter rule: only a write never yet sent may be. -/
def withdrawStep (guarded : Bool) (w : Write) : Write :=
  match guarded, w.attempted with
  | true, true => w
  | _, _ => { w with phase := Phase.withdrawn }

def step (idem guarded : Bool) (w : Write) (e : Event) : Write :=
  match w.phase, e with
  | .waiting, .sendAcked => { phase := Phase.sent, server := deliver idem w.server, attempted := true }
  | .waiting, .sendLost => { phase := Phase.waiting, server := deliver idem w.server, attempted := true }
  | .waiting, .sendDropped => { w with attempted := true }
  | .waiting, .sendRefused => { w with phase := Phase.refused, attempted := true }
  | .waiting, .leaderDied => { phase := Phase.waiting, server := deliver idem w.server, attempted := true }
  | .waiting, .handoff => w
  | .waiting, .withdraw => withdrawStep guarded w
  | _, _ => w

/-! ## Delivery -/

theorem idem_step (guarded : Bool) (w : Write) (e : Event) :
    w.server.atMostOne = true → (step true guarded w e).server.atMostOne = true := by
  cases w with
  | mk phase server attempted =>
    cases guarded <;> cases phase <;> cases server <;> cases attempted <;> cases e <;> decide

/-- **Applied at most once.** Against a server that deduplicates by
idempotency key, no sequence of resends, lost answers, leader deaths,
handoffs and withdrawals applies the write twice. -/
theorem applied_at_most_once (guarded : Bool) (es : List Event) :
    (es.foldl (step true guarded) Write.init).server.atMostOne = true :=
  foldl_inv (step true guarded) (fun w => w.server.atMostOne = true) (idem_step guarded) es
    Write.init rfl

/-- Witness: the same resend applies the write twice when the server does not
deduplicate. The outbox alone does not give exactly once. -/
theorem resend_duplicates_without_dedup :
    ([Event.sendLost, Event.sendAcked].foldl (step false false) Write.init).server
      = Count.many := rfl

def sentInv (w : Write) : Bool :=
  match w.phase, w.server with
  | .sent, .zero => false
  | _, _ => true

theorem sent_step (idem guarded : Bool) (w : Write) (e : Event) :
    sentInv w = true → sentInv (step idem guarded w e) = true := by
  cases w with
  | mk phase server attempted =>
    cases idem <;> cases guarded <;> cases phase <;> cases server <;> cases attempted <;>
      cases e <;> decide

/-- A write the device shows as sent was applied by the server. -/
theorem sent_was_applied (idem guarded : Bool) (es : List Event) :
    sentInv (es.foldl (step idem guarded) Write.init) = true :=
  foldl_inv (step idem guarded) (fun w => sentInv w = true) (sent_step idem guarded) es
    Write.init rfl

/-- A handoff changes nothing about the write: it stays stored, with its key. -/
theorem handoff_keeps_write (idem guarded : Bool) (w : Write) :
    step idem guarded w Event.handoff = w := by
  cases w with
  | mk phase server attempted => cases phase <;> rfl

/-- A write that is no longer waiting is never sent or changed again. -/
theorem settled_absorbs (idem guarded : Bool) (w : Write) (e : Event) :
    w.phase ≠ Phase.waiting → step idem guarded w e = w := by
  cases w with
  | mk phase server attempted =>
    cases phase <;> cases e <;> first | (intro _; rfl) | (intro h; exact absurd rfl h)

/-! ## Withdrawal -/

/-- Witness, under the shipped rule: the server applied the write, its answer
was lost, and the person then withdrew it. The device rolls the rows back and
reports the write withdrawn before it was sent; the server holds it. -/
theorem withdraw_after_lost_answer :
    [Event.sendLost, Event.withdraw].foldl (step true false) Write.init
      = { phase := Phase.withdrawn, server := Count.one, attempted := true } := rfl

/-- The same after a leader died mid-send and another tab took over. -/
theorem withdraw_after_leader_death :
    [Event.leaderDied, Event.handoff, Event.withdraw].foldl (step true false) Write.init
      = { phase := Phase.withdrawn, server := Count.one, attempted := true } := rfl

def withdrawnInv (w : Write) : Bool :=
  match w.phase, w.attempted, w.server with
  | .withdrawn, _, .zero => true
  | .withdrawn, _, _ => false
  | _, false, .zero => true
  | _, false, _ => false
  | _, true, _ => true

theorem guarded_step (idem : Bool) (w : Write) (e : Event) :
    withdrawnInv w = true → withdrawnInv (step idem true w e) = true := by
  cases w with
  | mk phase server attempted =>
    cases idem <;> cases phase <;> cases server <;> cases attempted <;> cases e <;> decide

theorem withdrawnInv_sound (w : Write) :
    withdrawnInv w = true → w.phase = Phase.withdrawn → w.server = Count.zero := by
  cases w with
  | mk phase server attempted =>
    cases phase <;> cases server <;> cases attempted <;> decide

/-- **Withdrawn means never applied**, under the stricter rule: when only a
write never yet sent may be withdrawn, a withdrawn write reached no server. -/
theorem guarded_withdraw_never_applied (idem : Bool) (es : List Event)
    (h : (es.foldl (step idem true) Write.init).phase = Phase.withdrawn) :
    (es.foldl (step idem true) Write.init).server = Count.zero :=
  withdrawnInv_sound _
    (foldl_inv (step idem true) (fun w => withdrawnInv w = true) (guarded_step idem) es
      Write.init rfl)
    h

end SmithersState.OutboxHandoff
