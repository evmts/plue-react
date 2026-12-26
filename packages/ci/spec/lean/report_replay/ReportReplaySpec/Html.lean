/-
Reference specification of what keeps a repository's text from being read as markup or as terminal control:
`escape` of `packages/ci/src/report/Html.vibe` and `clean` of `packages/ci/src/report/Text.vibe`.
-/
import ReportReplaySpec.Format

namespace ReportReplaySpec

/-- The entity `Html.escape` writes for a code unit, or the unit itself. -/
def escapeUnit (c : Nat) : Str :=
  if c = 38 then u!"&amp;"
  else if c = 60 then u!"&lt;"
  else if c = 62 then u!"&gt;"
  else if c = 34 then u!"&quot;"
  else if c = 39 then u!"&#39;"
  else [c]

/-- `Html.escape`: `&`, `<`, `>`, `"` and `'` as entities, every other code unit as it is. -/
def escape (s : Str) : Str := s.flatMap escapeUnit

/-- What may follow an `&` in escaped text: the rest of one of the five entities. -/
def entityTails : List Str := [u!"amp;", u!"lt;", u!"gt;", u!"quot;", u!"#39;"]

/-- The text starts with the rest of an entity. -/
def startsEntity (s : Str) : Bool := entityTails.any fun tail => tail.isPrefixOf s

/-- A code unit HTML reads as markup, or as the end of an attribute's value. -/
def isMarkup (c : Nat) : Bool := c == 60 || c == 62 || c == 34 || c == 39

/-- Text that is safe as HTML text and as an attribute's value: no markup unit, and every `&` starts an entity. -/
def wellEscaped : Str → Bool
  | [] => true
  | c :: rest => (if c = 38 then startsEntity rest else !isMarkup c) && wellEscaped rest

/-- A code unit of the Unicode category `Cc`: C0, DEL and C1. -/
def isControl (c : Nat) : Bool := c ≤ 31 || (127 ≤ c && c ≤ 159)

/-- `Text.clean`: every control character as U+FFFD, so a label cannot move a terminal's cursor. -/
def clean (s : Str) : Str := s.map fun c => if isControl c then 0xFFFD else c

theorem clean_escape (s : Str) : clean (escape s) = escape (clean s) := by
  have unit (c : Nat) : clean (escapeUnit c) =
      escapeUnit (if isControl c then 0xFFFD else c) := by
    by_cases h₁ : c = 38 <;> try (subst c; rfl)
    by_cases h₂ : c = 60 <;> try (subst c; rfl)
    by_cases h₃ : c = 62 <;> try (subst c; rfl)
    by_cases h₄ : c = 34 <;> try (subst c; rfl)
    by_cases h₅ : c = 39 <;> try (subst c; rfl)
    by_cases h : isControl c <;> simp [clean, escapeUnit, h, h₁, h₂, h₃, h₄, h₅]
  induction s with
  | nil => rfl
  | cons c s ih =>
    change clean (escapeUnit c ++ escape s) = escapeUnit (if isControl c then 0xFFFD else c) ++ escape (clean s)
    rw [show clean (escapeUnit c ++ escape s) = clean (escapeUnit c) ++ clean (escape s) from by simp only [clean, List.map_append], unit, ih]

end ReportReplaySpec
