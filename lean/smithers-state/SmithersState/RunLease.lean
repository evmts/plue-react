/-!
# Run lease: claim, takeover and fenced writes

A model of the lease that arbitrates who may drive a durable run.

Source read (canonical `main` at 72db8cfb):

* `packages/smithers/flows/journal/src/SqlConsensus.ts`: `claim`, `activate`,
  `heartbeat`, `reconfirm`, `release`, `steal`, `recover`, `guard`.
* `packages/smithers/flows/run-store/src/RunStore.ts`: the callers
  (`claim`, `activate`, `steal`, `transitionOwned`, `renewLease`).

Each definition below restates the `WHERE` clause of one SQL statement in
`SqlConsensus.ts`. The model is an abstraction, written by hand. Nothing here
is extracted from, or checked against, the TypeScript.

Not modelled: the `flows_runs` row mirror, liveness evidence validation
(`matchesEvidence`, `isAlive`), the clock skew allowance, transactions, more
than one run, and attempt rows. The `death` flag of `steal` stands for
"`provesDeath(evidence, claimant)` answered true" and is trusted as given.

Self contained: Lean 4 core only, no proof placeholders or additional axioms.
-/

namespace SmithersState.RunLease

/-- One incarnation of an engine. The real token is `(hostId, pid, nonce)`. -/
abbrev Owner := Nat

/-- `heartbeatStaleAfter`, in milliseconds. Its value is never used by a proof. -/
def staleAfter : Nat := 30000

/-- One row of `flows_consensus_leases`. -/
structure Lease where
  owner : Option Owner
  heartbeat : Nat
  claim : Option Owner
  claimedAt : Nat
  deriving DecidableEq, Repr

/-- No row: nobody owns the run and nobody has claimed it. -/
def Lease.free : Lease := { owner := none, heartbeat := 0, claim := none, claimedAt := 0 }

/-- `Consensus.guard`: the commit-time fence. -/
def Holds (l : Lease) (o : Owner) : Prop := l.owner = some o

/-- `Consensus.claim`: granted only when the lease has no claim and no owner. -/
def claim (l : Lease) (c now : Nat) : Lease × Bool :=
  if l.claim = none then
    if l.owner = none then ({ l with claim := some c, claimedAt := now }, true)
    else (l, false)
  else (l, false)

/-- `Consensus.activate`: trades the exact claim `(o, grantedAt)` for ownership. -/
def activate (l : Lease) (o grantedAt now : Nat) : Lease × Bool :=
  if l.claim = some o then
    if l.claimedAt = grantedAt then
      ({ owner := some o, heartbeat := now, claim := none, claimedAt := 0 }, true)
    else (l, false)
  else (l, false)

/-- `Consensus.heartbeat`: the owner renews; the stamp never moves backwards. -/
def heartbeat (l : Lease) (o now : Nat) : Lease × Bool :=
  if l.owner = some o then ({ l with heartbeat := max l.heartbeat now }, true)
  else (l, false)

/-- `Consensus.reconfirm`: as `heartbeat`, but refused once a claim is pending. -/
def reconfirm (l : Lease) (o now : Nat) : Lease × Bool :=
  if l.owner = some o then
    if l.claim = none then ({ l with heartbeat := max l.heartbeat now }, true)
    else (l, false)
  else (l, false)

/-- `Consensus.release` with no grant: drops the caller's claim and its ownership. -/
def release (l : Lease) (o : Owner) : Lease :=
  { owner := if l.owner = some o then none else l.owner
    heartbeat := if l.owner = some o then 0 else l.heartbeat
    claim := if l.claim = some o then none else l.claim
    claimedAt := if l.claim = some o then 0 else l.claimedAt }

/-- `Consensus.release` with a grant: drops that one claim and nothing else. -/
def releaseGrant (l : Lease) (o grantedAt : Nat) : Lease :=
  if l.claim = some o then
    if l.claimedAt = grantedAt then { l with claim := none, claimedAt := 0 }
    else l
  else l

/-- `Consensus.steal`: reserves a claim against a named owner whose lease is
stale, or whose death was proven. It does not change the owner. -/
def steal (l : Lease) (c expected now : Nat) (death : Bool) : Lease × Bool :=
  if l.owner = some expected then
    if l.claim = none then
      if death = true then ({ l with claim := some c, claimedAt := now }, true)
      else if l.heartbeat + staleAfter < now then ({ l with claim := some c, claimedAt := now }, true)
      else (l, false)
    else (l, false)
  else (l, false)

/-- `Consensus.recover`: clears an abandoned claim once it is stale. -/
def recover (l : Lease) (stale grantedAt now : Nat) : Lease × Bool :=
  if l.claim = some stale then
    if l.claimedAt = grantedAt then
      if grantedAt + staleAfter < now then ({ l with claim := none, claimedAt := 0 }, true)
      else (l, false)
    else (l, false)
  else (l, false)

/-! ## What each operation does to the owner -/

theorem claim_owner (l : Lease) (c now : Nat) : (claim l c now).1.owner = l.owner := by
  unfold claim
  repeat' split
  all_goals rfl

theorem heartbeat_owner (l : Lease) (o now : Nat) : (heartbeat l o now).1.owner = l.owner := by
  unfold heartbeat
  repeat' split
  all_goals rfl

theorem reconfirm_owner (l : Lease) (o now : Nat) : (reconfirm l o now).1.owner = l.owner := by
  unfold reconfirm
  repeat' split
  all_goals rfl

theorem releaseGrant_owner (l : Lease) (o g : Nat) : (releaseGrant l o g).owner = l.owner := by
  unfold releaseGrant
  repeat' split
  all_goals rfl

/-- A pending steal leaves the owner in place: the old owner keeps the fence
until the claimant activates. -/
theorem steal_owner (l : Lease) (c e now : Nat) (death : Bool) :
    (steal l c e now death).1.owner = l.owner := by
  unfold steal
  repeat' split
  all_goals rfl

theorem recover_owner (l : Lease) (st g now : Nat) : (recover l st g now).1.owner = l.owner := by
  unfold recover
  repeat' split
  all_goals rfl

/-- A release either leaves the owner or clears it. It never installs one. -/
theorem release_owner (l : Lease) (o : Owner) :
    (release l o).owner = l.owner ∨ (release l o).owner = none := by
  by_cases h : l.owner = some o
  · exact Or.inr (by simp [release, h])
  · exact Or.inl (by simp [release, h])

/-! ## Admission -/

/-- A plain claim is granted only on a lease nobody owns and nobody claimed:
a live owner is never claimed over. -/
theorem claim_needs_free (l : Lease) (c now : Nat) (h : (claim l c now).2 = true) :
    l.claim = none ∧ l.owner = none := by
  by_cases h1 : l.claim = none
  · by_cases h2 : l.owner = none
    · exact ⟨h1, h2⟩
    · simp [claim, h1, h2] at h
  · simp [claim, h1] at h

/-- Activation needs the exact claim: the claimant and the grant timestamp. -/
theorem activate_needs_grant (l : Lease) (o g now : Nat) (h : (activate l o g now).2 = true) :
    l.claim = some o ∧ l.claimedAt = g := by
  by_cases h1 : l.claim = some o
  · by_cases h2 : l.claimedAt = g
    · exact ⟨h1, h2⟩
    · simp [activate, h1, h2] at h
  · simp [activate, h1] at h

theorem activate_succeeds (l : Lease) (o g now : Nat) (h1 : l.claim = some o)
    (h2 : l.claimedAt = g) : (activate l o g now).2 = true := by
  simp [activate, h1, h2]

/-- A successful activation makes the claimant the owner and clears the claim. -/
theorem activate_grants (l : Lease) (o g now : Nat) (h : (activate l o g now).2 = true) :
    (activate l o g now).1.owner = some o ∧ (activate l o g now).1.claim = none := by
  obtain ⟨h1, h2⟩ := activate_needs_grant l o g now h
  simp [activate, h1, h2]

/-- A steal is admitted only against the named owner, with no claim pending,
and only on a stale lease or a proven death. -/
theorem steal_admitted (l : Lease) (c e now : Nat) (death : Bool)
    (h : (steal l c e now death).2 = true) :
    l.owner = some e ∧ l.claim = none ∧ (death = true ∨ l.heartbeat + staleAfter < now) := by
  by_cases h1 : l.owner = some e
  · by_cases h2 : l.claim = none
    · by_cases h3 : death = true
      · exact ⟨h1, h2, Or.inl h3⟩
      · by_cases h4 : l.heartbeat + staleAfter < now
        · exact ⟨h1, h2, Or.inr h4⟩
        · simp [steal, h1, h2, h3, h4] at h
    · simp [steal, h1, h2] at h
  · simp [steal, h1] at h

/-- A granted steal records the claimant and the grant time. -/
theorem steal_reserves (l : Lease) (c e now : Nat) (death : Bool)
    (h : (steal l c e now death).2 = true) :
    (steal l c e now death).1.claim = some c ∧ (steal l c e now death).1.claimedAt = now := by
  obtain ⟨h1, h2, h3⟩ := steal_admitted l c e now death h
  by_cases hd : death = true
  · simp [steal, h1, h2, hd]
  · have hs : l.heartbeat + staleAfter < now := h3.resolve_left hd
    simp [steal, h1, h2, hd, hs]

/-- Without proof of death, a lease inside the staleness window is never
reserved, whoever asks and whoever they name. -/
theorem fresh_lease_not_stolen (l : Lease) (c e now : Nat)
    (fresh : now ≤ l.heartbeat + staleAfter) : steal l c e now false = (l, false) := by
  have h4 : ¬ (l.heartbeat + staleAfter < now) := by omega
  by_cases h1 : l.owner = some e
  · by_cases h2 : l.claim = none
    · simp [steal, h1, h2, h4]
    · simp [steal, h1, h2]
  · simp [steal, h1]

/-- The heartbeat stamp only moves forward. -/
theorem heartbeat_monotone (l : Lease) (o now : Nat) :
    l.heartbeat ≤ (heartbeat l o now).1.heartbeat := by
  by_cases h1 : l.owner = some o
  · have e : (heartbeat l o now).1.heartbeat = max l.heartbeat now := by simp [heartbeat, h1]
    rw [e]
    exact Nat.le_max_left _ _
  · have e : (heartbeat l o now).1.heartbeat = l.heartbeat := by simp [heartbeat, h1]
    rw [e]
    exact Nat.le_refl _

/-- A renewed lease carries at least the reading it was renewed with. -/
theorem heartbeat_stamp (l : Lease) (o now : Nat) (hb : (heartbeat l o now).2 = true) :
    now ≤ (heartbeat l o now).1.heartbeat := by
  by_cases h1 : l.owner = some o
  · have e : (heartbeat l o now).1.heartbeat = max l.heartbeat now := by simp [heartbeat, h1]
    rw [e]
    exact Nat.le_max_right _ _
  · simp [heartbeat, h1] at hb

/-- After a heartbeat at `now`, no steal without proof of death is admitted
until `staleAfter` has passed. -/
theorem heartbeat_protects (l : Lease) (o now c e later : Nat)
    (hb : (heartbeat l o now).2 = true) (within : later ≤ now + staleAfter) :
    steal (heartbeat l o now).1 c e later false = ((heartbeat l o now).1, false) := by
  have stamp := heartbeat_stamp l o now hb
  exact fresh_lease_not_stolen (heartbeat l o now).1 c e later (by omega)

/-- Reconfirmation is refused while any claim is pending. -/
theorem reconfirm_refused_when_reserved (l : Lease) (o now : Nat) (h : l.claim ≠ none) :
    reconfirm l o now = (l, false) := by
  by_cases h1 : l.owner = some o
  · simp [reconfirm, h1, h]
  · simp [reconfirm, h1]

/-- A peer that reserved the lease wins the reconfirmation race, even before
it activates: the owner's `reconfirm` fails from then on. -/
theorem steal_blocks_reconfirm (l : Lease) (c e now o later : Nat) (death : Bool)
    (h : (steal l c e now death).2 = true) :
    reconfirm (steal l c e now death).1 o later = ((steal l c e now death).1, false) := by
  have hc := (steal_reserves l c e now death h).1
  exact reconfirm_refused_when_reserved (steal l c e now death).1 o later
    (by rw [hc]; intro x; cases x)

/-- Only a stale claim is recovered. -/
theorem recover_needs_stale (l : Lease) (st g now : Nat) (h : (recover l st g now).2 = true) :
    l.claim = some st ∧ l.claimedAt = g ∧ g + staleAfter < now := by
  by_cases h1 : l.claim = some st
  · by_cases h2 : l.claimedAt = g
    · by_cases h3 : g + staleAfter < now
      · exact ⟨h1, h2, h3⟩
      · simp [recover, h1, h2, h3] at h
    · simp [recover, h1, h2] at h
  · simp [recover, h1] at h

/-! ## Takeover -/

/-- Once a claimant activates, it holds the fence and nobody else does. -/
theorem activation_fences_everyone_else (l : Lease) (o g now a : Nat)
    (h : (activate l o g now).2 = true) (ne : a ≠ o) :
    Holds (activate l o g now).1 o ∧ ¬ Holds (activate l o g now).1 a := by
  have hown := (activate_grants l o g now h).1
  refine ⟨hown, ?_⟩
  intro ha
  unfold Holds at ha
  rw [hown] at ha
  exact ne (Option.some.inj ha).symm

/-- The whole takeover: a granted steal can be activated with the grant it
returned, and from then on the displaced owner fails the fence. -/
theorem takeover_displaces_owner (l : Lease) (c e now t : Nat) (death : Bool)
    (h : (steal l c e now death).2 = true) (ne : e ≠ c) :
    (activate (steal l c e now death).1 c now t).2 = true
      ∧ Holds (activate (steal l c e now death).1 c now t).1 c
      ∧ ¬ Holds (activate (steal l c e now death).1 c now t).1 e := by
  obtain ⟨hc, hat⟩ := steal_reserves l c e now death h
  have ok := activate_succeeds (steal l c e now death).1 c now t hc hat
  obtain ⟨a, b⟩ := activation_fences_everyone_else (steal l c e now death).1 c now t e ok ne
  exact ⟨ok, a, b⟩

/-- Between the steal and the activation the old owner still holds the fence.
This is the window the row snapshot and `reconfirm` exist to close. -/
theorem owner_holds_during_pending_steal (l : Lease) (c e now : Nat) (death : Bool)
    (h : Holds l e) : Holds (steal l c e now death).1 e := by
  unfold Holds
  rw [steal_owner]
  exact h

/-! ## Fenced writes

`tenure` and `log` are ghost state. `tenure` counts activations. `log` lists
every write the fence admitted, with the tenure it was admitted in. -/

structure Store where
  lease : Lease
  tenure : Nat
  log : List (Owner × Nat)

def Store.init : Store := { lease := Lease.free, tenure := 0, log := [] }

/-- A durable write conditioned on `Consensus.guard`. -/
def write (s : Store) (o : Owner) : Store :=
  if s.lease.owner = some o then { s with log := (o, s.tenure) :: s.log } else s

/-- Activation at the store: a successful one starts a new tenure. -/
def activateStore (s : Store) (o g now : Nat) : Store :=
  if (activate s.lease o g now).2 = true then
    { s with lease := (activate s.lease o g now).1, tenure := s.tenure + 1 }
  else s

/-- A caller that does not hold the fence writes nothing. -/
theorem stale_write_refused (s : Store) (a : Owner) (h : ¬ Holds s.lease a) : write s a = s := by
  unfold Holds at h
  simp [write, h]

/-- A zombie writes nothing while somebody else owns the run. -/
theorem zombie_write_refused (s : Store) (a b : Owner) (hb : Holds s.lease b) (ne : a ≠ b) :
    write s a = s := by
  apply stale_write_refused
  intro ha
  unfold Holds at ha hb
  rw [hb] at ha
  exact ne (Option.some.inj ha).symm

/-- The three shapes a store transition can take. -/
inductive Step : Store → Store → Prop where
  /-- The log and the tenure stand; the owner stands or is cleared. -/
  | quiet {s s' : Store} (hl : s'.log = s.log) (ht : s'.tenure = s.tenure)
      (ho : s'.lease.owner = s.lease.owner ∨ s'.lease.owner = none) : Step s s'
  /-- A new tenure starts; the log stands. -/
  | takeover {s s' : Store} (hl : s'.log = s.log) (ht : s'.tenure = s.tenure + 1) : Step s s'
  /-- The current owner appends one write. -/
  | write {s s' : Store} (o : Owner) (hown : s.lease.owner = some o)
      (ht : s'.tenure = s.tenure) (hlease : s'.lease = s.lease)
      (hl : s'.log = (o, s.tenure) :: s.log) : Step s s'

/-! Every modelled operation is one of those three shapes. -/

theorem claim_step (s : Store) (c now : Nat) :
    Step s { s with lease := (claim s.lease c now).1 } :=
  Step.quiet rfl rfl (Or.inl (claim_owner s.lease c now))

theorem heartbeat_step (s : Store) (o now : Nat) :
    Step s { s with lease := (heartbeat s.lease o now).1 } :=
  Step.quiet rfl rfl (Or.inl (heartbeat_owner s.lease o now))

theorem reconfirm_step (s : Store) (o now : Nat) :
    Step s { s with lease := (reconfirm s.lease o now).1 } :=
  Step.quiet rfl rfl (Or.inl (reconfirm_owner s.lease o now))

theorem release_step (s : Store) (o : Owner) :
    Step s { s with lease := release s.lease o } :=
  Step.quiet rfl rfl (release_owner s.lease o)

theorem releaseGrant_step (s : Store) (o g : Nat) :
    Step s { s with lease := releaseGrant s.lease o g } :=
  Step.quiet rfl rfl (Or.inl (releaseGrant_owner s.lease o g))

theorem steal_step (s : Store) (c e now : Nat) (death : Bool) :
    Step s { s with lease := (steal s.lease c e now death).1 } :=
  Step.quiet rfl rfl (Or.inl (steal_owner s.lease c e now death))

theorem recover_step (s : Store) (st g now : Nat) :
    Step s { s with lease := (recover s.lease st g now).1 } :=
  Step.quiet rfl rfl (Or.inl (recover_owner s.lease st g now))

theorem activate_step (s : Store) (o g now : Nat) : Step s (activateStore s o g now) := by
  unfold activateStore
  split
  · exact Step.takeover rfl rfl
  · exact Step.quiet rfl rfl (Or.inl rfl)

theorem write_step (s : Store) (o : Owner) : Step s (write s o) := by
  unfold write
  split
  · rename_i h
    exact Step.write o h rfl rfl rfl
  · exact Step.quiet rfl rfl (Or.inl rfl)

/-- The invariant of the write log.

1. No write is stamped with a tenure later than the current one, and a write
   of the current tenure was made by the current owner, if there is one.
2. All writes of one tenure were made by one owner. -/
def Inv (s : Store) : Prop :=
  (∀ o t, (o, t) ∈ s.log →
      t ≤ s.tenure ∧ (t = s.tenure → s.lease.owner = some o ∨ s.lease.owner = none))
    ∧ (∀ o o' t, (o, t) ∈ s.log → (o', t) ∈ s.log → o = o')

theorem init_inv : Inv Store.init := by
  refine ⟨?_, ?_⟩
  · intro o t hm
    simp [Store.init] at hm
  · intro o o' t hm _
    simp [Store.init] at hm

theorem step_preserves_inv {s s' : Store} (st : Step s s') (h : Inv s) : Inv s' := by
  obtain ⟨h1, h2⟩ := h
  cases st with
  | quiet hl ht ho =>
    refine ⟨?_, ?_⟩
    · intro o t hm
      rw [hl] at hm
      obtain ⟨a, b⟩ := h1 o t hm
      refine ⟨by omega, ?_⟩
      intro e
      have e' : t = s.tenure := by omega
      cases ho with
      | inl ho => rw [ho]; exact b e'
      | inr ho => exact Or.inr ho
    · intro o o' t hm hm'
      rw [hl] at hm hm'
      exact h2 o o' t hm hm'
  | takeover hl ht =>
    refine ⟨?_, ?_⟩
    · intro o t hm
      rw [hl] at hm
      obtain ⟨a, _⟩ := h1 o t hm
      refine ⟨by omega, ?_⟩
      intro e
      exact absurd e (by omega)
    · intro o o' t hm hm'
      rw [hl] at hm hm'
      exact h2 o o' t hm hm'
  | write w hown ht hlease hl =>
    refine ⟨?_, ?_⟩
    · intro p t hm
      rw [hl] at hm
      rw [hlease, ht]
      rcases List.mem_cons.mp hm with e | hm
      · have ep : p = w := congrArg Prod.fst e
        have et : t = s.tenure := congrArg Prod.snd e
        refine ⟨by omega, ?_⟩
        intro _
        rw [ep]
        exact Or.inl hown
      · exact h1 p t hm
    · intro p p' t hm hm'
      rw [hl] at hm hm'
      rcases List.mem_cons.mp hm with e | hm
      · have ep : p = w := congrArg Prod.fst e
        have et : t = s.tenure := congrArg Prod.snd e
        rcases List.mem_cons.mp hm' with e' | hm'
        · have ep' : p' = w := congrArg Prod.fst e'
          rw [ep, ep']
        · rcases (h1 p' t hm').2 et with ho | ho
          · rw [hown] at ho
            rw [ep]
            exact Option.some.inj ho
          · rw [hown] at ho
            cases ho
      · rcases List.mem_cons.mp hm' with e' | hm'
        · have ep' : p' = w := congrArg Prod.fst e'
          have et : t = s.tenure := congrArg Prod.snd e'
          rcases (h1 p t hm).2 et with ho | ho
          · rw [hown] at ho
            rw [ep']
            exact (Option.some.inj ho).symm
          · rw [hown] at ho
            cases ho
        · exact h2 p p' t hm hm'

/-- States reachable from the empty store by any interleaving of the modelled
operations, by any number of callers. -/
inductive Reach : Store → Prop where
  | init : Reach Store.init
  | next {s s' : Store} : Reach s → Step s s' → Reach s'

theorem reach_inv {s : Store} (r : Reach s) : Inv s := by
  induction r with
  | init => exact init_inv
  | next _ st ih => exact step_preserves_inv st ih

/-- **One writer per tenure.** In every reachable store, two admitted writes
stamped with the same tenure were made by the same owner. A displaced owner's
write never lands beside its successor's. -/
theorem one_writer_per_tenure {s : Store} (r : Reach s) {o o' : Owner} {t : Nat}
    (h : (o, t) ∈ s.log) (h' : (o', t) ∈ s.log) : o = o' :=
  (reach_inv r).2 o o' t h h'

/-- **No write from the future, none from a stranger.** Every admitted write
carries a tenure no later than the current one, and a write of the current
tenure was made by the current owner. -/
theorem current_tenure_writes_are_the_owners {s : Store} (r : Reach s) {o cur : Owner} {t : Nat}
    (h : (o, t) ∈ s.log) (hcur : s.lease.owner = some cur) (ht : t = s.tenure) : o = cur := by
  rcases ((reach_inv r).1 o t h).2 ht with ho | ho
  · rw [hcur] at ho
    exact (Option.some.inj ho).symm
  · rw [hcur] at ho
    cases ho

end SmithersState.RunLease
