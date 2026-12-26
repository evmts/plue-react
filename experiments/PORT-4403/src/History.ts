/**
 * What a run has done so far, under every plan it has run.
 *
 * The engine already keeps each step's attempts and results. What it does not
 * keep is which input a step had, so nobody can tell whether a step of an
 * edited plan is the same work. `Upgrade` journals that one missing fact per
 * step, in the run's own journal, and this module folds it with the engine's
 * attempt rows into a list of effects.
 */

import { canonicalize } from "@smthrs/canonical"
import { Sha256 } from "@smthrs/crypto"
import * as DurableEngineState from "@smthrs/engine-store/DurableEngineState"
import { Flow, StepIdentity } from "@smthrs/flow"
import { Journal, JournalEvent } from "@smthrs/journal"
import { AttemptStore, RunStore } from "@smthrs/run-store"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

/** Event types this experiment appends to a run's journal. */
export const EventTypes = {
  /** The run adopted a plan. */
  plan: "flows.upgrade.plan",
  /** A node of the current plan is bound to an effect. */
  step: "flows.upgrade.step",
  /** The run waits for the author's decision. */
  held: "flows.upgrade.held"
} as const

const engineEvents = ["flows.engine.plan-recorded", "flows.engine.node-scheduled", "flows.engine.node-settled"]

const Tier = Schema.Literals(["sealed", "compensable", "irreversible"])
export type Tier = typeof Tier.Type

/**
 * One plan the run adopted. `release` orders builds, `digest` is the
 * interpreter's own plan digest, `joins` the digest of each of the plan's
 * races by address, and `released` the effects the author decided no later
 * step has to account for.
 */
export const Plan = Schema.Struct({
  epoch: Schema.Int,
  release: Schema.Int,
  digest: Schema.String,
  flow: Schema.String,
  joins: Schema.Record(Schema.String, Schema.String),
  /** The run had started before `Upgrade` was installed, so its first drive after has to name the steps it replays. */
  late: Schema.Boolean,
  released: Schema.Array(Schema.String)
})
export type Plan = typeof Plan.Type

/**
 * One node bound to an effect. `site` is the address the engine derives the
 * step key from, `scope` the allocation scope it makes of it, and `served`
 * says whether the engine replays the effect or this run copied its result.
 */
export const Step = Schema.Struct({
  epoch: Schema.Int,
  /** The digest of the plan the node is in: an adoption that crashed leaves bindings no plan claims. */
  plan: Schema.String,
  node: Schema.String,
  action: Schema.String,
  tier: Tier,
  version: Schema.optionalKey(Schema.String),
  identity: Schema.String,
  site: Schema.String,
  scope: Schema.String,
  served: Schema.Literals(["engine", "copy"]),
  /** The site of the effect a copy takes its result from. */
  from: Schema.optionalKey(Schema.String)
})
export type Step = typeof Step.Type

/** Where an effect got to. `absent` was bound and never started. */
export type State = "absent" | "open" | "succeeded" | "failed"

/** One effect the run started: a step, or a child run. */
export interface Effected {
  readonly action: string
  readonly tier: Tier
  readonly version: string | undefined
  readonly site: string
  readonly scope: string
  readonly served: Step["served"]
  readonly from?: string | undefined
  readonly state: State
  /** The encoded success value, or the encoded cause of a typed failure. */
  readonly result: unknown
  /** The attempt row the engine keeps it in. A child run has its own. */
  readonly digest?: string | undefined
  /** The node it was last bound to. */
  readonly node: string
  /** Every identity it was asked for under. */
  readonly identities: ReadonlySet<string>
}

export interface History {
  readonly runId: string
  /** The payload the run was admitted with, encoded. */
  readonly payload: unknown
  readonly status: RunStore.RunStatus
  readonly plans: ReadonlyArray<Plan>
  readonly steps: ReadonlyArray<Step>
  /** In the order they were first bound. */
  readonly effects: ReadonlyMap<string, Effected>
  /** Digests of the plans the engine recorded itself, with or without `Upgrade`. */
  readonly recordedDigests: ReadonlySet<string>
  /** Whether the engine ever scheduled a node of it, whether or not a binding names one. */
  readonly started: boolean
  /** Whether every step it started has a binding. */
  readonly complete: boolean
  /** Join decisions the run recorded, as encoded exits, by deferred name. */
  readonly joins: ReadonlyMap<string, unknown>
}

export type Services =
  | Journal.Journal
  | AttemptStore.AttemptStore
  | RunStore.RunStore
  | DurableEngineState.DurableEngineState

/** The flow a child effect runs, as this module names it. */
export const childAction = (flow: string): string => `child/${flow}`

export const sha256 = (text: string) => Effect.orDie(Schema.decodeUnknownEffect(Sha256)(text))

/** The parts of a declared action an effect's identity is made of. */
export interface Declared {
  readonly name: string
  readonly tier: Tier
  readonly implementationVersion?: string | undefined
  readonly idempotencyKey?: unknown
  readonly payloadSchema: Schema.Top
  readonly successSchema: Schema.Top
  readonly errorSchema: Schema.Top
}

const inputOf = (schema: Schema.Top, payload: unknown) =>
  Flow.payloadSnapshot(schema, payload) as unknown as Effect.Effect<unknown, Schema.SchemaError>

/**
 * What makes two dispatches of one action the same effect: the key its author
 * declared, else the input. A payload with no canonical form is never equal to
 * another, so it gets an identity nothing else has.
 */
export const identify = Effect.fnUntraced(function*(declared: Declared, payload: unknown, node: string) {
  const decoded = yield* Effect.orDie(
    declared.payloadSchema.makeEffect(payload as never) as Effect.Effect<unknown, unknown>
  )
  const key = typeof declared.idempotencyKey === "function" ? declared.idempotencyKey(decoded) : declared.idempotencyKey
  const material = key === undefined
    ? ["input", yield* Effect.orDie(inputOf(declared.payloadSchema, decoded))]
    : ["key", key]
  const text = yield* Effect.sync(() => {
    try {
      return canonicalize(material as never)
    } catch {
      return `unidentified:${node}`
    }
  })
  return { identity: yield* sha256(text), idempotency: key as string | Schema.JsonObject | undefined }
})

/** The identity of a child run: the input it was started with. */
export const identifyChild = (flow: Flow.AnyWithProps, payload: unknown) =>
  Effect.flatMap(
    Effect.orDie(inputOf(flow.payloadSchema, payload)),
    (input) => sha256(canonicalize(["input", input] as never))
  )

/** The allocation scope the engine derives for a dispatch of `action` at `site`, its version included. */
export const scopeOf = (
  name: string,
  idempotency: string | Schema.JsonObject | undefined,
  site: string,
  version: string | undefined
) =>
  Effect.map(
    Effect.orDie(StepIdentity.allocationScope({ kind: "action", name, idempotency, site })),
    (scope) => version === undefined ? scope : `${scope}/v:${version.length}:${version}`
  )

/**
 * The digest the engine files a step's attempts under. A keyed sealed step is
 * filed under its content key, which no public function derives, so its digest
 * is read from the engine's settlement record instead.
 */
export const attemptDigest = (runId: string, tier: Tier, scope: string) =>
  Effect.orDie(StepIdentity.invocationKey({
    runId,
    parentScope: scope,
    ordinal: 1,
    tier: tier === "sealed" ? "unsealed" : tier
  })).pipe(Effect.flatMap(sha256))

/** The records `Upgrade` writes for epoch `n` hang under this prefix; the first plan's keep the engine's own names. */
export const recordPrefix = (epoch: number): string => epoch <= 1 ? "" : `u${epoch}/`

/** The address a node runs at when no earlier effect stands for it. */
export const freshSite = (epoch: number, node: string): string => `${recordPrefix(epoch)}${node}`

interface Settled {
  readonly nodeId: string
  readonly outcome: string
  readonly stepKeyDigests: ReadonlyArray<string>
}

/** The address a node record hangs under, whichever host wrote it. */
const addressOf = (sourceId: string, payload: Record<string, unknown>) =>
  `${/\/(u\d+\/)?node\//.exec(sourceId)?.[1] ?? ""}${String(payload["nodeId"])}`

const ChildState = Schema.fromJsonString(Schema.Struct({
  payload: Schema.Unknown,
  result: Schema.optionalKey(Schema.Struct({ _tag: Schema.String, exit: Schema.optionalKey(Schema.Unknown) }))
}))

const readEntries = Effect.fnUntraced(function*(runId: string) {
  const journal = yield* Journal.Journal
  const entries: Array<JournalEvent.Entry> = []
  let after: JournalEvent.Seq | undefined
  while (true) {
    const page = yield* Effect.orDie(journal.entries({
      runId: JournalEvent.RunId.make(runId),
      eventTypes: [...Object.values(EventTypes), ...engineEvents],
      limit: 256,
      ...(after === undefined ? {} : { after })
    }))
    entries.push(...page.entries)
    if (!page.hasMore) return entries
    after = page.entries[page.entries.length - 1]!.seq
  }
})

/** Folds one run. A run nobody recorded dies: the caller named it. */
export const load = Effect.fn("Upgrade.history")(function*(runId: string) {
  const runs = yield* RunStore.RunStore
  const run = yield* Effect.orDie(runs.get(runId))
  const rows = yield* Effect.orDie((yield* AttemptStore.AttemptStore).listRun?.(runId) ?? Effect.succeed([]))
  const attempts = new Map<string, AttemptStore.Attempt>()
  for (const row of rows) {
    const held = attempts.get(row.stepKeyDigest)
    if (held === undefined || held.attempt < row.attempt) attempts.set(row.stepKeyDigest, row)
  }

  const plans: Array<Plan> = []
  const steps: Array<Step> = []
  const recordedDigests = new Set<string>()
  const settled = new Map<string, Settled>()
  /** Whether each scheduled node is a call to something, by the address its record hangs under. */
  const scheduled = new Map<string, boolean>()
  for (const entry of yield* readEntries(runId)) {
    const payload = entry.payload as Record<string, unknown>
    switch (entry.eventType) {
      case EventTypes.plan:
        plans.push(yield* Effect.orDie(Schema.decodeUnknownEffect(Plan)(payload)))
        break
      case EventTypes.step:
        steps.push(yield* Effect.orDie(Schema.decodeUnknownEffect(Step)(payload)))
        break
      case "flows.engine.plan-recorded":
        if (typeof payload["digest"] === "string") recordedDigests.add(payload["digest"])
        break
      case "flows.engine.node-scheduled":
        scheduled.set(
          addressOf(entry.sourceId, payload),
          payload["action"] !== undefined || payload["kind"] === "FlowCall"
        )
        break
      default:
        settled.set(addressOf(entry.sourceId, payload), payload as unknown as Settled)
    }
  }

  const effects = new Map<string, Effected>()
  for (const step of steps) {
    const earlier = effects.get(step.site)
    if (earlier !== undefined) {
      effects.set(step.site, {
        ...earlier,
        node: step.node,
        version: step.version,
        identities: new Set([...earlier.identities, step.identity])
      })
      continue
    }
    const base = { ...step, version: step.version, identities: new Set([step.identity]) }
    if (step.action.startsWith("child/") && step.served === "engine") {
      const child = yield* Effect.option(runs.get(step.site))
      if (child._tag === "None") {
        effects.set(step.site, { ...base, state: "absent", result: undefined })
        continue
      }
      const { result } = yield* Effect.orDie(Schema.decodeUnknownEffect(ChildState)(child.value.stateJson))
      effects.set(step.site, {
        ...base,
        state: child.value.status === "completed"
          ? "succeeded"
          : RunStore.isTerminalRunStatus(child.value.status)
          ? "failed"
          : "open",
        result: result?.exit
      })
      continue
    }
    const settlement = settled.get(`${recordPrefix(step.epoch)}${step.node}`)
    const row = attempts.get(yield* attemptDigest(runId, step.served === "copy" ? "sealed" : step.tier, step.scope)) ??
      settlement?.stepKeyDigests.map((digest) => attempts.get(digest)).find((attempt) => attempt !== undefined)
    effects.set(step.site, {
      ...base,
      // A failed attempt settles its step only when the walk recorded it: before that, its retry policy may run it again.
      state: row === undefined
        ? "absent"
        : row.state === "succeeded"
        ? "succeeded"
        : row.state === "failed" && settlement?.outcome === "failed"
        ? "failed"
        : "open",
      result: row?.state === "failed" ? row.error : row?.outcome,
      digest: row?.stepKeyDigest
    })
  }

  const state = yield* DurableEngineState.DurableEngineState
  const joins = new Map<string, unknown>()
  for (const [id] of Object.entries(plans.at(-1)?.joins ?? {})) {
    const deferredName = `join/${id}`
    const row = yield* state.deferred({ flowName: plans.at(-1)!.flow, executionId: runId, deferredName })
    if (row._tag === "Some") joins.set(deferredName, row.value.exit)
  }

  const { payload } = yield* Effect.orDie(Schema.decodeUnknownEffect(ChildState)(run.stateJson))
  const history: History = {
    runId,
    payload,
    status: run.status,
    plans,
    steps,
    effects,
    recordedDigests,
    started: rows.length > 0 || scheduled.size > 0,
    // An inline call is spliced in below its node, so only one with nothing below it is a child run.
    complete: plans.at(-1)?.late !== true ||
      [...scheduled].every(([address, called]) =>
        !called || scheduled.has(`${address}.flow`) ||
        steps.some((step) => `${recordPrefix(step.epoch)}${step.node}` === address)
      ),
    joins
  }
  return history
})
