import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { Inventory } from "../../src/index.ts"

it("accepts version one inventories and lets a consumer read optional exclusion reasons", () => {
  const decode = Schema.decodeUnknownSync(Inventory.Inventory)
  const original: Inventory.Inventory = {
    version: 1,
    repository: "fixture",
    commit: "abc",
    jobs: [],
    toolchains: []
  }
  expect(decode(original)).toEqual(original)
  expect(Inventory.withStaticExclusions(original).staticExclusions).toBeUndefined()

  const reasons: ReadonlyArray<Inventory.NotReplayed> = [{
    job: "pr.yml:check",
    reasons: [{ feature: "needs", detail: "missing prerequisite" }]
  }]
  const annotated: Inventory.Inventory = { ...original, staticExclusions: reasons }
  expect(decode(JSON.parse(JSON.stringify(annotated))).staticExclusions).toEqual(reasons)
  expect(() => decode({ ...original, staticExclusions: ["blocked"] })).toThrow()
})
