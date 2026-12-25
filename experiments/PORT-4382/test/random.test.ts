/** Random replies, on a machine that measures its commands: every arm must journal the same run. */
import assert from "node:assert/strict"
import { test } from "node:test"
import * as Random from "../lab/random.ts"
import * as Lab from "../lab/run.ts"
import * as Time from "../lab/time.ts"

const pace = { thinkMs: 200, tokensPerSecond: 60 }
const runs = Number(process.env.RUNS ?? 25)
const from = Number(process.env.SEED ?? 1)

const drive = (arm: Lab.Arm, seed: number, runahead: Lab.Plan["runahead"] = {}) => {
  const { machine, replies } = Random.scenario(seed)
  const time = Time.virtual()
  return Lab.run({
    arm,
    machine: machine(time),
    replies,
    pace,
    time,
    remoteTree: true,
    policy: { exclusiveTree: true, measuresTree: (input) => !Object.hasOwn(input as object, "cwd") },
    runahead
  })
}

test(`${runs} random runs settle the same calls with the same answers`, async () => {
  const total = { started: 0, claimed: 0, invalidated: 0, unused: 0, diverged: 0, calls: 0 }
  for (let seed = from; seed < from + runs; seed++) {
    const plain = await drive("original", seed)
    for (const [arm, by] of [["overlap", undefined], ["runahead", "text"], ["runahead", "realm"]] as const) {
      const other = await drive(arm, seed, { by })
      assert.deepEqual(other.calls, plain.calls, `seed ${seed}, ${arm} by ${by}`)
      assert.deepEqual(other.requests, plain.requests, `seed ${seed}, ${arm}`)
      assert.equal(String(other.failure), String(plain.failure), `seed ${seed}, ${arm}`)
      if (by === "realm") {
        assert.equal(other.report.lost, undefined, `seed ${seed}`)
        for (const key of ["started", "claimed", "invalidated", "unused", "diverged"] as const) {
          total[key] += other.report[key] ?? 0
        }
      }
    }
    total.calls += plain.calls.length
  }
  console.log(JSON.stringify(total))
  assert.equal(total.diverged, 0)
  assert.ok(total.claimed > 0 && total.invalidated > 0 && total.unused > 0, "every path must have been taken")
})

test("the same comparison catches a runahead that skips its checks", async () => {
  let different = 0
  for (let seed = from; seed < from + runs; seed++) {
    const plain = await drive("original", seed)
    const other = await drive("runahead", seed, { unsafelyTrustEverything: true })
    if (JSON.stringify(plain.calls) !== JSON.stringify(other.calls)) different++
  }
  console.log(`${different} of ${runs} unchecked runs differ`)
  assert.ok(different > 0)
})
