import { expect, it } from "vitest"
import { canRemove } from "../../src/worktree/Host.ts"
import fixture from "../fixtures/lifecycle.ts"

const indexes = [[], ["H a"], ["H a", "H b"], ["S a"], ["H a", "h b"], ["s a", "H b"]]

it("matches Lean on cleanup eligibility and stops reading Git evidence at the first refusal", () => {
  let cursor = 0
  for (const started of [false, true]) {
    for (const edits of [0, 1, 32]) {
      for (const ignoredFiles of [0, 1, 32]) {
        for (const revision of ["7", "8"]) {
          for (const entries of indexes) {
            for (const pending of [false, true]) {
              const reads: Array<string> = []
              const allowed = canRemove({
                started,
                edits,
                ignoredFiles,
                base: "7",
                get head() {
                  reads.push("head")
                  return revision
                },
                get index() {
                  reads.push("index")
                  return entries
                },
                get status() {
                  reads.push("status")
                  return pending ? "AD staged-only" : ""
                }
              })
              const decision = fixture.worktree[cursor++]!
              const context = JSON.stringify({ started, edits, ignoredFiles, revision, entries, pending })
              expect(allowed, context).toBe(decision === 4)
              expect(reads, context).toEqual(["head", "index", "status"].slice(0, decision))
            }
          }
        }
      }
    }
  }
  expect(cursor).toBe(fixture.worktree.length)
})
