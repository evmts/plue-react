import assert from "node:assert/strict"
import { before, test } from "node:test"
import { compileRuntime } from "./build.mjs"
import { loadProgram } from "./test-program.mjs"
import { research } from "./site/research.mjs"
import { exportTypeScript } from "./site/codegen.mjs"
import { patternFlow } from "./site/patterns.mjs"
import { liveDefinition } from "./site/live.mjs"
import { catalog } from "./catalog-data.mjs"

const expected = {
  "meeting-commitments": /1 overdue · 1 unowned/,
  "support-assignment": /3 of 4 requests assigned/,
  "invoice-match": /Hold · INV-42/,
  "prospect-routing": /2 of 3 prospects have a proposed owner/,
  "forecast-risk": /At risk: 6900000 of 7800000/,
  "flake-quarantine": /Proposed 1 of 2/,
  "canary-health": /Blocked · a17c8f2/,
  "visual-regressions": /2 of 8 pixels changed/,
  "flake-repair": /Repair evidence complete/,
  "localized-screenshots": /Generated 3 screenshots/
}
let runtime
before(async () => {
  const bytes = (await compileRuntime(false)).outputFiles[0].contents
  runtime = await import("data:text/javascript;base64," + Buffer.from(bytes).toString("base64"))
  assert.deepEqual(research.map(item => item.id).sort(), Object.keys(expected).sort())
})

for (const { id, name, sample } of research) {
  test(name + " · standalone TypeScript matches Play, rejects invalid data and respects cancellation", async () => {
    const cards = catalog.sections.flatMap(section => section.items).filter(item => item.name === name)
    assert.equal(cards.length, 1)
    const draft = patternFlow(cards[0])
    assert.equal(liveDefinition(draft).id, id)
    const source = exportTypeScript(draft)
    assert.doesNotMatch(source, /from ["']\./)
    const { run } = await loadProgram(source)
    const first = await run(sample)
    const replay = await runtime.runCatalog(id, sample)
    assert.match(first.result, expected[id])
    assert.equal(replay.result, first.result)
    assert.ok(first.executionId && replay.executionId && first.executionId !== replay.executionId)
    for (const input of ["{}", "{", "null", "[]", sample.padEnd(7001)]) {
      await assert.rejects(run(input))
      await assert.rejects(runtime.runCatalog(id, input))
    }
    await assert.rejects(run(sample, AbortSignal.abort()), { name: "AbortError" })
    await assert.rejects(runtime.runCatalog(id, sample, AbortSignal.abort()), { name: "AbortError" })
    draft.steps[1].text += " Review with the team."
    assert.equal(liveDefinition(draft), undefined)
    assert.notEqual(exportTypeScript(draft), source)
  })
}
