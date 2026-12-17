import * as Arbitrary from "effect/Arbitrary"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { canRemove } from "../../src/worktree/Host.ts"
import { check } from "../replay/fuzz.ts"

const input = Arbitrary.array(
  Arbitrary.all({
    kind: Arbitrary.schema(Schema.Literals(["session", "head", "edit", "ignored", "stage", "skip", "assume"])),
    present: Arbitrary.schema(Schema.Boolean),
    path: Arbitrary.schema(Schema.Literals(["a", "S file", "h entry", "space here", "名前", "line\nbreak", "-"]))
  }),
  { minLength: 1, maxLength: 40 }
)

it("keeps each independent reason to preserve the view until its last outstanding change is undone", () =>
  check(input, 121717, (events) => {
    // The oracle is a set of outstanding reasons. The host sees counts,
    // porcelain and ls-files -v rows, including both flags on the same path.
    const blockers = new Set<string>()
    const paths = [...new Set(events.map(({ path }) => path))]
    const base = "a".repeat(40)
    const inspect = () => {
      const files = (kind: string) => paths.filter((path) => blockers.has(kind + path))
      const index = paths.map((path) => {
        const mark = blockers.has("skip:" + path) ? "S" : "H"
        return (blockers.has("assume:" + path) ? mark.toLowerCase() : mark) + " " + path
      })
      const result = canRemove({
        started: blockers.has("session"),
        edits: files("edit:").length,
        ignoredFiles: files("ignored:").length,
        base,
        head: blockers.has("head") ? "b".repeat(40) : base,
        index,
        status: files("stage:").map((file) => "AD " + file).join("\n")
      })
      expect(result, JSON.stringify([...blockers])).toBe(blockers.size === 0)
    }
    inspect()
    for (const { kind, present, path } of events) {
      const reason = kind === "session" || kind === "head" ? kind : kind + ":" + path
      if (present) blockers.add(reason)
      else blockers.delete(reason)
      inspect()
    }
    for (const reason of blockers) {
      blockers.delete(reason)
      inspect()
    }
  }))
