/**
 * Replays suspended approvals through the real engine, SQL control runtime and
 * public `Control.approve`, reopening the database between park and resume.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { EngineStore, StepBoundary } from "@smthrs/engine-store"
import * as TestStores from "@smthrs/engine-store/test/TestStores"
import { Action, DurableDeferred, Flow, FlowRuntime, Interpreter } from "@smthrs/flow"
import * as Jj from "@smthrs/jj"
import { KeyMaterial, Plan } from "@smthrs/plan"
import { Effect, Layer, Option, Schedule, Schema } from "effect"
import { createHash } from "node:crypto"
import { Control } from "../../../src/Control.ts"
import * as ControlRuntime from "../../../src/ControlRuntime.ts"
import type { Envelope } from "../../../src/ControlSchema.ts"
import { controlPlane } from "../../DurableStack.ts"
import type { Case, Change } from "./corpus.ts"

/** What an approval pins, and how long it lasts. */
export interface Policy {
  readonly name: string
  readonly maximumHours: number
  readonly bind: (change: Change) => Effect.Effect<{ readonly digest: string; readonly envelope: Envelope }>
}

const emptyEnvelope: Envelope = { capabilities: [], flows: [], budget: {} }

/** Compiles the fields that execute into the plan Smithers would digest. */
const compile = (change: Change) =>
  Plan.compile({
    planId: change.id,
    flow: change.flow,
    nodes: change.steps.map((step) => ({
      id: step.id,
      material: {
        version: KeyMaterial.version,
        kind: step.tier,
        body: { action: step.action, args: step.args },
        inputs: step.needs.map((from) => ({ _tag: "Ref" as const, from, path: [] })),
        layers: [],
        capabilities: step.capabilities
      },
      effects: { reads: step.reads, writes: step.writes, boundaryMode: "hard" as const }
    }))
  }).pipe(
    Effect.provide(NodeCrypto.layer),
    Effect.orDie
  )

const planBinding = (change: Change) =>
  Effect.map(compile(change), ({ digest }) => ({ digest, envelope: change.envelope }))

const sorted = (values: ReadonlyArray<string>) => [...new Set(values)].sort()

/** Orders set-valued lists and independent steps. It drops and rewrites nothing. */
const normalize = (change: Change): Change => ({
  ...change,
  steps: change.steps
    .map((step) => ({ ...step, reads: sorted(step.reads), writes: sorted(step.writes) }))
    .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
  envelope: {
    ...change.envelope,
    capabilities: sorted(change.envelope.capabilities),
    flows: sorted(change.envelope.flows)
  }
})

const edges = (plan: Plan.Plan) =>
  JSON.stringify(plan.nodes.map(({ dependsOn, id }) => [id, sorted(dependsOn)]).sort())

/**
 * Overlapping writers run in declaration order, so their order is part of the
 * change. Normalize only when both orders compile to the same edges and no
 * writers conflict; otherwise bind the change as written.
 */
const normalizedBinding = (change: Change) =>
  Effect.gen(function*() {
    const normalized = normalize(change)
    const written = yield* compile(change)
    const plan = yield* compile(normalized)
    const orderMatters = written.nodes.some(({ conflicts }) => conflicts.length > 0) || edges(written) !== edges(plan)
    return { digest: (orderMatters ? written : plan).digest, envelope: normalized.envelope }
  })

export const policies = {
  /** The approvals guide's constant request digest, plus a 24-hour limit. */
  timeout: {
    name: "24-hour timeout",
    maximumHours: 24,
    bind: () => Effect.succeed({ digest: "pilot/Release:clearance", envelope: emptyEnvelope })
  },
  /** The candidate under test. */
  planDigest: { name: "plan digest", maximumHours: Infinity, bind: planBinding },
  /** Control: hash everything the person saw, byte for byte. */
  recordBytes: {
    name: "record bytes",
    maximumHours: Infinity,
    bind: (change) =>
      Effect.sync(() => ({
        digest: createHash("sha256").update(JSON.stringify(change)).digest("hex"),
        envelope: emptyEnvelope
      }))
  },
  /** Exploratory: written with the corpus in view, so it does not decide the pilot. */
  normalizedPlanDigest: {
    name: "normalized plan digest",
    maximumHours: Infinity,
    bind: normalizedBinding
  }
} satisfies Record<string, Policy>

class Reapprove extends Schema.TaggedError<Reapprove>()("pilot/Reapprove", {
  reason: Schema.Literals(["changed", "expired"])
}) {}

const errors = Schema.Union([ControlRuntime.ApprovalPending, ControlRuntime.ApprovalDenied, Reapprove])
const payload = { caseId: Schema.String }
const Apply = Action.make("pilot/ApplyApproved", { payload, success: Schema.String, error: errors })
const Release = Flow.make("pilot/ApprovalBinding", {
  payload,
  success: Schema.String,
  error: errors,
  body: ({ caseId }) => Apply.call({ caseId })
})
const wake = DurableDeferred.make("pilot/ApprovalBindingWake", { success: Schema.Json })
const requestId = "release"

export interface Outcome {
  readonly id: string
  readonly kind: Case["kind"]
  readonly edit: string
  readonly executed: boolean
  readonly result: string
}

/** Replays every case under one policy against one SQLite file. */
export const replay = async (
  policy: Policy,
  cases: ReadonlyArray<Case>,
  filename: string
): Promise<ReadonlyArray<Outcome>> => {
  const byId = new Map(cases.map((entry) => [entry.id, entry]))
  const current = new Map(cases.map((entry) => [entry.id, entry.reviewed]))
  const elapsed = new Map(cases.map((entry) => [entry.id, 0]))
  const applied = new Map<string, Array<Change>>()

  const target = (runId: string, change: Change) =>
    Effect.map(policy.bind(change), (binding) => ({ _tag: "Node" as const, runId, requestId, ...binding }))

  const apply = Apply.toLayer(({ caseId }) =>
    Effect.gen(function*() {
      const { executionId } = yield* FlowRuntime.FlowInstance
      const control = yield* ControlRuntime.ControlRuntime
      // One read: the value whose digest is checked is the value applied.
      const change = current.get(caseId)!
      const token = yield* control.registerApproval(yield* target(executionId, change)).pipe(
        Effect.catchTags({
          "/control/PlanDigestMismatch": () => Effect.fail(new Reapprove({ reason: "changed" })),
          "/control/EnvelopeMismatch": () => Effect.fail(new Reapprove({ reason: "changed" })),
          "/control/RunNotFound": Effect.die,
          "/control/PersistenceError": Effect.die
        })
      )
      if (token._tag === "Pending") {
        yield* FlowRuntime.annotateWaiting({ reason: "approval", token: requestId })
        yield* DurableDeferred.await(wake)
      }
      yield* ControlRuntime.requireApproved(token)
      if (elapsed.get(caseId)! > policy.maximumHours) return yield* new Reapprove({ reason: "expired" })
      applied.set(caseId, [...(applied.get(caseId) ?? []), change])
      return "applied"
    })
  )

  const stack = () => {
    const runtime = Layer.mergeAll(
      EngineStore.layer({
        owner: { hostId: "approval-binding" },
        journalSource: "approval-binding",
        isAlive: () => Effect.succeed(false)
      }),
      controlPlane()
    ).pipe(
      Layer.provideMerge(TestStores.layerAt(filename).pipe(Layer.provideMerge(NodeCrypto.layer))),
      Layer.provide(StepBoundary.layerTest()),
      Layer.provide(Layer.succeed(
        Jj.Jj,
        Jj.make({
          snapshot: () => Effect.succeed({ commitId: "pilot" as never, changeId: "pilot" as never }),
          restore: () => Effect.void,
          diff: () => Effect.succeed(""),
          workspaceAdd: () => Effect.void,
          workspaceForget: () => Effect.void,
          status: () => Effect.succeed("")
        })
      ))
    )
    return Layer.mergeAll(apply, Interpreter.layer(Release)).pipe(
      Layer.provide(Action.layerImplementations),
      Layer.provideMerge(runtime)
    )
  }

  await Effect.runPromise(
    Effect.forEach(cases, ({ id }) =>
      Effect.gen(function*() {
        yield* Release.execute({ caseId: id }, { executionId: id, discard: true })
        yield* Release.poll(id).pipe(
          Effect.repeat({ until: Option.isSome, schedule: Schedule.spaced(5) }),
          Effect.timeout(10_000)
        )
      })).pipe(Effect.provide(stack()), Effect.scoped)
  )
  if (applied.size > 0) throw new Error("A change was applied before its approval")

  // The first engine is closed. Each case is now a row in the database.
  return await Effect.runPromise(
    Effect.forEach(cases, ({ id }) =>
      Effect.gen(function*() {
        const entry = byId.get(id)!
        const control = yield* Control
        if (entry.revisedBeforeDecision) current.set(id, entry.current)
        yield* control.approve({
          // The person decides on the change they were shown.
          target: yield* target(id, entry.reviewed),
          scope: "once",
          idempotencyKey: `approve:${id}`
        })
        current.set(id, entry.current)
        elapsed.set(id, entry.waitHours)
        const result = yield* Release.execute({ caseId: id }, { executionId: id }).pipe(
          Effect.catchTag("pilot/Reapprove", ({ reason }) => Effect.succeed<string>(reason))
        )
        const writes = applied.get(id) ?? []
        if (writes.length > 1) return yield* Effect.die(new Error(`${id} was applied more than once`))
        return { id, kind: entry.kind, edit: entry.edit, executed: writes.length === 1, result }
      })).pipe(Effect.provide(stack()), Effect.scoped)
  )
}

/** The pre-registered decision rule. */
export const verdict = (outcomes: ReadonlyArray<Outcome>) => {
  const meaningful = outcomes.filter(({ kind }) => kind === "meaningful")
  const irrelevant = outcomes.filter(({ kind }) => kind !== "meaningful")
  const blocked = meaningful.filter(({ executed }) => !executed).length
  const invalidated = irrelevant.filter(({ executed }) => !executed)
  return {
    blocked,
    invalidated: invalidated.length,
    invalidatedEdits: invalidated.map(({ edit }) => edit),
    decision: blocked < meaningful.length || invalidated.length > 4
      ? "kill"
      : invalidated.length <= 2
      ? "go"
      : "inconclusive"
  }
}
