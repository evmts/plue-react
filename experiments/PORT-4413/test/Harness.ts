/** Real stores over a real SQLite file or memory database. Nothing here is mocked. */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import * as DurableWriter from "@smthrs/database/DurableWriter"
import * as NodeDatabase from "@smthrs/database/node/NodeDatabase"
import * as PlanMigrations from "@smthrs/plan-store/Migrations"
import * as PlanStore from "@smthrs/plan-store/PlanStore"
import * as KeyMaterial from "@smthrs/plan/KeyMaterial"
import * as Plan from "@smthrs/plan/Plan"
import type * as PlanDiff from "@smthrs/plan/PlanDiff"
import type * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as SqlClient from "effect/sql/SqlClient"
import * as Migrations from "../src/Migrations.ts"
import * as PlanHistory from "../src/PlanHistory.ts"

/** The shipped store and the history over one database, not yet joined. */
export const layerAt = (filename: string) =>
  Layer.mergeAll(PlanStore.layer, PlanHistory.layer).pipe(
    Layer.provideMerge(Migrations.layer),
    Layer.provideMerge(PlanMigrations.layer),
    Layer.provideMerge(DurableWriter.layer()),
    Layer.provideMerge(NodeDatabase.layer({ filename })),
    Layer.provideMerge(NodeCrypto.layer)
  )

/** The shipped store wrapped so that recording a plan records its history. */
export const recordingAt = (filename: string) => PlanHistory.layerRecording.pipe(Layer.provideMerge(layerAt(filename)))

export type Services = Layer.Success<ReturnType<typeof layerAt>>

/** Two nodes a run, so a ten-node plan already spans several. */
export const shortRuns = Effect.provideService(PlanHistory.RunLength, { mean: 2, maximum: 5 })

const isolated = <A, E>(effect: Effect.Effect<A, E, Services>, layer: Layer.Layer<Services>) =>
  Effect.runPromise(effect.pipe(Effect.provide(layer), shortRuns, Effect.scoped))

export const withHistory = <A, E>(effect: Effect.Effect<A, E, Services>) =>
  isolated(effect, Layer.orDie(layerAt(":memory:")))

export const withRecording = <A, E>(effect: Effect.Effect<A, E, Services>) =>
  isolated(effect, Layer.orDie(recordingAt(":memory:")))

export const withCrypto = <A, E>(effect: Effect.Effect<A, E, Digest.Digest>) =>
  Effect.runPromise(Effect.provide(effect, NodeCrypto.layer))

export interface Step {
  readonly id: string
  readonly body?: unknown
  readonly inputs?: ReadonlyArray<KeyMaterial.InputRef>
  readonly after?: ReadonlyArray<string>
  readonly from?: ReadonlyArray<string>
  readonly writes?: ReadonlyArray<string>
  readonly reads?: ReadonlyArray<string>
  readonly priority?: number
  readonly layers?: ReadonlyArray<string>
  readonly tier?: "sealed" | "compensable"
  readonly conflict?: Plan.PairStrategy
}

/** A step body holding a function as the compiler identifies one declared without captures. */
export const uncaptured = (source: string, planned: string) => ({
  _tag: "AndThen",
  continuation: {
    _tag: "FunctionIdentity",
    algorithm: "sha256-source-ephemeral/v4",
    digest: `${source}/${planned}`,
    resumeDigest: source
  }
})

export const draft = (step: Step): Plan.NodeDraft => ({
  id: step.id,
  material: {
    version: KeyMaterial.version,
    kind: step.tier ?? "sealed",
    body: step.body ?? { action: step.id },
    inputs: [
      ...(step.inputs ?? []),
      ...(step.from ?? []).map((from) => ({ _tag: "Ref" as const, from, path: ["out"] })),
      ...(step.after ?? []).map((from) => ({ _tag: "Pending" as const, from }))
    ],
    layers: step.layers ?? [],
    capabilities: []
  },
  effects: { reads: step.reads ?? [], writes: step.writes ?? [], boundaryMode: "hard" },
  ...(step.priority === undefined ? {} : { priority: step.priority }),
  ...(step.conflict === undefined ? {} : { conflictStrategy: step.conflict })
})

export const compile = (planId: string, steps: ReadonlyArray<Step>, flow = "example/Build") =>
  Plan.compile({ planId, flow, nodes: steps.map(draft) })

/** Records plans in order and returns their receipts. */
export const recordAll = (plans: ReadonlyArray<Plan.Plan>) =>
  Effect.gen(function*() {
    const history = yield* PlanHistory.PlanHistory
    return yield* Effect.forEach(plans, (plan, index) =>
      Effect.map(history.record(plan, index), ({ version }) => version.receipt))
  })

/** A comparison in `PlanDiff`'s shape. */
export const asPlanDiff = (comparison: PlanHistory.Comparison, next: Plan.Plan): PlanDiff.PlanDiff => {
  const rekeyed = new Map([...comparison.edited, ...comparison.cascaded, ...comparison.reissued].map((step) => [step.id, step]))
  const added = new Set(comparison.added)
  return {
    added: comparison.added,
    removed: comparison.removed,
    rekeyed: next.nodes.flatMap((node) => {
      const step = rekeyed.get(node.id)
      return step === undefined ? [] : [{ id: step.id, from: step.from, to: step.to, changed: step.changed ?? [] }]
    }),
    unchanged: next.nodes.filter((node) => !rekeyed.has(node.id) && !added.has(node.id)).map((node) => node.id)
  }
}

export const isQuiet = (comparison: PlanHistory.Comparison): boolean =>
  !comparison.reordered &&
  [
    comparison.added,
    comparison.removed,
    comparison.edited,
    comparison.cascaded,
    comparison.reissued,
    comparison.adjusted,
    comparison.moved
  ].every((entries) => entries.length === 0)

/** Runs raw SQL past the append-only triggers, as a hand edit of the file would. */
export const tamper = (statement: string, values: ReadonlyArray<unknown> = []) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const triggers = yield* sql<{ name: string; sql: string }>`
      SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'flows_plan%'
    `
    for (const trigger of triggers) yield* sql.unsafe(`DROP TRIGGER ${trigger.name}`)
    yield* sql.unsafe(statement, values)
    for (const trigger of triggers) yield* sql.unsafe(trigger.sql)
  })

export const versionOf = (planId: string, generation?: number) =>
  Effect.gen(function*() {
    const history = yield* PlanHistory.PlanHistory
    return Option.getOrThrow(yield* history.find({ planId, ...(generation === undefined ? {} : { generation }) }))
  })
