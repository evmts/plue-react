/** Drives the planned scenarios through the flow and the cache baseline on one real durable engine. */
import { Action, Interpreter } from "@smthrs/flow"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as References from "effect/References"
import { join } from "node:path"
import { Baseline, baselineLayers, engine, reads, type Variant, variants } from "./baseline.ts"
import { audit, handlers, Run, stale } from "./flow.ts"
import { changed, newId, oldId, type Scenario, seedRecords, topic } from "./protocol.ts"
import { type Standing, write } from "./store.ts"

export interface Outcome {
  readonly run: string
  readonly phase: Scenario["phase"]
  readonly change: string
  readonly affected: boolean
  readonly readDecision: string
  /** Whether the flow wrote its artifact. */
  readonly acted: boolean
  readonly atAct: Standing
  readonly atAudit: Standing | null
  /** Flagged before acting, or by the audit afterwards. */
  readonly flagged: boolean
  readonly baselineFlagged: Readonly<Record<Variant, boolean>>
}

const quiet = Effect.provideService(References.MinimumLogLevel, "Error")

/** `root` must be new: records, artifacts and the engine's database are written there. */
export const runScenarios = (root: string, scenarios: ReadonlyArray<Scenario>): Promise<ReadonlyArray<Outcome>> => {
  const byRun = new Map(scenarios.map((scenario) => [scenario.run, scenario]))
  const relative = (run: string) => `decisions/${run}`
  const decisions = (run: string) => join(root, relative(run))
  const artifacts = join(root, "artifacts")
  const apply = (scenario: Scenario) => {
    for (const record of changed(scenario.change)) write(decisions(scenario.run), record)
  }
  const executed = new Set<string>()
  // What the reading step read, known here only to declare the baseline's read set.
  const readBy = (scenario: Scenario) => scenario.phase === "before" && !scenario.pinned ? newId : oldId
  let probes = 0
  const probe = (scenario: Scenario) =>
    Effect.gen(function*() {
      executed.clear()
      for (const variant of variants) {
        yield* Baseline.execute({
          run: scenario.run,
          variant,
          reads: reads(root, relative(scenario.run), readBy(scenario), variant)
        }, { executionId: `probe-${probes++}` })
      }
      return new Set(executed)
    }).pipe(Effect.orDie)

  const stack = Layer.mergeAll(
    ...handlers({
      decisions,
      artifacts,
      work: (run, text) =>
        Effect.sync(() => {
          const scenario = byRun.get(run)!
          if (scenario.phase === "during") apply(scenario)
          return `synthetic result of: ${text}`
        })
    }),
    Interpreter.layer(Run),
    ...baselineLayers((_, variant) => executed.add(variant))
  ).pipe(
    Layer.provideMerge(Action.layerImplementations),
    Layer.provideMerge(engine(join(root, "engine.db")))
  )

  const program = Effect.gen(function*() {
    const outcomes: Array<Outcome> = []
    for (const scenario of scenarios) {
      for (const record of seedRecords()) write(decisions(scenario.run), record)
      if (scenario.phase === "before") apply(scenario)
      // The cache row the reading step would leave: recorded over the store as it is now.
      const seeded = yield* probe(scenario)
      if (seeded.size !== variants.length) return yield* Effect.die(new Error(`${scenario.run}: stale baseline row`))
      const result = yield* Run.execute(
        { run: scenario.run, topic, pinned: scenario.pinned ? oldId : null },
        { executionId: scenario.run }
      ).pipe(Effect.orDie)
      if (scenario.phase === "after") apply(scenario)
      // One late probe gives the baseline every change, whenever it landed.
      const moved = yield* probe(scenario)
      const audited = audit({ artifacts, decisions }).find(({ run }) => run === scenario.run)
      outcomes.push({
        run: scenario.run,
        phase: scenario.phase,
        change: scenario.change.kind === "supersede" ? `supersede (${scenario.change.link})` : scenario.change.kind,
        affected: scenario.affected,
        readDecision: result.receipt!.decisionId,
        acted: result.acted,
        atAct: result.standing!,
        atAudit: audited?.standing ?? null,
        flagged: !result.acted || (audited !== undefined && stale(audited.standing)),
        baselineFlagged: {
          undeclared: moved.has("undeclared"),
          record: moved.has("record"),
          directory: moved.has("directory")
        }
      })
    }
    return outcomes
  })
  return Effect.runPromise(Effect.scoped(program.pipe(Effect.provide(stack))).pipe(quiet))
}

export interface Pair {
  readonly withMs: number
  readonly withoutMs: number
}

/** Times the flow with and without receipts, in alternating order, on separate engines. */
export const runOverhead = (root: string, workMs: number, pairs: number): Promise<ReadonlyArray<Pair>> => {
  const decisions = join(root, "decisions")
  for (const record of seedRecords()) write(decisions, record)
  const arm = (receipts: boolean) => {
    const name = receipts ? "with" : "without"
    const stack = Layer.mergeAll(
      ...handlers({
        decisions: () => decisions,
        artifacts: join(root, `artifacts-${name}`),
        work: (_, text) => Effect.as(Effect.sleep(workMs), text),
        receipts
      }),
      Interpreter.layer(Run)
    ).pipe(
      Layer.provideMerge(Action.layerImplementations),
      Layer.provideMerge(engine(join(root, `${name}.db`)))
    )
    return Effect.gen(function*() {
      const context = yield* Layer.build(stack)
      return (index: number) =>
        Effect.gen(function*() {
          const started = performance.now()
          yield* Run.execute({ run: `run-${index}`, topic, pinned: null }, { executionId: `run-${index}` })
          return performance.now() - started
        }).pipe(Effect.provide(context), Effect.orDie)
    })
  }
  const program = Effect.gen(function*() {
    const on = yield* arm(true)
    const off = yield* arm(false)
    // Warm both arms; these are not reported.
    for (let index = 0; index < 5; index++) {
      yield* on(-1 - index)
      yield* off(-1 - index)
    }
    const measured: Array<Pair> = []
    for (let index = 0; index < pairs; index++) {
      if (index % 2 === 0) {
        const withMs = yield* on(index)
        measured.push({ withMs, withoutMs: yield* off(index) })
      } else {
        const withoutMs = yield* off(index)
        measured.push({ withMs: yield* on(index), withoutMs })
      }
    }
    return measured
  })
  return Effect.runPromise(Effect.scoped(program).pipe(quiet))
}
