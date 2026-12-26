import { Baseline, CaseExecutor, Gate, Regression, Runner } from "@smthrs/evals"
import { Effect } from "effect"
import assert from "node:assert/strict"
import { test } from "node:test"
import * as Methods from "../bench/methods.ts"
import * as World from "../bench/World.ts"
import { Random } from "../src/Random.ts"

const at = "2026-01-01T00:00:00.000Z"

const original = (world: World.World, side: World.Side, seed: string, trials: number) => {
  const used = World.meter()
  return Effect.runPromise(
    World.suite(world, seed, used).pipe(
      Effect.flatMap((suite) => Runner.run(suite, { runId: seed, at, trials })),
      Effect.provideService(CaseExecutor.CaseExecutor, World.executor(world, side, seed, used))
    )
  )
}

const shape = (run: Runner.RunResult) =>
  run.cases.map((item) => item.observations.map((seen) => seen.kind === "score" ? seen.score : seen.kind))

const worlds = [
  World.withDrop(World.graded(60), -0.05),
  World.binary(60),
  World.graded(60, { name: "failing", judgeFailure: 0.1, unusableBelow: 0.4 })
]

for (const world of worlds) {
  test(`the benchmark's shortcut scores exactly as the original runner does: ${world.name}`, async () => {
    for (const side of ["baseline", "candidate"] as const) {
      const real = await original(world, side, "stack", 2)
      const quick = Methods.batch(world, side, new Random(`stack/${side}`), 2, new Random("stack/judge"))
      assert.deepEqual(shape(quick), shape(real))
    }
  })
}

test("the original gate gives the same exit code for both", async () => {
  const world = World.withDrop(World.graded(60), -0.05)
  const real = [await original(world, "baseline", "gate", 1), await original(world, "candidate", "gate", 1)] as const
  const quick = (["baseline", "candidate"] as const).map((side) =>
    Methods.batch(world, side, new Random(`gate/${side}`), 1, new Random("gate/judge"))
  )
  const verdict = await Effect.runPromise(Effect.gen(function*() {
    const report = yield* Regression.compare(yield* Baseline.fromRun(real[0]), real[1])
    return Gate.ciGrade(yield* Gate.check(report))
  }))
  assert.equal(verdict.exitCode, Methods.today(quick[0]!, quick[1]!, "command"))
  assert.equal(verdict.exitCode, 1)
})

test("the true difference is computed correctly", () => {
  for (const world of [World.graded(40), World.binary(40), World.graded(40, { runNoise: 0.24, judgeNoise: 0.3 })]) {
    const dropped = World.withDrop(world, -0.1)
    assert.ok(Math.abs(World.difference(dropped) + 0.1) < 1e-4)
    const random = new Random("difference")
    let sum = 0
    const rounds = 4000
    for (let round = 0; round < rounds; round++) {
      for (let index = 0; index < dropped.cases.length; index++) {
        for (const side of ["candidate", "baseline"] as const) {
          const score = World.scoreOf(World.judge(dropped, World.quality(dropped, side, index, random), random)!)
          sum += side === "candidate" ? score : -score
        }
      }
    }
    const measured = sum / rounds / dropped.cases.length
    assert.ok(Math.abs(measured + 0.1) < 0.004, `measured ${measured}`)
  }
})
