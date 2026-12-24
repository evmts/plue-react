// Runs a small dependency graph on the real durable engine and step cache, and
// returns each run's journal in the shape `smthrs runs logs --format jsonl`
// prints. Tests import evidence from these runs, never from written fixtures.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"
import vibelang from "vibelang-unplugin/esbuild"

const program = `
import * as EngineStore from "@smthrs/engine-store/EngineStore"
import * as StepBoundary from "@smthrs/engine-store/StepBoundary"
import * as TestStores from "@smthrs/engine-store/test/TestStores"
import { Action, Flow, FlowRuntime, Interpreter } from "@smthrs/flow"
import { Journal } from "@smthrs/journal"
import { Jj } from "@smthrs/kernel"
import { Node } from "@smthrs/plan"
import { Effect, Layer, Schema } from "effect"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"

const sealed = (name, payload) => Action.make("incremental/" + name, {
  payload, success: Schema.String, idempotencyKey: input => JSON.stringify([name, input]), implementationVersion: "1",
  fileBoundary: { readSet: [], writeSet: [], boundaryMode: "hard" }
})
const Compile = sealed("compile", { source: Schema.String })
const Assets = sealed("assets", { version: Schema.String })
const Package = sealed("package", { code: Schema.String, assets: Schema.String })
const Build = Flow.make("incremental/build", {
  payload: { source: Schema.String }, success: Schema.String,
  body: ({ source }) => Node.all({ code: Compile.call({ source }), assets: Assets.call({ version: "1" }) }).pipe(
    Node.bindPlanned(Node.capture({ version: "1" }, parts => Package.call({ code: parts.code, assets: parts.assets }))))
})
const jj = Layer.succeed(Jj.Jj, Jj.make({
  snapshot: () => Effect.succeed({ commitId: "test", changeId: "test" }), restore: () => Effect.void,
  diff: () => Effect.succeed(""), workspaceAdd: () => Effect.void, workspaceForget: () => Effect.void, status: () => Effect.succeed("")
}))
export async function run(filename, inputs) {
  const executed = []
  const body = name => input => Effect.sync(() => { executed.push(name); return name + ":" + JSON.stringify(input) })
  const journals = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const engine = yield* EngineStore.make({ owner: { hostId: "flows-evidence" }, journalSource: "flows-evidence", isAlive: () => Effect.succeed(false) })
    const layer = Layer.mergeAll(
      Compile.toLayer(body("compile"), { implementationVersion: "1" }),
      Assets.toLayer(body("assets"), { implementationVersion: "1" }),
      Package.toLayer(body("package"), { implementationVersion: "1" }), Interpreter.layer(Build)
    ).pipe(Layer.provideMerge(Action.layerImplementations),
      Layer.provideMerge(Action.layerCacheEnvironment({ layers: [], capabilities: {} })),
      Layer.provideMerge(Layer.succeed(FlowRuntime.FlowRuntime, engine)))
    return yield* Effect.gen(function*() {
      const out = []
      for (const [runId, source] of inputs) {
        executed.length = 0
        yield* Build.execute({ source }, { executionId: runId })
        const journal = yield* Journal.Journal
        const page = yield* journal.entries({ runId, limit: 1000 })
        out.push({ runId, executed: [...executed], events: page.entries.map(entry => ({
          sequence: entry.seq, kind: entry.eventType, runId: entry.runId, occurredAt: Number(entry.emittedAtMs), payload: entry.payload })) })
      }
      return out
    }).pipe(Effect.provide(layer))
  })).pipe(Effect.provide(jj), Effect.provide(StepBoundary.layerTest()), Effect.provide(TestStores.layerAt(filename)),
    Effect.provide(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))))
  return JSON.parse(JSON.stringify(journals))
}
`

// The Node SQL driver is not a dependency of this app. The database package
// carries its own SQLite client, which needs only the runtime's binding.
const binding = `
import { DatabaseSync } from "node:sqlite"
export const constants = {}
export class Database {
  constructor(filename) { this.db = new DatabaseSync(filename) }
  close() { this.db.close() }
  run(sql) { this.db.exec(sql) }
  get inTransaction() { return this.db.isTransaction }
  query(sql) {
    const statement = this.db.prepare(sql)
    const rows = (...values) => statement.all(...values.map(value => typeof value === "boolean" ? Number(value) : value))
    return {
      safeIntegers: on => statement.setReadBigInts(on),
      get columnNames() { return statement.columns().map(column => column.name) },
      all: rows, values: (...values) => rows(...values).map(row => Object.values(row)),
      run: (...values) => statement.run(...values)
    }
  }
}
`
const database = {
  name: "sqlite-binding",
  setup(build) {
    const client = fileURLToPath(new URL("../../packages/smithers/flows/database/src/internal/BunSqliteClient.ts", import.meta.url))
    build.onResolve({ filter: /^@effect\/sql-sqlite-node\/SqliteClient$/ }, () => ({ path: client }))
    build.onResolve({ filter: /^@effect\/sql-pg/ }, ({ path }) => ({ path, external: true }))
    build.onResolve({ filter: /^bun:sqlite$/ }, () => ({ path: "binding", namespace: "sqlite" }))
    build.onLoad({ filter: /.*/, namespace: "sqlite" }, () => ({ contents: binding, loader: "js" }))
  }
}

export async function engineRuns(inputs) {
  const cwd = mkdtempSync(join(tmpdir(), "flows-evidence-"))
  try {
    const { outputFiles } = await build({
      stdin: { contents: program, resolveDir: fileURLToPath(new URL(".", import.meta.url)), loader: "js" },
      write: false, bundle: true, platform: "node", format: "esm", logLevel: "silent",
      banner: { js: `import { createRequire as __require } from "node:module"; const require = __require(${JSON.stringify(createRequire(import.meta.url).resolve("esbuild"))});` },
      plugins: [database, vibelang({ root: fileURLToPath(new URL("../../packages/smithers/flows/engine/", import.meta.url)) })]
    })
    const file = join(cwd, "driver.mjs")
    writeFileSync(file, outputFiles[0].contents)
    const { run } = await import(pathToFileURL(file).href)
    return await run(join(cwd, "state.sqlite"), inputs)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

export const toJsonl = run => run.events.map(event => JSON.stringify(event)).join("\n") + "\n"
