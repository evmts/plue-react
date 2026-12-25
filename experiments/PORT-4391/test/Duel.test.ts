import { CaseExecutor, Runner, Suite } from "@smthrs/evals"
import * as Binding from "@smthrs/scorers/Binding"
import * as ScoreGate from "@smthrs/scorers/ScoreGate"
import * as Scorer from "@smthrs/scorers/Scorer"
import type { ScorerError } from "@smthrs/scorers/ScorerError"
import type * as ScoreStore from "@smthrs/scorers/ScoreStore"
import { Deferred, Effect, Fiber } from "effect"
import assert from "node:assert/strict"
import { test } from "node:test"
import * as Store from "../bench/store.ts"
import * as World from "../bench/World.ts"
import * as Duel from "../src/Duel.ts"

const target = { name: "test/agent" }
const cases = Array.from({ length: 30 }, (_, index) => ({ name: `case-${index}`, input: index }))

/** Scores an output `{ score }` as itself. */
const plain = Scorer.make({
  id: "port-4391/plain",
  version: "1",
  score: ({ output }) => Effect.succeed({ score: (output as { readonly score: number }).score })
})

const suiteOf = (scorer: Scorer.Scorer<unknown> = plain, extra: Partial<Suite.Suite> = {}) =>
  Effect.runSync(Suite.make({
    name: "duel",
    cases,
    bindings: [Binding.make({ scorer, appliesTo: target })],
    concurrency: 4,
    ...extra
  }))

const agent = (score: (index: number) => number, wait: (index: number) => number = () => 0) =>
  CaseExecutor.make((suiteCase) =>
    Effect.gen(function*() {
      const index = suiteCase.input as number
      if (wait(index) > 0) yield* Effect.sleep(wait(index))
      return { output: { score: score(index) }, stepKey: suiteCase.name, latencyMs: 1, target }
    })
  )

const good = (index: number): number => 0.6 + (index % 5) * 0.08
const mixed = (index: number): number => good(index) - (index % 3 === 0 ? 0.35 : 0)
const old = { version: "old", executor: agent(good) }

const play = (
  options: Partial<Duel.Options> & Pick<Duel.Options, "candidate">,
  filename = Store.fresh(),
  suite = suiteOf()
): Promise<Duel.Outcome> =>
  Effect.runPromise(
    Duel.run(suite, { baseline: old, margin: 0.05, maxDraws: 2000, ...options }).pipe(
      Effect.provide(Store.layer(filename))
    )
  )

const exitCode = (outcome: Duel.Outcome): number => ScoreGate.grade(outcome.verdict).exitCode

test("an equal agent passes and a worse one fails, with the original exit codes", async () => {
  const equal = await play({ candidate: { version: "equal", executor: agent(good) } })
  assert.deepEqual([equal.decision, exitCode(equal)], ["pass", 0])
  const worse = await play({ candidate: { version: "worse", executor: agent(mixed) } })
  assert.deepEqual([worse.decision, exitCode(worse)], ["fail", 1])
  assert.ok(worse.high < 0)
  assert.match(ScoreGate.grade(worse.verdict).summary, /worse than the baseline: -0\.\d+, between/u)
})

test("a judge like a real one decides the same way", async () => {
  const world = World.graded(40)
  for (const [drop, expected] of [[0, "pass"], [-0.15, "fail"]] as const) {
    const set = World.withDrop(world, drop)
    const used = World.meter()
    const suite = await Effect.runPromise(World.suite(set, "judge", used, 4))
    const outcome = await play({
      baseline: { version: "old", executor: World.executor(set, "baseline", "judge", used) },
      candidate: { version: "new", executor: World.executor(set, "candidate", "judge", used) },
      concurrency: 1
    }, Store.fresh(), suite)
    assert.equal(outcome.decision, expected)
    assert.deepEqual(outcome.spent, { executions: used.executions, scores: used.scores })
  }
})

test("slow bad answers do not change the result", async () => {
  // Bad answers take 6 ms and good ones none, so they finish out of order.
  const quick = await play({ candidate: { version: "new", executor: agent(mixed) }, concurrency: 1 })
  const slow = await play({
    candidate: { version: "new", executor: agent(mixed, (index) => index % 3 === 0 ? 6 : 0) },
    concurrency: 16
  })
  const { spent: _quick, ...left } = quick
  const { spent: _slow, ...right } = slow
  assert.deepEqual(right, left)
})

test("a crash loses only what was in flight, and a finished duel is free to ask again", async () => {
  const candidate = { version: "new", executor: agent(mixed) }
  const whole = await play({ candidate })
  const filename = Store.fresh()
  await Effect.runPromise(
    Effect.gen(function*() {
      // The twelfth agent run hangs, and the process stops there.
      const hung = yield* Deferred.make<void>()
      let runs = 0
      const hanging = CaseExecutor.make((suiteCase) =>
        ++runs < 12
          ? candidate.executor.run(suiteCase)
          : Effect.andThen(Deferred.succeed(hung, undefined), Effect.never)
      )
      const fiber = yield* Effect.forkChild(
        Duel.run(suiteOf(), {
          baseline: old,
          candidate: { version: "new", executor: hanging },
          margin: 0.05,
          maxDraws: 2000,
          concurrency: 2
        })
      )
      yield* Deferred.await(hung)
      yield* Fiber.interrupt(fiber)
    }).pipe(Effect.provide(Store.layer(filename)))
  )
  const resumed = await play({ candidate }, filename)
  assert.ok(resumed.resumed >= 9 && resumed.resumed <= 11, `resumed ${resumed.resumed}`)
  assert.deepEqual([resumed.decision, resumed.draws, resumed.estimate], [whole.decision, whole.draws, whole.estimate])
  const again = await play({ candidate }, filename)
  assert.deepEqual(again.spent, { executions: 0, scores: 0 })
  assert.deepEqual([again.decision, again.draws], [whole.decision, whole.draws])
})

test("running out of draws is undecided, and a larger limit continues the same evidence", async () => {
  const candidate = { version: "new", executor: agent(good) }
  const filename = Store.fresh()
  const short = await play({ candidate, maxDraws: 20 }, filename)
  assert.deepEqual([short.decision, short.draws, exitCode(short)], [undefined, 20, 5])
  const long = await play({ candidate }, filename)
  assert.deepEqual([long.decision, long.resumed], ["pass", 20])
  assert.deepEqual((await play({ candidate })).draws, long.draws)
})

test("a new version starts with no evidence", async () => {
  const filename = Store.fresh()
  await play({ candidate: { version: "one", executor: agent(good) } }, filename)
  const other = await play({ candidate: { version: "two", executor: agent(mixed) } }, filename)
  assert.deepEqual([other.decision, other.resumed], ["fail", 0])
})

test("failed agents and failed scorers count at their worst instead of disappearing", async () => {
  const crashing = CaseExecutor.make((suiteCase) =>
    (suiteCase.input as number) % 2 === 0 ? Effect.die(new Error("crashed")) : agent(good).run(suiteCase)
  )
  const crashed = await play({ candidate: { version: "crashing", executor: crashing }, maxDraws: 300 })
  assert.equal(crashed.decision, undefined)
  assert.ok(crashed.missing > 100 && crashed.low < -0.2 && crashed.high > 0)

  const silent = Scorer.make({
    id: "port-4391/silent",
    version: "1",
    score: () => Effect.fail("unreachable")
  })
  const candidate = { version: "new", executor: agent(good) }
  const unscored = await play({ candidate, maxDraws: 50 }, Store.fresh(), suiteOf(silent))
  assert.deepEqual([unscored.decision, unscored.missing], [undefined, 50])
})

test("equal outputs are scored only when asked", async () => {
  const candidate = { version: "new", executor: agent((index) => good(index) + (index % 10 === 0 ? 0.1 : 0)) }
  const all = await play({ candidate })
  const skipping = await play({ candidate, skipIdentical: true })
  assert.equal(all.spent.scores, all.spent.executions)
  assert.ok(skipping.spent.scores < skipping.spent.executions / 4)
  assert.deepEqual([skipping.decision, skipping.draws, skipping.estimate], [all.decision, all.draws, all.estimate])
})

test("the scorer reads the same input as under the original runner", async () => {
  const watch = () => {
    const seen = new Map<number, unknown>()
    const scorer = Scorer.make({
      id: "port-4391/watch",
      version: "1",
      score: (input) => Effect.sync(() => ({ score: Number(seen.set(input.input as number, input).size > 0) }))
    })
    const suite = suiteOf(scorer, {
      cases: cases.map((item, index) => index % 2 === 0 ? { ...item, expected: null } : item),
      bindings: [Binding.make({ scorer, appliesTo: target, groundTruth: "shared", context: { note: 1 } })]
    })
    return { seen, suite }
  }
  const runner = watch()
  await Effect.runPromise(
    Runner.run(runner.suite, { runId: "watch", at: "2026-01-01T00:00:00.000Z" }).pipe(
      Effect.provideService(CaseExecutor.CaseExecutor, agent(good))
    )
  )
  const duel = watch()
  await play({ candidate: { version: "new", executor: agent(good) } }, Store.fresh(), duel.suite)
  assert.ok(duel.seen.size > 20)
  for (const [index, input] of duel.seen) assert.deepEqual(input, runner.seen.get(index))
})

test("a comparison that cannot mean anything is refused", async () => {
  const candidate = { version: "new", executor: agent(good) }
  const refusal = (effect: Effect.Effect<unknown, ScorerError, ScoreStore.ScoreStore>) =>
    Effect.runPromise(Effect.flip(effect).pipe(
      Effect.map((error) => error.code),
      Effect.provide(Store.layer(Store.fresh()))
    ))
  const options = { baseline: old, candidate, margin: 0.05, maxDraws: 10 }
  const binding = Binding.make({ scorer: plain, appliesTo: target })
  for (
    const effect of [
      Duel.run(suiteOf(), { ...options, candidate: { ...candidate, version: "old" } }),
      Duel.run(suiteOf(), { ...options, margin: 0 }),
      Duel.run(suiteOf(), { ...options, maxDraws: 0 }),
      Duel.run(suiteOf(), { ...options, concurrency: 1.5 }),
      Duel.run(suiteOf(plain, { bindings: [] }), options),
      Duel.run(suiteOf(plain, { bindings: [binding, binding] }), options),
      Duel.run(suiteOf(plain, { bindings: [{ ...binding, sampling: "none" }] }), options)
    ]
  ) assert.equal(await refusal(effect), "invalid_request")
})
