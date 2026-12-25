/**
 * Two flows built from patterns `@smthrs/patterns` ships, on the real durable
 * engine and a SQLite file, in three arms that share every body:
 *
 * - `today`: the key the docs show, `JSON.stringify(input)`.
 * - `projected`: the best the current stack allows, a key the author narrows by
 *   hand to the members the body reads.
 * - `observed`: `today`'s key, with the body behind `Observed.toLayer`.
 *
 * A body is a pure function here, standing in for a model call, so each result
 * can be checked against a fresh evaluation.
 */

import * as DurableWriter from "@smthrs/database/DurableWriter"
import * as NodeDatabase from "@smthrs/database/node/NodeDatabase"
import { Action, Interpreter } from "@smthrs/flows"
import * as CheckSuite from "@smthrs/patterns/CheckSuite"
import * as MapReduce from "@smthrs/patterns/MapReduce"
import { NodeRuntime } from "@smthrs/platform-node"
import * as CacheStore from "@smthrs/step-cache/CacheStore"
import * as Migrations from "@smthrs/step-cache/Migrations"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as References from "effect/References"
import * as Schema from "effect/Schema"
import { mkdirSync } from "node:fs"
import * as Observed from "../src/Observed.ts"

export type Arm = "today" | "projected" | "observed"

export interface Package {
  readonly path: string
  readonly owner: string
  readonly diff: string
}

export interface Change {
  readonly title: string
  readonly description: string
  readonly diff: string
  readonly license: string
  readonly settings: { readonly strict: boolean; readonly locale: string }
}

/** What each body computes. Nothing else in a body reads the input. */
export const bodies = {
  map: ({ shard }: { readonly shard: Package }) =>
    `${shard.path}: ${shard.diff.length} characters, ends ${shard.diff.slice(-6)}`,
  reduce: (
    { input, mapped }: {
      readonly input: { readonly shards: ReadonlyArray<Package> }
      readonly mapped: ReadonlyArray<string>
    }
  ) => `${mapped.join("; ")} | owners ${input.shards.map((shard) => shard.owner).join(",")}`,
  check: (check: string, change: Change): string =>
    check === "security"
      ? `${change.settings.strict ? "strict" : "lax"} scan of ${change.diff.length}`
      : check === "tests"
      ? `tests for ${change.diff.slice(0, 12)}`
      : check === "docs"
      ? `docs for ${change.description}`
      : check === "license"
      ? `license ${change.license}`
      : `title ${change.title}`
}

export const checks = ["security", "tests", "docs", "license", "title"] as const

/** The hand-written key: what the author believes each check reads. */
const believed: Readonly<Record<string, ReadonlyArray<keyof Change>>> = {
  security: ["diff", "settings"],
  tests: ["diff"],
  docs: ["description"],
  license: ["license"],
  title: ["title"]
}

export interface Options {
  readonly arm: Arm
  readonly directory: string
  /** Replaces the check body, as an edit to the step's code would. */
  readonly check?: { readonly version: string; readonly body: typeof bodies.check }
  /** Milliseconds a body waits, to stand in for a model call. */
  readonly delayMs?: number
}

export interface Ran {
  readonly output: unknown
  /** One name per body that ran. */
  readonly ran: ReadonlyArray<string>
  readonly receipts: ReadonlyArray<Observed.Receipt>
}

const files = { readSet: [], writeSet: [], boundaryMode: "hard" } as const

/** Opens one arm over its own database directory; the flows close with the scope. */
export const open = (options: Options) =>
  Effect.gen(function*() {
    const { arm } = options
    mkdirSync(options.directory, { recursive: true })
    let ran: Array<string> = []
    let receipts: Array<Observed.Receipt> = []
    let base: ReadonlyMap<string, string> = new Map()
    const checkBody = options.check?.body ?? bodies.check
    const checkVersion = options.check?.version ?? "v1"

    const body = <P, A>(name: (payload: P) => string, compute: (payload: P) => A) => (payload: P) =>
      Effect.andThen(
        options.delayMs === undefined ? Effect.void : Effect.sleep(options.delayMs),
        Effect.sync(() => {
          // A name uses only what the body reads anyway: naming is a read too.
          ran.push(name(payload))
          return compute(payload)
        })
      )

    const Map_ = Action.make("review/Package", {
      payload: { shard: Schema.Unknown, index: Schema.Int, input: Schema.Unknown },
      success: Schema.String,
      idempotencyKey: ({ index, input, shard }) => {
        const { diff, path } = shard as Package
        return JSON.stringify(arm === "projected" ? { path, diff } : { shard, index, input })
      },
      fileBoundary: files,
      implementationVersion: "v1"
    })
    const Reduce = Action.make("review/Summary", {
      payload: { input: Schema.Unknown, mapped: Schema.Array(Schema.String) },
      success: Schema.String,
      idempotencyKey: ({ input, mapped }) =>
        JSON.stringify(
          arm === "projected"
            ? { mapped, owners: (input as { shards: ReadonlyArray<Package> }).shards.map((shard) => shard.owner) }
            : { input, mapped }
        ),
      fileBoundary: files,
      implementationVersion: "v1"
    })
    const Check = Action.make("review/Check", {
      payload: { check: Schema.String, input: Schema.Unknown },
      // The suite's verdict carries each check's `error`, so a run shows what
      // every check answered.
      success: Schema.Struct({ passed: Schema.Boolean, error: Schema.String }),
      idempotencyKey: ({ check, input }) =>
        JSON.stringify(
          arm === "projected"
            ? { check, reads: believed[check]!.map((name) => (input as Change)[name]) }
            : { check, input }
        ),
      fileBoundary: files,
      implementationVersion: checkVersion
    })

    const packages = MapReduce.make({
      name: "review/Packages",
      map: Map_ as never,
      reduce: Reduce as never,
      concurrency: 4,
      onEmpty: "fail"
    })
    const change = CheckSuite.make({
      name: "review/Change",
      checks: Object.fromEntries(checks.map((id) => [id, Check])) as never,
      strategy: "all-pass",
      concurrency: 4,
      continueOnFail: false
    })

    type MapPayload = { readonly shard: Package; readonly index: number }
    type CheckPayload = { readonly check: string; readonly input: Change }
    const mapBody = body<MapPayload, string>(({ shard }) => shard.path, (payload) => bodies.map(payload)) as never
    const reduceBody = body<Parameters<typeof bodies.reduce>[0], string>(() => "summary", (payload) =>
      bodies.reduce(payload)) as never
    const checkRun = body<CheckPayload, { passed: boolean; error: string }>(
      ({ check }) =>
        check,
      ({ check, input }) => ({ passed: false, error: checkBody(check, input) })
    ) as never

    const implementations = arm === "observed"
      ? Layer.mergeAll(
        Observed.toLayer(Map_, mapBody, { traced: ["index"], site: ({ shard }) => (shard as Package).path }),
        Observed.toLayer(Reduce, reduceBody, { site: () => "summary" }),
        Observed.toLayer(Check, checkRun, { site: ({ check }) => check })
      )
      : Layer.mergeAll(
        Map_.toLayer(mapBody, { implementationVersion: "v1" }),
        Reduce.toLayer(reduceBody, { implementationVersion: "v1" }),
        Check.toLayer(checkRun, { implementationVersion: checkVersion })
      )

    const flows = Layer.mergeAll(Interpreter.layer(packages), Interpreter.layer(change)).pipe(
      Layer.provideMerge(implementations),
      Layer.provideMerge(Action.layerImplementations),
      Layer.provideMerge(Action.layerCacheEnvironment({ layers: ["node", "review@1"], capabilities: {} })),
      Layer.provide(Layer.succeed(Observed.Report)((receipt) => receipts.push(receipt))),
      Layer.provide(
        Layer.succeed(Observed.Base)({ get: (site: string) => base.get(site) } as ReadonlyMap<string, string>)
      )
    )
    const host = NodeRuntime.layerHost(
      {
        filename: `${options.directory}/engine.db`,
        workspaceRoot: options.directory,
        owner: { hostId: "port-4408" }
      },
      flows as never
    )
    const context = yield* Layer.build(
      Layer.provide(host as never, Layer.succeed(References.MinimumLogLevel)("Warn")) as Layer.Layer<never>
    )

    const execute = (flow: { readonly execute: (input: never) => unknown }, input: unknown) =>
      Effect.gen(function*() {
        ran = []
        receipts = []
        const output = yield* (flow.execute(input as never) as Effect.Effect<unknown>)
        const result: Ran = { output, ran, receipts }
        // This run is what the next one is explained against. A step the engine
        // answered itself leaves no receipt and keeps the key it had.
        base = new Map([
          ...base,
          ...receipts.flatMap(({ key, site }) => key === undefined ? [] : [[site, key] as const])
        ])
        return result
      }).pipe(
        Effect.provide(context),
        Effect.provideService(References.MinimumLogLevel, "Warn"),
        Effect.scoped
      )

    return {
      reviewPackages: (shards: ReadonlyArray<Package>) => execute(packages, { shards }),
      reviewChange: (input: Change) => execute(change, { input })
    }
  })

/** The production step-cache store alone, for measuring and testing without an engine. */
export const layerStore = (filename: string) =>
  CacheStore.layer.pipe(
    Layer.provide(
      Layer.provideMerge(
        Migrations.layer,
        Layer.provideMerge(DurableWriter.layer(), NodeDatabase.layer({ filename }))
      )
    )
  )

/** What a run would answer with nothing to reuse. */
export const fresh = {
  packages: (shards: ReadonlyArray<Package>) =>
    bodies.reduce({ input: { shards }, mapped: shards.map((shard) => bodies.map({ shard })) }),
  change: (input: Change, check = bodies.check) => Object.fromEntries(checks.map((id) => [id, check(id, input)]))
}
