/** Checks on the checks: trouble that must show up in the numbers, or the numbers mean nothing. */
import assert from "node:assert/strict"
import { it } from "node:test"
import { held } from "../bench/Programs.ts"
import { trial, waits } from "../bench/Trial.ts"
import { programs } from "../cells/programs.js"

it("an agent that repeats every failed call sends twice, and the judge counts it", async () => {
  const result = await trial("careless", { faults: [{ service: "telegram", at: 1, kind: "lost-reply" }, { service: "jira-software", at: 2, kind: "error-after" }] })
  assert.equal(result.repeated, 2)
  assert.equal(result.wrongClaim, true)
})

it("a search slower than we wait for makes a second ticket, and the judge counts it", async () => {
  const trouble = { faults: [{ service: "jira-software", at: 1, kind: "lost-reply" as const }], searchLagMs: 1_500 }
  const result = await trial("change set", trouble)
  assert.equal(result.repeated, 1)
  assert.equal(result.wrongClaim, true)
  const patient = await trial("change set", trouble, { waits: { ...waits, searchMs: 2_000 } })
  assert.equal(patient.repeated, 0)
  assert.equal(patient.end, "all done")
})

it("two different programs do not compare as the same", async () => {
  const run = (name: string) => trial("original", {}, { program: programs.find((item) => item.name === name)!.program })
  const [a, b, c] = [await run("messages only"), await run("messages only"), await run("reply to its own message")]
  assert.equal(held(a.world), held(b.world))
  assert.notEqual(held(a.world), held(c.world))
})

it("the original package stops at a lost answer and leaves the rest to the person", async () => {
  const result = await trial("original", { faults: [{ service: "jira-software", at: 3, kind: "lost-reply" }] })
  assert.equal(result.end, "half done")
  assert.equal(result.toCheck, 1)
  assert.equal(result.repeated, 0)
  assert.equal(result.world.issues.size, 3)
})

it("the original engine will not repeat a write it cannot recognise after a kill", async () => {
  const result = await trial("original", { killAfter: 2 })
  assert.equal(result.repeated, 0)
  assert.equal(result.end, "half done")
  assert.equal(result.toCheck, 1)
  assert.match("calls" in result.report ? result.report.calls[0]!.message : "", /idempotency_key/)
})

it("the improved package is exact too, and still asks nine times", async () => {
  const result = await trial("improved", { faults: [{ service: "jira-software", at: 3, kind: "lost-reply" }, { service: "twilio", at: 1, kind: "lost-reply" }] })
  assert.equal(result.end, "all done")
  assert.equal(result.repeated, 0)
  assert.equal(result.toCheck, 0)
  assert.equal(result.asked, 9)
  assert.equal(result.outBeforeShown, 8)
})
