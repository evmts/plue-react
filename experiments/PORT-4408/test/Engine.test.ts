import { Action, Flow, Interpreter } from "@smthrs/flows"
import { NodeRuntime } from "@smthrs/platform-node"
import * as CacheStore from "@smthrs/step-cache/CacheStore"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as References from "effect/References"
import * as Schema from "effect/Schema"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import * as Workload from "../bench/Workload.ts"
import * as Observed from "../src/Observed.ts"

const directory = () => mkdtempSync(join(tmpdir(), "port-4408-"))

const run = <A, E>(program: Effect.Effect<A, E, unknown>) =>
  Effect.runPromise(Effect.scoped(program) as Effect.Effect<A, E>)

const shards: ReadonlyArray<Workload.Package> = Array.from({ length: 6 }, (_, index) => ({
  path: `packages/p${index}`,
  owner: `team-${index % 3}`,
  diff: `+ line ${index}`
}))
const change: Workload.Change = {
  title: "Retry",
  description: "Retries a lost lease",
  diff: "+ retry()",
  license: "MIT",
  settings: { strict: true, locale: "en" }
}
const errors = (ran: Workload.Ran) => (ran.output as { readonly errors: unknown }).errors
const editDiff = (at: number) => shards.map((shard, index) => index === at ? { ...shard, diff: "+ edited" } : shard)

describe("the shipped MapReduce pattern on the real engine", () => {
  it.each([["today", 7], ["projected", 2], ["observed", 2]] as const)(
    "%s runs %i of 7 bodies for one edited package",
    (arm, expected) =>
      run(Effect.gen(function*() {
        const { reviewPackages } = yield* Workload.open({ arm, directory: directory() })
        expect((yield* reviewPackages(shards)).ran).toHaveLength(7)
        expect((yield* reviewPackages(shards)).ran).toHaveLength(0)
        const after = yield* reviewPackages(editDiff(3))
        expect(after.ran).toHaveLength(expected)
        expect(after.output).toBe(Workload.fresh.packages(editDiff(3)))
      }))
  )

  it("runs every body when every body's input changed", () =>
    run(Effect.gen(function*() {
      const { reviewPackages } = yield* Workload.open({ arm: "observed", directory: directory() })
      yield* reviewPackages(shards)
      const all = shards.map((shard) => ({ ...shard, diff: `${shard.diff} edited` }))
      const after = yield* reviewPackages(all)
      expect(after.ran).toHaveLength(7)
      expect(after.output).toBe(Workload.fresh.packages(all))
    })))

  it("moves a package without running it again, and names what reran the summary", () =>
    run(Effect.gen(function*() {
      const { reviewPackages } = yield* Workload.open({ arm: "observed", directory: directory() })
      yield* reviewPackages(shards)
      const moved = [...shards.slice(1), shards[0]!]
      const after = yield* reviewPackages(moved)
      expect(after.ran).toEqual(["summary"])
      expect(after.output).toBe(Workload.fresh.packages(moved))
      expect(after.receipts.find(({ site }) => site === "summary")?.changed).toContain("/mapped")
    })))
})

describe("a check that starts reading something its author did not declare", () => {
  // The new body reads the license too. The author bumps the version, as the
  // docs ask, and misses that the hand-written key no longer covers it.
  const check = {
    version: "v2",
    body: (id: string, input: Workload.Change) =>
      id === "title" ? `title ${input.title} under ${input.license}` : Workload.bodies.check(id, input)
  }
  const relicensed = { ...change, license: "Apache-2.0" }

  it("control: a hand-narrowed key answers with a stale result", () =>
    run(Effect.gen(function*() {
      const { reviewChange } = yield* Workload.open({ arm: "projected", directory: directory(), check })
      yield* reviewChange(change)
      const after = yield* reviewChange(relicensed)
      expect(after.ran).toEqual(["license"])
      expect(errors(after)).not.toEqual(Workload.fresh.change(relicensed, check.body))
      expect(errors(after)).toMatchObject({ title: "title Retry under MIT" })
    })))

  it("observed keys notice the read without being told", () =>
    run(Effect.gen(function*() {
      const { reviewChange } = yield* Workload.open({ arm: "observed", directory: directory(), check })
      yield* reviewChange(change)
      const after = yield* reviewChange(relicensed)
      expect([...after.ran].sort()).toEqual(["license", "title"])
      expect(errors(after)).toEqual(Workload.fresh.change(relicensed, check.body))
      expect(after.receipts.find(({ site }) => site === "title")?.changed).toEqual(["/input/license"])
    })))
})

describe("keys already stored", () => {
  it("keep answering after a step is wrapped, and after it is unwrapped again", () =>
    run(Effect.gen(function*() {
      const shared = directory()
      const open = (arm: Workload.Arm) => Workload.open({ arm, directory: shared })
      expect((yield* Effect.scoped(Effect.flatMap(open("today"), (flows) => flows.reviewPackages(shards)))).ran)
        .toHaveLength(7)
      const adopted = yield* Effect.scoped(Effect.gen(function*() {
        const flows = yield* open("observed")
        const same = yield* flows.reviewPackages(shards)
        // Entries written before adoption do not say what was read.
        const first = yield* flows.reviewPackages(editDiff(1))
        const second = yield* flows.reviewPackages(editDiff(2))
        return [same.ran.length, first.ran.length, second.ran.length]
      }))
      // The second edit also puts package 1 back, which was last read before adoption.
      expect(adopted).toEqual([0, 7, 3])
      const rolledBack = yield* Effect.scoped(Effect.gen(function*() {
        const flows = yield* open("today")
        return [
          (yield* flows.reviewPackages(shards)).ran.length,
          (yield* flows.reviewPackages(editDiff(2))).ran.length,
          (yield* flows.reviewPackages(editDiff(4))).ran.length
        ]
      }))
      expect(rolledBack).toEqual([0, 0, 7])
    })))
})

describe("steps that must not be answered from another run", () => {
  const payload = { input: Schema.Unknown }
  const declared = {
    payload,
    success: Schema.String,
    idempotencyKey: (input: unknown) => JSON.stringify(input),
    fileBoundary: { readSet: [], writeSet: [], boundaryMode: "hard" },
    implementationVersion: "v1"
  } as const

  /** Runs one wrapped step over two inputs that differ where it does not look. */
  const twice = (
    action: Action.Declared<any, any, any, any, any>,
    options: {
      readonly environment?: boolean
      readonly store?: CacheStore.Service
      readonly body?: (payload: any) => Effect.Effect<any, any>
      readonly inputs?: ReadonlyArray<unknown>
    } = {}
  ) =>
    Effect.gen(function*() {
      const root = directory()
      const receipts: Array<Observed.Receipt> = []
      const One = Flow.make("one/Step", {
        payload,
        success: Schema.String,
        error: Schema.Unknown,
        body: ({ input }) => (action.call as (payload: unknown) => any)({ input })
      })
      const body = options.body ??
        (({ input }: { readonly input: { readonly read: string } }) => Effect.sync(() => input.read))
      const { store } = options
      const implementation = store === undefined
        ? Observed.toLayer(action, body)
        : action.toLayer(
          (input: unknown) => Effect.provideService(Observed.reuse(action, body)(input), CacheStore.CacheStore, store),
          { implementationVersion: action.implementationVersion }
        )
      const flows = Interpreter.layer(One).pipe(
        Layer.provideMerge(implementation),
        Layer.provideMerge(Action.layerImplementations),
        Layer.provideMerge(
          options.environment === false
            ? Layer.empty
            : Action.layerCacheEnvironment({ layers: ["test"], capabilities: {} })
        ),
        Layer.provide(Layer.succeed(Observed.Report)((receipt) => receipts.push(receipt)))
      )
      const host = NodeRuntime.layerHost(
        { filename: join(root, "engine.db"), workspaceRoot: root, owner: { hostId: "test" } },
        flows as never
      )
      yield* Effect.forEach(
        options.inputs ?? [{ read: "a", unread: {} }, { read: "a", unread: { x: 1 } }],
        (input) => Effect.exit(One.execute({ input } as never) as unknown as Effect.Effect<unknown>)
      ).pipe(
        Effect.provide(host as unknown as Layer.Layer<never>),
        Effect.provideService(References.MinimumLogLevel, "None")
      )
      return receipts.map(({ outcome, reason }) => reason === undefined ? outcome : `${outcome}: ${reason}`)
    })

  it("reuses the plain sealed step the others are compared with", () =>
    run(Effect.gen(function*() {
      expect(yield* twice(Action.make("one/Plain", declared) as never)).toEqual(["ran", "reused"])
    })))

  const cases: ReadonlyArray<readonly [string, () => Action.Declared<any, any, any, any, any>, boolean]> = [
    [
      "the step declares ttlMs",
      () => Action.withCache(Action.make("one/Ttl", declared) as never, { ttlMs: 60_000, scope: "shared" }),
      true
    ],
    [
      "the step narrows its scope",
      () => Action.withCache(Action.make("one/Scope", declared) as never, { scope: "run" } as never),
      true
    ],
    ["the step declares no idempotencyKey", () => {
      const { idempotencyKey: _, ...rest } = declared
      return Action.make("one/NoKey", rest) as never
    }, true],
    ["the step declares no hard file boundary", () => {
      const { fileBoundary: _, ...rest } = declared
      return Action.make("one/NoBoundary", rest) as never
    }, true],
    ["the program declares no cache environment", () => Action.make("one/NoEnvironment", declared) as never, false]
  ]
  it.each(cases)("%s", (reason, action, environment) =>
    run(Effect.gen(function*() {
      const outcomes = yield* twice(action(), { environment })
      expect(outcomes).toEqual([`untraced: ${reason}`, `untraced: ${reason}`])
    })))

  it("runs the body when the store is down", () =>
    run(Effect.gen(function*() {
      const down = () => Effect.fail("down") as never
      const store = { get: down, put: down, evict: down, sweepExpired: down } as unknown as CacheStore.Service
      const unrecorded = "ran: the result could not be recorded"
      expect(yield* twice(Action.make("one/Down", declared) as never, { store })).toEqual([unrecorded, unrecorded])
    })))

  it("records nothing for a body that failed", () =>
    run(Effect.gen(function*() {
      let calls = 0
      const outcomes = yield* twice(Action.make("one/Failing", { ...declared, error: Schema.String }) as never, {
        body: ({ input }) =>
          Effect.suspend(() => ++calls === 1 ? Effect.fail(`no ${input.read}`) : Effect.succeed(input.read))
      })
      expect(outcomes).toEqual(["ran"])
      expect(calls).toBe(2)
    })))
})
