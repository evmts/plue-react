// Runs a small workflow on the published Smithers engine and says which step
// bodies really executed. This is the ground truth the forecast is judged by.
// ORACLE names a directory where the engine packages are installed.
import { createHash } from "node:crypto"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

if (!process.env.ORACLE) throw new Error("Set ORACLE to a directory with the engine packages installed. See README.md.")
const from = createRequire(resolve(process.env.ORACLE, "package.json"))
const load = async name => {
  const path = from.resolve(name)
  // Both builds of a package can be reached; the ES one is what the engine itself imports.
  return import(pathToFileURL(path.replace("/dist/cjs/", "/dist/esm/")).href)
}
const EngineStore = await load("@smthrs/engine-store/EngineStore")
const StepBoundary = await load("@smthrs/engine-store/StepBoundary")
const TestStores = await load("@smthrs/engine-store/test/TestStores")
const { Action, Flow, FlowRuntime, Graph, Interpreter } = await load("@smthrs/flow")
const { FlowEngine } = await load("@smthrs/engine")
const { Journal } = await load("@smthrs/journal")
const { Jj } = await load("@smthrs/kernel")
const { Node } = await load("@smthrs/plan")
const Plan = await load("@smthrs/plan/Plan")
const PlanDiff = await load("@smthrs/plan/PlanDiff")
const { Effect, Layer, Logger, Schema } = await load("effect")
const Digest = await load("effect/crypto/Digest")
const SecureRandom = await load("effect/crypto/SecureRandom")

const short = value => createHash("sha256").update(value).digest("hex").slice(0, 10)
export const even = value => parseInt(short(value).slice(-1), 16) % 2 === 0

// What a step answers, so a changed input may or may not change the answer.
const answers = {
  hash: (name, input) => name + ":" + short(JSON.stringify(input)),
  coarse: (name, input) => name + ":" + (even(JSON.stringify(input)) ? "yes" : "no"),
  fixed: name => name + ":ok",
  fresh: (name, _input, run) => name + ":" + run
}

const declare = (step, tag) => Action.make(`${tag}/${step.name}`, {
  payload: { self: Schema.String, inputs: Schema.Array(Schema.String) }, success: Schema.String, error: Schema.String, tier: step.tier,
  ...(step.shared ? { idempotencyKey: input => JSON.stringify(input), implementationVersion: "1",
    fileBoundary: { readSet: [], writeSet: [], boundaryMode: "hard" } } : {})
})

// layers: [[item]]. An item is { step, onFailure?: step } or { on: step, then: arm, else: arm },
// where an arm is a step or layers of its own. A step reads the answers of the items in `reads`.
export function flowOf(spec, edits = {}) {
  const actions = new Map(spec.steps.map(step => [step.name, declare(step, spec.tag)]))
  const byName = new Map(spec.steps.map(step => [step.name, step]))
  const call = (name, seen, subject) => {
    const step = byName.get(name)
    return actions.get(name).call({ self: edits[name] ?? "v1",
      inputs: [...step.reads.map(item => seen.get(item)), ...(step.subject && subject !== undefined ? [subject] : [])] })
  }
  const item = (entry, seen) => {
    if (entry.on === undefined) {
      const work = call(entry.step, seen)
      return entry.onFailure ? work.pipe(Node.catch({ onFailure: () => call(entry.onFailure, seen) })) : work
    }
    const arm = side => value => Array.isArray(entry[side]) ? layer(entry[side], 0, new Map(seen).set(entry.on, value)) : call(entry[side], seen, value)
    return Node.branch(call(entry.on, seen), { if: spec.decide ?? even, then: arm("then"), else: arm("else") })
  }
  const layer = (layers, index, seen) => {
    const node = Node.all(Object.fromEntries(layers[index].map((entry, i) => ["m" + i, item(entry, seen)])))
    return index === layers.length - 1 ? node : node.pipe(Node.bindPlanned(result => {
      const next = new Map(seen)
      for (const [i, entry] of layers[index].entries()) next.set(entry.step ?? entry.on, result["m" + i])
      return layer(layers, index + 1, next)
    }))
  }
  const flow = Flow.make(spec.tag, { payload: { start: Schema.String }, success: Schema.Json, error: Schema.String, body: () => layer(spec.layers, 0, new Map()) })
  return { flow, actions }
}

const crypto = Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto)
export const planOf = (spec, edits) => Effect.runPromise(Plan.compile({ planId: spec.tag, flow: spec.tag,
  nodes: Graph.drafts(Graph.build(flowOf(spec, edits).flow, { start: "x" })) }).pipe(Effect.provide(crypto)))
export const planDiff = (before, after) => PlanDiff.diff(before, after)

const jj = Layer.succeed(Jj.Jj, Jj.make({ snapshot: () => Effect.succeed({ commitId: "none", changeId: "none" }), restore: () => Effect.void,
  diff: () => Effect.succeed(""), workspaceAdd: () => Effect.void, workspaceForget: () => Effect.void, status: () => Effect.succeed("") }))
// The bodies here change no files, so there is nothing to put back.
const snapshots = Layer.succeed(FlowEngine.SnapshotBoundary, { snapshot: () => Effect.succeed({}), restore: () => Effect.void, diff: () => Effect.succeed("") })

// A host shares results between runs only if it declares its environment, and the
// one that ships does not by default. SHARING=off runs the engine that way.
const sharing = process.env.SHARING !== "off"

// runs: [{ id, edits?, fails?: [step], retry?: { of, step } }]. Returns each run's executed steps, journal and wall clock.
export async function execute(spec, runs) {
  const executed = []
  let current = ""
  const out = []
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const engine = yield* EngineStore.make({ owner: { hostId: "forecast" }, journalSource: "forecast", isAlive: () => Effect.succeed(false) })
    for (const run of runs) {
      const { flow, actions } = flowOf(spec, run.edits)
      const bodies = spec.steps.map(step => actions.get(step.name).toLayer(input => Effect.gen(function*() {
        executed.push(step.name)
        const ms = typeof step.ms === "function" ? step.ms() : step.ms
        if (ms) yield* Effect.sleep(ms)
        if (run.fails?.includes(step.name)) return yield* Effect.fail("broken")
        return answers[step.answer](step.name, input, current)
      }), step.shared ? { implementationVersion: "1" } : undefined))
      const layer = Layer.mergeAll(...bodies, Interpreter.layer(flow)).pipe(Layer.provideMerge(Action.layerImplementations),
        Layer.provideMerge(snapshots), Layer.provideMerge(Layer.succeed(FlowRuntime.FlowRuntime, engine)),
        Layer.provideMerge(sharing ? Action.layerCacheEnvironment({ layers: [], capabilities: {} }) : Layer.empty))
      executed.length = 0
      current = run.id
      yield* Effect.gen(function*() {
        const began = performance.now()
        let error
        if (run.retry) {
          yield* flow.retryFrom(run.retry.of, { step: run.retry.step, executionId: run.id })
          for (;;) {
            const state = yield* flow.poll(run.id)
            const text = JSON.stringify(state)
            if (/"Complete"/.test(text)) { if (/"Failure"/.test(text)) error = text.slice(0, 2000); break }
            yield* Effect.sleep(5)
          }
        } else {
          const exit = yield* Effect.exit(flow.execute({ start: "x" }, { executionId: run.id }))
          if (exit._tag === "Failure") error = JSON.stringify(exit.cause).slice(0, 2000)
        }
        const ms = performance.now() - began
        const journal = yield* Journal.Journal
        const events = []
        for (let after;;) {
          const page = yield* journal.entries({ runId: run.id, limit: 1000, ...(after === undefined ? {} : { after }) })
          events.push(...page.entries)
          if (!page.hasMore) break
          after = page.entries.at(-1).seq
        }
        out.push({ id: run.id, executed: [...executed], ms, error, events: JSON.parse(JSON.stringify(events.map(event => ({ sequence: event.seq,
          kind: event.eventType, runId: event.runId, occurredAt: Number(event.emittedAtMs), payload: event.payload })))) })
      }).pipe(Effect.provide(layer))
    }
  })).pipe(Effect.provide(jj), Effect.provide(StepBoundary.layerTest()), Effect.provide(TestStores.layerAt(":memory:")),
    Effect.provide(crypto), Effect.provide(Logger.layer([]))))
  return out
}

// The way `smthrs runs logs <run> --format jsonl` prints them, taken from
// EngineJournalProjection.ts and LogsPresentation.test.ts in packages/smithers.
export const toJsonl = run => [...run.events.map((event, i) => ({ type: "chunk", data: { sequence: i + 1, occurredAt: event.occurredAt, kind: "control.engine.event", runId: "run-" + run.id,
  payload: { version: 1, executionId: event.runId, generation: 0, sequence: event.sequence, emittedAtMs: event.occurredAt, eventType: event.kind, payload: event.payload } } })),
  { type: "done", ok: true }].map(line => JSON.stringify(line)).join("\n") + "\n"
