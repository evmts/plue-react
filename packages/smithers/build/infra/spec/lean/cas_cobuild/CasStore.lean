/-!
Formal specification of the immutable content-addressed artifact store (`R2ContentStore.ts`
and `/cas/*` routes in `protocol.ts`).

Models:
- Protocol-layer write admission: partial-PUT (`Content-Range`) refusal, media-type check,
  per-artifact byte ceiling, and full-body SHA-256 verification before storage mutation.
- R2 conditional first-writer-wins publication (`If-None-Match: *`), deterministic repair of
  unverified/checksumless legacy objects, and strict storage refusal (`R2_OBJECT_INVALID`)
  for broken-bucket shape violations without overwriting.
- Read/probe soundness (`GET`, `HEAD`, `POST /cas/findMissing`), immutability, idempotence,
  and cross-digest isolation.
-/
namespace CasStore

def maxArtifactBodyBytes : Nat := 16777216
def maxFindMissingDigests : Nat := 1000

inductive CasSlot where
  | absent
  | valid (payload : Nat) (size : Nat)
  | unverified (payload : Nat) (size : Nat)
  | corruptShape
  deriving DecidableEq, Repr

abbrev CasState := Nat → CasSlot

def emptyState : CasState := fun _ => .absent

def setSlot (st : CasState) (d : Nat) (slot : CasSlot) : CasState :=
  fun k => if k = d then slot else st k

inductive PutStatus where
  | inserted
  | present
  | badRequest
  | payloadTooLarge
  | unsupportedMedia
  | storageError
  deriving DecidableEq, Repr

inductive GetOutcome where
  | hit (payload : Nat)
  | miss
  | storageError
  deriving DecidableEq, Repr

inductive HasOutcome where
  | present
  | absent
  | storageError
  deriving DecidableEq, Repr

inductive FindMissingOutcome where
  | ok (missing : List Nat)
  | storageError
  deriving DecidableEq, Repr

/-- Conditional first-writer-wins R2 CAS publication with unverified-checksum repair
and broken-bucket shape refusal. -/
def r2Put (st : CasState) (d payload size : Nat) : CasState × PutStatus :=
  if size > maxArtifactBodyBytes then
    (st, .storageError)
  else
    match st d with
    | .absent => (setSlot st d (.valid payload size), .inserted)
    | .valid _ _ => (st, .present)
    | .unverified _ _ => (setSlot st d (.valid payload size), .inserted)
    | .corruptShape => (st, .storageError)

/-- Protocol-layer `PUT /cas/{digest}` admission before invoking `contentStore.put`. -/
def protocolPut
    (st : CasState)
    (d payload payloadDigest size : Nat)
    (hasContentRange isOctetStream : Bool) : CasState × PutStatus :=
  if hasContentRange then
    (st, .badRequest)
  else if !isOctetStream then
    (st, .unsupportedMedia)
  else if size > maxArtifactBodyBytes then
    (st, .payloadTooLarge)
  else if payloadDigest ≠ d then
    (st, .badRequest)
  else
    r2Put st d payload size

/-- `R2ContentStore.get`: returns bytes only when shape and provider SHA-256 verify. -/
def r2Get (st : CasState) (d : Nat) : GetOutcome :=
  match st d with
  | .absent => .miss
  | .valid p _ => .hit p
  | .unverified _ _ => .miss
  | .corruptShape => .storageError

/-- `R2ContentStore.has`: returns presence only when shape and provider SHA-256 verify. -/
def r2Has (st : CasState) (d : Nat) : HasOutcome :=
  match st d with
  | .absent => .absent
  | .valid _ _ => .present
  | .unverified _ _ => .absent
  | .corruptShape => .storageError

/-- `POST /cas/findMissing` over a deduplicated digest list. -/
def findMissing (st : CasState) : List Nat → FindMissingOutcome
  | [] => .ok []
  | d :: rest =>
    match r2Has st d with
    | .storageError => .storageError
    | .present => findMissing st rest
    | .absent =>
      match findMissing st rest with
      | .storageError => .storageError
      | .ok ms => .ok (d :: ms)

/-- Every verified slot in the CAS holds a payload whose content digest matches its key
and whose size is within `maxArtifactBodyBytes`. -/
def CasWellFormed (digestOf : Nat → Nat) (st : CasState) : Prop :=
  ∀ d p s, st d = .valid p s → digestOf p = d ∧ s ≤ maxArtifactBodyBytes

/-- Partial writes (`Content-Range`) are rejected before storage mutation (no partial-write visibility). -/
theorem protocolPut_rejects_partial_write
    (st : CasState) (d payload payloadDigest size : Nat) (isOctetStream : Bool) :
    protocolPut st d payload payloadDigest size true isOctetStream = (st, .badRequest) := by
  simp [protocolPut]

/-- Non-octet-stream uploads are rejected with 415 without mutating storage. -/
theorem protocolPut_rejects_wrong_media_type
    (st : CasState) (d payload payloadDigest size : Nat) :
    protocolPut st d payload payloadDigest size false false = (st, .unsupportedMedia) := by
  simp [protocolPut]

/-- Oversized artifact uploads are rejected with 413 without mutating storage. -/
theorem protocolPut_rejects_oversized
    (st : CasState) (d payload payloadDigest size : Nat)
    (h : size > maxArtifactBodyBytes) :
    protocolPut st d payload payloadDigest size false true = (st, .payloadTooLarge) := by
  simp [protocolPut, h]

/-- Digest-mismatched uploads are rejected with 400 without mutating storage. -/
theorem protocolPut_rejects_digest_mismatch
    (st : CasState) (d payload payloadDigest size : Nat)
    (hSize : size ≤ maxArtifactBodyBytes)
    (hMis : payloadDigest ≠ d) :
    protocolPut st d payload payloadDigest size false true = (st, .badRequest) := by
  have hNotGt : ¬ size > maxArtifactBodyBytes := by omega
  simp [protocolPut, hNotGt, hMis]

/-- Immutability: once a digest holds a verified object, `r2Put` never overwrites it. -/
theorem r2Put_no_overwrite_valid
    (st : CasState) (d pOld sOld pNew sNew : Nat)
    (hSize : sNew ≤ maxArtifactBodyBytes)
    (hValid : st d = .valid pOld sOld) :
    r2Put st d pNew sNew = (st, .present) := by
  have hNotGt : ¬ sNew > maxArtifactBodyBytes := by omega
  simp [r2Put, hNotGt, hValid]

/-- Broken-bucket safety: a slot with an invalid shape is refused and never overwritten. -/
theorem r2Put_no_overwrite_corruptShape
    (st : CasState) (d pNew sNew : Nat)
    (hCorrupt : st d = .corruptShape) :
    r2Put st d pNew sNew = (st, .storageError) := by
  unfold r2Put
  split
  · rfl
  · simp [hCorrupt]

/-- First insert writes the verified object and a second put is idempotent (`present`, unchanged state). -/
theorem r2Put_idempotent_after_insert
    (st : CasState) (d p s : Nat)
    (hSize : s ≤ maxArtifactBodyBytes)
    (hAbs : st d = .absent) :
    let (st1, r1) := r2Put st d p s
    let (st2, r2) := r2Put st1 d p s
    r1 = .inserted ∧ r2 = .present ∧ st2 = st1 ∧ r2Get st1 d = .hit p := by
  have hNotGt : ¬ s > maxArtifactBodyBytes := by omega
  simp [r2Put, r2Get, setSlot, hNotGt, hAbs]

/-- Repair loop soundness: putting verified bytes over an unverified object repairs it to `valid`. -/
theorem r2Put_repairs_unverified
    (st : CasState) (d pBad sBad pGood sGood : Nat)
    (hSize : sGood ≤ maxArtifactBodyBytes)
    (hUnv : st d = .unverified pBad sBad) :
    let (st1, r1) := r2Put st d pGood sGood
    r1 = .inserted ∧ r2Get st1 d = .hit pGood ∧ r2Has st1 d = .present := by
  have hNotGt : ¬ sGood > maxArtifactBodyBytes := by omega
  simp [r2Put, r2Get, r2Has, setSlot, hNotGt, hUnv]

/-- Reads never serve unverified or corrupt-shape bytes. -/
theorem r2Get_never_serves_unverified
    (st : CasState) (d p : Nat) :
    r2Get st d = .hit p ↔ ∃ s, st d = .valid p s := by
  unfold r2Get
  cases h : st d with
  | absent => simp
  | valid p' s' =>
    constructor
    · intro hEq
      cases hEq
      exact ⟨s', rfl⟩
    · rintro ⟨s, hEq⟩
      cases hEq
      rfl
  | unverified _ _ => simp
  | corruptShape => simp

/-- Presence probes agree exactly with readable verified hits. -/
theorem r2Has_iff_r2Get_hit (st : CasState) (d : Nat) :
    r2Has st d = .present ↔ ∃ p, r2Get st d = .hit p := by
  unfold r2Has r2Get
  cases st d with
  | absent => simp
  | valid p _ => exact ⟨fun _ => ⟨p, rfl⟩, fun _ => rfl⟩
  | unverified _ _ => simp
  | corruptShape => simp

/-- Cross-digest isolation: putting digest `d` never alters any distinct digest `d'`. -/
theorem r2Put_preserves_other_digests
    (st : CasState) (d d' p s : Nat) (hNe : d' ≠ d) :
    (r2Put st d p s).1 d' = st d' := by
  unfold r2Put
  split
  · rfl
  · cases st d <;> simp [setSlot, hNe]

/-- Cross-digest isolation at the HTTP protocol layer. -/
theorem protocolPut_preserves_other_digests
    (st : CasState) (d d' payload payloadDigest size : Nat)
    (hasContentRange isOctetStream : Bool) (hNe : d' ≠ d) :
    (protocolPut st d payload payloadDigest size hasContentRange isOctetStream).1 d' = st d' := by
  unfold protocolPut
  split
  · rfl
  · split
    · rfl
    · split
      · rfl
      · split
        · rfl
        · exact r2Put_preserves_other_digests st d d' payload size hNe

/-- Empty CAS is trivially well-formed. -/
theorem emptyState_wellFormed (digestOf : Nat → Nat) :
    CasWellFormed digestOf emptyState := by
  intro d p s h
  simp [emptyState] at h

/-- Protocol-layer CAS publication preserves content-address integrity across every slot. -/
theorem protocolPut_preserves_wellFormed
    (digestOf : Nat → Nat) (st : CasState)
    (d payload size : Nat) (hasContentRange isOctetStream : Bool)
    (hWf : CasWellFormed digestOf st) :
    CasWellFormed digestOf (protocolPut st d payload (digestOf payload) size hasContentRange isOctetStream).1 := by
  intro k p s hSlot
  by_cases hKd : k = d
  · subst hKd
    unfold protocolPut at hSlot
    split at hSlot
    · exact hWf k p s hSlot
    · split at hSlot
      · exact hWf k p s hSlot
      · split at hSlot
        · exact hWf k p s hSlot
        · split at hSlot
          · exact hWf k p s hSlot
          · rename_i _ _ hNotGt hDigest
            have hLe : size ≤ maxArtifactBodyBytes := by omega
            have hEq : digestOf payload = k := Classical.byContradiction hDigest
            unfold r2Put at hSlot
            simp only [hNotGt, ↓reduceIte] at hSlot
            cases hCur : st k with
            | absent =>
              simp only [hCur, setSlot, ↓reduceIte] at hSlot
              cases hSlot
              exact ⟨hEq, hLe⟩
            | valid pOld sOld =>
              simp only [hCur] at hSlot
              cases hSlot
              exact hWf k p s hCur
            | unverified _ _ =>
              simp only [hCur, setSlot, ↓reduceIte] at hSlot
              cases hSlot
              exact ⟨hEq, hLe⟩
            | corruptShape =>
              simp only [hCur] at hSlot
              cases hSlot
  · rw [protocolPut_preserves_other_digests st d k payload (digestOf payload) size hasContentRange isOctetStream hKd] at hSlot
    exact hWf k p s hSlot

/-- Content-address soundness on read: any byte payload served by `r2Get` hashes to its key. -/
theorem r2Get_sound_under_wellFormed
    (digestOf : Nat → Nat) (st : CasState) (d p : Nat)
    (hWf : CasWellFormed digestOf st)
    (hHit : r2Get st d = .hit p) :
    digestOf p = d := by
  rcases (r2Get_never_serves_unverified st d p).mp hHit with ⟨s, hSlot⟩
  exact (hWf d p s hSlot).1

/-- `findMissing` never invents a digest outside the requested set. -/
theorem findMissing_subset_of_requested
    (st : CasState) (req missing : List Nat)
    (hOk : findMissing st req = .ok missing) :
    ∀ d, d ∈ missing → d ∈ req := by
  induction req generalizing missing with
  | nil =>
    simp [findMissing] at hOk
    subst hOk
    intro d hIn
    cases hIn
  | cons head tail ih =>
    unfold findMissing at hOk
    cases hHas : r2Has st head with
    | storageError =>
      simp [hHas] at hOk
    | present =>
      simp [hHas] at hOk
      intro d hIn
      exact List.mem_cons_of_mem head (ih missing hOk d hIn)
    | absent =>
      simp [hHas] at hOk
      cases hRest : findMissing st tail with
      | storageError =>
        simp [hRest] at hOk
      | ok ms =>
        simp [hRest] at hOk
        subst hOk
        intro d hIn
        cases List.mem_cons.mp hIn with
        | inl hEq =>
          subst hEq
          exact List.mem_cons_self
        | inr hTail =>
          exact List.mem_cons_of_mem head (ih ms hRest d hTail)

/-- Soundness and completeness of `findMissing`: when no requested digest has a broken shape,
a digest is reported missing iff it was requested and `r2Has` reports `absent`. -/
theorem findMissing_sound_and_complete
    (st : CasState) (req missing : List Nat)
    (hOk : findMissing st req = .ok missing) :
    ∀ d, d ∈ missing ↔ d ∈ req ∧ r2Has st d = .absent := by
  induction req generalizing missing with
  | nil =>
    simp [findMissing] at hOk
    subst hOk
    intro d
    simp
  | cons head tail ih =>
    unfold findMissing at hOk
    cases hHas : r2Has st head with
    | storageError =>
      simp [hHas] at hOk
    | present =>
      simp [hHas] at hOk
      intro d
      rw [ih missing hOk d]
      constructor
      · rintro ⟨hTail, hAbs⟩
        exact ⟨List.mem_cons_of_mem head hTail, hAbs⟩
      · rintro ⟨hIn, hAbs⟩
        cases List.mem_cons.mp hIn with
        | inl hEq =>
          subst hEq
          rw [hHas] at hAbs
          cases hAbs
        | inr hTail =>
          exact ⟨hTail, hAbs⟩
    | absent =>
      simp [hHas] at hOk
      cases hRest : findMissing st tail with
      | storageError =>
        simp [hRest] at hOk
      | ok ms =>
        simp [hRest] at hOk
        subst hOk
        intro d
        rw [List.mem_cons, ih ms hRest d]
        constructor
        · intro h
          cases h with
          | inl hEq =>
            subst hEq
            exact ⟨List.mem_cons_self, hHas⟩
          | inr hTail =>
            exact ⟨List.mem_cons_of_mem head hTail.1, hTail.2⟩
        · rintro ⟨hIn, hAbs⟩
          cases List.mem_cons.mp hIn with
          | inl hEq => exact Or.inl hEq
          | inr hTail => exact Or.inr ⟨hTail, hAbs⟩

/-- After a successful `r2Put` of `d`, `d` is never reported missing by `findMissing`. -/
theorem findMissing_after_insert_excludes_digest
    (st : CasState) (d p s : Nat) (req missing : List Nat)
    (hSize : s ≤ maxArtifactBodyBytes)
    (hNotCorrupt : st d ≠ .corruptShape)
    (hOk : findMissing (r2Put st d p s).1 req = .ok missing) :
    d ∉ missing := by
  intro hIn
  have hAbs := ((findMissing_sound_and_complete (r2Put st d p s).1 req missing hOk d).mp hIn).2
  have hNotGt : ¬ s > maxArtifactBodyBytes := by omega
  unfold r2Put at hAbs
  simp only [hNotGt, ↓reduceIte] at hAbs
  cases hCur : st d with
  | absent => simp [hCur, r2Has, setSlot] at hAbs
  | valid _ _ => simp [hCur, r2Has] at hAbs
  | unverified _ _ => simp [hCur, r2Has, setSlot] at hAbs
  | corruptShape => exact hNotCorrupt hCur

-- ============================================================================
-- Executable Golden Trace Generator for Differential Oracle
-- ============================================================================

inductive CasAction where
  | put (d payload payloadDigest size : Nat) (hasContentRange isOctetStream : Bool)
  | get (d : Nat)
  | has (d : Nat)
  | findMissing (digests : List Nat)
  | seedUnverified (d payload size : Nat)
  | seedCorruptShape (d : Nat)
  deriving DecidableEq, Repr

def encodePutStatus : PutStatus → Nat
  | .inserted => 201
  | .present => 200
  | .badRequest => 400
  | .payloadTooLarge => 413
  | .unsupportedMedia => 415
  | .storageError => 503

def encodeGetOutcome : GetOutcome → Nat × Nat
  | .hit p => (200, p)
  | .miss => (404, 0)
  | .storageError => (503, 0)

def encodeHasOutcome : HasOutcome → Nat
  | .present => 200
  | .absent => 404
  | .storageError => 503

/-- Encodes a `findMissing` bitmask over digest IDs 1..4 (bit `d-1` set iff `d` is missing). -/
def missingMask : List Nat → Nat
  | [] => 0
  | d :: rest =>
    let bit := if d ≥ 1 then Nat.shiftLeft 1 (d - 1) else 0
    Nat.lor bit (missingMask rest)

def runCasAction (st : CasState) : CasAction → CasState × List Nat
  | .put d payload payloadDigest size hasRange isOctet =>
    let (st', status) := protocolPut st d payload payloadDigest size hasRange isOctet
    (st', [1, encodePutStatus status, 0])
  | .get d =>
    let (code, payload) := encodeGetOutcome (r2Get st d)
    (st, [2, code, payload])
  | .has d =>
    (st, [3, encodeHasOutcome (r2Has st d), 0])
  | .findMissing ds =>
    match findMissing st ds with
    | .ok ms => (st, [4, 200, missingMask ms])
    | .storageError => (st, [4, 503, 0])
  | .seedUnverified d payload size =>
    (setSlot st d (.unverified payload size), [5, 0, 0])
  | .seedCorruptShape d =>
    (setSlot st d .corruptShape, [6, 0, 0])

def runCasTrace (actions : List CasAction) : List Nat :=
  let rec go (st : CasState) : List CasAction → List Nat
    | [] => []
    | a :: rest =>
      let (st', obs) := runCasAction st a
      obs ++ go st' rest
  go emptyState actions

/-- Golden differential trace exercising every CAS admission, immutability, repair,
broken-bucket refusal, `findMissing`, and cross-digest isolation path. -/
def casTrace : List CasAction := [
  -- 1. Empty store probes
  .get 1,
  .has 1,
  .findMissing [1, 2, 3],
  -- 2. Partial PUT (`Content-Range`) rejected with 400; nothing becomes visible
  .put 1 1 1 16 true true,
  .has 1,
  .get 1,
  -- 3. Wrong Content-Type rejected with 415
  .put 1 1 1 16 false false,
  .has 1,
  -- 4. Oversized body rejected with 413
  .put 1 1 1 (maxArtifactBodyBytes + 1) false true,
  .has 1,
  -- 5. Digest mismatch rejected with 400 (payload 2 claimed as digest 1)
  .put 1 2 2 16 false true,
  .has 1,
  -- 6. Valid first insert of digest 1 (payload 1) -> 201
  .put 1 1 1 16 false true,
  .has 1,
  .get 1,
  .findMissing [1, 2, 3],
  -- 7. Duplicate insert of digest 1 -> 200 (present), never overwrites
  .put 1 1 1 16 false true,
  .get 1,
  -- 8. Unverified/checksumless object at digest 2 reads as absent (404) & missing,
  --    then is deterministically repaired by valid PUT (201) and reads back as payload 2
  .seedUnverified 2 99 8,
  .has 2,
  .get 2,
  .findMissing [1, 2, 3],
  .put 2 2 2 20 false true,
  .has 2,
  .get 2,
  .findMissing [1, 2, 3],
  -- 9. Corrupt-shape (broken bucket) at digest 3: get/has/findMissing/put ALL refuse (503)
  --    without overwriting digest 3, while digests 1 & 2 remain unaffected (cross-key isolation)
  .seedCorruptShape 3,
  .has 3,
  .get 3,
  .findMissing [1, 3],
  .put 3 3 3 12 false true,
  .has 3,
  .get 1,
  .get 2,
  .findMissing [1, 2, 4]
]

def vectors : List Nat := runCasTrace casTrace

theorem r2_put_noninsert_preserves_state
    (st : CasState) (d payload size : Nat)
    (h : (r2Put st d payload size).2 ≠ .inserted) :
    (r2Put st d payload size).1 = st := by
  by_cases hSize : size > maxArtifactBodyBytes
  · simp only [r2Put, if_pos hSize]
  · simp only [r2Put, if_neg hSize] at h ⊢
    cases hSlot : st d <;> simp_all

end CasStore
