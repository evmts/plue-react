/** Real processes, real SIGKILL, real engine: the cases on which the arms differ. */
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { before, test } from "node:test"
import { bundleClient } from "../src/bundle.ts"
import { type Arm, type Boundary, type Provider, trials } from "../src/plan.ts"
import { runTrial } from "../src/trial.ts"

const scratch = mkdtempSync(join(process.env.PILOT_SCRATCH ?? tmpdir(), "crash-pilot-"))
let client: string
before(async () => {
  client = await bundleClient(scratch)
})

const crash = async (arm: Arm, boundary: Boundary, provider: Provider) => {
  const trial = trials.find((t) => t.boundary === boundary && t.provider === provider && t.landing === "late")!
  const outcome = await runTrial(arm, trial, scratch, client)
  assert.equal(outcome.invalid, "")
  assert.equal(outcome.conflict, false, JSON.stringify(outcome.decisions))
  return outcome
}

test("a write that lands during recovery: today's lookup repeats it, settledOnce adopts it", async () => {
  const [current, candidate] = await Promise.all([
    crash("current", "in-flight", "lookup"),
    crash("candidate", "in-flight", "lookup")
  ])
  assert.equal(current.effects, 2)
  assert.equal(candidate.effects, 1)
  assert.equal(candidate.recovered, true)
})

test("an opaque provider: a key it ignores does not stop the repeat, settledOnce stops both clients", async () => {
  const [baseline, candidate] = await Promise.all([
    crash("baseline", "applied-no-reply", "opaque"),
    crash("candidate", "applied-no-reply", "opaque")
  ])
  assert.equal(baseline.effects, 2)
  assert.equal(candidate.effects, 1)
  assert.equal(candidate.stopped, true)
})

test("a result the engine recorded is replayed without contacting an opaque provider", async () => {
  const outcome = await crash("candidate", "after-record", "opaque")
  assert.equal(outcome.recovered, true)
})
