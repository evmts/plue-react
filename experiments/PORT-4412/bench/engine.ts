/**
 * Today's side of every comparison: the published `Plan.compile` and the
 * published `PlanScheduler`, with its SQLite stores, running real commands.
 *
 * Only two things are stand-ins, and both favour today. Commands run on one
 * plain copy of the workspace with no isolation or observation cost, and the
 * step boundary is the package's own test boundary, which checks nothing.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as PlanScheduler from "@smthrs/engine-store/PlanScheduler"
import * as StepBoundary from "@smthrs/engine-store/StepBoundary"
import * as TestStores from "@smthrs/engine-store/test/TestStores"
import * as Jj from "@smthrs/kernel/Jj"
import type * as FileSet from "@smthrs/plan/FileSet"
import * as KeyMaterial from "@smthrs/plan/KeyMaterial"
import * as Plan from "@smthrs/plan/Plan"
import * as RunStore from "@smthrs/run-store/RunStore"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { spawn } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { withExactAnalysis } from "../src/exactPlan.ts"
import type { CommandStep } from "../src/host.ts"
import { copyTree } from "../test/disk.ts"

export interface Declared {
  readonly reads: ReadonlyArray<FileSet.ReadEntry>
  readonly writes: ReadonlyArray<FileSet.Entry>
}
export type Declarations = ReadonlyMap<string, Declared>
export type Analysis = "published" | "exact"

const under = <A, E, R>(analysis: Analysis, effect: Effect.Effect<A, E, R>) =>
  analysis === "exact" ? withExactAnalysis(effect) : effect

export const draftsOf = (steps: ReadonlyArray<CommandStep>, declared: Declarations): ReadonlyArray<Plan.NodeDraft> =>
  steps.map((step) => ({
    id: step.id,
    material: {
      version: KeyMaterial.version,
      kind: "sealed",
      body: { command: step.command },
      inputs: (step.after ?? []).map((from) => ({ _tag: "Pending" as const, from })),
      layers: [],
      capabilities: []
    },
    effects: { ...declared.get(step.id)!, boundaryMode: "hard" }
  }))

export type Compiled =
  | { readonly ok: true; readonly plan: Plan.Plan; readonly elapsedMs: number }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly elapsedMs: number }

export const compile = async (nodes: ReadonlyArray<Plan.NodeDraft>, analysis: Analysis): Promise<Compiled> => {
  const started = performance.now()
  const exit = await Effect.runPromise(
    under(analysis, Plan.compile({ planId: "plan", flow: "flow", nodes })).pipe(
      Effect.map((plan) => ({ ok: true as const, plan })),
      Effect.catch((error) => Effect.succeed({ ok: false as const, code: "code" in error ? error.code : error._tag, message: error.message })),
      Effect.provide(NodeCrypto.layer)
    )
  )
  return { ...exit, elapsedMs: performance.now() - started }
}

/** How many steps must follow one another even with unlimited workers. */
export const depthOf = (plan: Plan.Plan): number => {
  const nodes = new Map(plan.nodes.map((node) => [node.id, node]))
  const known = new Map<string, number>()
  const depth = (id: string): number => {
    let value = known.get(id)
    if (value === undefined) known.set(id, value = 1 + Math.max(0, ...nodes.get(id)!.dependsOn.map(depth)))
    return value
  }
  return Math.max(0, ...plan.nodes.map((node) => depth(node.id)))
}

const jj = Layer.succeed(Jj.Jj, Jj.make({
  snapshot: () => Effect.succeed({ changeId: "none", commitId: "none" }),
  restore: () => Effect.void,
  diff: () => Effect.succeed(""),
  workspaceAdd: () => Effect.void,
  workspaceForget: () => Effect.void,
  status: () => Effect.succeed("")
}))

export interface EngineRun {
  readonly ok: boolean
  readonly tree: string
  readonly elapsedMs: number
  readonly peak: number
  readonly runs: number
  readonly busyMs: number
}

export const runPlan = async (
  plan: Plan.Plan,
  steps: ReadonlyArray<CommandStep>,
  options: { readonly workspace: string; readonly scratch: string; readonly concurrency: number; readonly analysis: Analysis }
): Promise<EngineRun> => {
  const tree = join(options.scratch, "tree")
  copyTree(options.workspace, tree)
  const temporary = join(options.scratch, "tmp")
  mkdirSync(temporary)
  const commands = new Map(steps.map((step) => [step.id, step.command]))
  const owner = { hostId: "bench", pid: process.pid, nonce: "bench" }
  let active = 0
  let peak = 0
  let runs = 0
  let failed = 0
  let busyMs = 0
  const executor = PlanScheduler.layerExecutor({
    execute: ({ node }) =>
      Effect.promise(() =>
        new Promise<number>((resolve, reject) => {
          runs++
          peak = Math.max(peak, ++active)
          const began = performance.now()
          const [program, ...args] = commands.get(node.id)!
          const child = spawn(program!, args, {
            cwd: tree,
            stdio: "ignore",
            env: { ...process.env, PWD: tree, TMPDIR: temporary }
          })
          child.on("error", reject)
          child.on("close", (code) => {
            active--
            busyMs += performance.now() - began
            if (code !== 0) failed++
            resolve(code ?? 130)
          })
        })
      )
  })
  let elapsedMs = 0
  const program = Effect.gen(function*() {
    const store = yield* RunStore.RunStore
    yield* store.create("run", "{}")
    const row = yield* store.get("run")
    const snapshot = { status: row.status, owner: row.owner, heartbeatAtMs: row.heartbeatAtMs }
    const claim = yield* store.claim("run", snapshot, owner, 1)
    if (claim._tag !== "Claimed") return yield* Effect.die("the run was not claimed")
    yield* store.activate("run", owner, claim.claimedAtMs, snapshot)
    const scheduler = PlanScheduler.make({
      runId: "run",
      owner,
      sourceId: "bench",
      concurrency: { steps: options.concurrency }
    })
    const started = performance.now()
    yield* scheduler.run(plan)
    elapsedMs = performance.now() - started
  }).pipe(
    Effect.provide(Layer.mergeAll(StepBoundary.layerTest(), jj, executor)),
    Effect.provide(TestStores.layerAt(join(options.scratch, "engine.sqlite"))),
    Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeFileSystem.layer)),
    Effect.scoped
  )
  // The scheduler expands globs relative to the directory the process is in.
  const home = process.cwd()
  process.chdir(tree)
  try {
    await Effect.runPromise(under(options.analysis, program) as Effect.Effect<void>)
  } finally {
    process.chdir(home)
  }
  return { ok: failed === 0, tree, elapsedMs, peak, runs, busyMs }
}
