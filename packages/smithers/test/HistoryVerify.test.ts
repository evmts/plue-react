import { TestSchemas } from "@smthrs/database"
/**
 * `runs verify` resumes a copy of a parked run under a replay-only engine and
 * reports which recorded steps the current code replays and which it would
 * execute again, without touching the project's own stores.
 */
import * as ScriptedJudge from "@smthrs/agent/ScriptedJudge"
import { Control, ControlRuntime } from "@smthrs/control"
import type { RunId } from "@smthrs/control/ControlSchema"
import * as NodeDatabase from "@smthrs/database/node/NodeDatabase"
import * as Executable from "@smthrs/registry/Executable"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { Cli } from "incur"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, expect, it, vi } from "vitest"

import { appendHistoryCommands } from "../src/cli/HistoryCommands.ts"
import * as StoreCopy from "../src/history/StoreCopy.ts"
import * as Verify from "../src/history/Verify.ts"
import * as NodeControl from "../src/NodeControl.ts"
import * as Needs from "./Needs.ts"

const moduleSource = (root: string, second = "verify/second") =>
  `import { Action, Flow, HumanTask } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Effect, Layer, Schema } from "effect"
import { appendFileSync } from "node:fs"
const step = (name) => Action.make(name, {
  payload: {}, success: Schema.String, tier: "irreversible",
  implementationVersion: "v1", idempotencyKey: name
})
const First = step("verify/first")
const Second = step(${JSON.stringify(second)})
const implement = (action) => action.toLayer(() => Effect.sync(() => {
  appendFileSync(${JSON.stringify(join(root, "ran.txt"))}, action.name + "\\n")
  return action.name
}), { implementationVersion: "v1" })
export const layer = Layer.mergeAll(HumanTask.layer, implement(First), implement(Second))
export default Flow.make("steps", {
  description: "Steps", capabilities: [],
  effects: { reads: [], writes: [], mode: "expected", onConflict: "serialize", tier: "irreversible" },
  payload: { key: Schema.String }, success: Schema.Json, error: HumanTask.HumanTaskFailed,
  body: Node.capture({ action: First.name, implementationVersion: "v1" }, () => First.call({}).pipe(
    Node.bindPlanned(Node.capture({ action: Second.name, implementationVersion: "v1" }, () => Second.call({}))),
    Node.bindPlanned(Node.capture({ name: "probe" }, () =>
      HumanTask.action.call({ name: "probe", kind: "ask", prompt: "Go?", maxAttempts: 3 })
    ))
  ))
})
`
const recordedActions = (root: string) => readFileSync(join(root, "ran.txt"), "utf8").trim().split("\n")
const renameSecond = (root: string) =>
  writeFileSync(join(root, ".smithers", "flows", "steps", "flow.ts"), moduleSource(root, "verify/second-renamed"))

const roots: Array<string> = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A project whose `steps` runs recorded both steps and parked on their task; `cancelled` more are then cancelled. */
const parkedProject = async (runs = 1, cancelled = 0, adopt = false) => {
  const root = mkdtempSync(join(tmpdir(), "smithers-verify-"))
  roots.push(root)
  symlinkSync(resolve("node_modules"), join(root, "node_modules"), "dir")
  mkdirSync(join(root, ".smithers", "flows", "steps"), { recursive: true })
  writeFileSync(join(root, ".smithers", "flows", "steps", "flow.ts"), moduleSource(root))
  const registry = NodeControl.layerRegistry(root)
  const engine = NodeControl.engineDurable(root, registry)
  const runIds = await Effect.runPromise(
    Effect.gen(function*() {
      const control = yield* Control.Control
      const runtime = yield* ControlRuntime.ControlRuntime
      const launch = (key: string) =>
        Effect.gen(function*() {
          const card = yield* control.plan({ flowId: "steps", input: { key } })
          yield* control.approve(card.approval)
          const launched = yield* control.run({
            _tag: "Plan",
            planId: card.planId,
            digest: card.digest,
            envelope: card.envelope,
            idempotencyKey: key
          })
          if (launched._tag !== "Accepted" || launched.runId === undefined) return yield* Effect.die("not accepted")
          for (let attempt = 0; attempt < 1_000; attempt++) {
            const run = yield* runtime.getRun(launched.runId)
            if (run.status === "parked") return launched.runId
            yield* Effect.sleep("10 millis")
          }
          return yield* Effect.die("the run never parked")
        })
      const ids: Array<RunId> = []
      for (let index = 0; index < runs + cancelled; index++) ids.push(yield* launch(`start-${index}`))
      for (const runId of ids.slice(runs)) {
        yield* control.cancel({ runId, idempotencyKey: `cancel-${runId}`, reason: "fixture" })
        for (let attempt = 0; attempt < 1_000; attempt++) {
          if ((yield* runtime.getRun(runId)).status === "cancelled") break
          yield* Effect.sleep("10 millis")
        }
      }
      if (adopt) {
        const runId = ids[0]!
        const before = yield* runtime.getRun(runId)
        writeFileSync(join(root, ".smithers", "flows", "steps", "flow.ts"), `${moduleSource(root)}// adopted\n`)
        expect((yield* control.resume({ runId, idempotencyKey: "adopt", allowCodeDrift: true }))._tag).toBe("Accepted")
        for (let attempt = 0;; attempt++) {
          const after = yield* runtime.getRun(runId)
          if (after.status === "parked" && after.updatedAt > before.updatedAt) {
            expect(after.executionDigest).not.toBe(before.executionDigest)
            break
          }
          if (attempt >= 1_000) return yield* Effect.die("the adopted run never parked")
          yield* Effect.sleep("10 millis")
        }
        expect(recordedActions(root)).toEqual(["verify/first", "verify/second"])
      }
      return ids
    }).pipe(
      Effect.provide(Layer.merge(
        NodeControl.layerControl({ root, evaluator: ScriptedJudge.layer }, registry, engine),
        Layer.merge(engine.runtime, registry)
      )),
      Effect.scoped,
      Effect.timeout("60 seconds")
    )
  )
  return { root, runId: runIds[0]!, runIds }
}

const invokeVerify = async (root: string, args: ReadonlyArray<string> = [], signal?: AbortSignal) => {
  let stdout = ""
  const codes: Array<number> = []
  await appendHistoryCommands(Cli.create("runs"), { environment: {}, ...(signal === undefined ? {} : { signal }) })
    .serve(
      ["verify", ...args, "--root", root, "--json"],
      { stdout: (text) => void (stdout += text), exit: (code) => void codes.push(code) }
    )
  return { stdout, codes }
}

it.each([false, true])("verifies persisted history through the CLI (against: %s)", async (against) => {
  const { root, runId } = await parkedProject(1, 1)
  const store = mkdtempSync(join(tmpdir(), "smithers-verify-store-"))
  roots.push(store)
  if (against) {
    cpSync(join(root, ".flows"), store, { recursive: true })
    rmSync(join(root, ".flows"), { recursive: true, force: true })
  }
  const options = against ? ["--against", join(store, "engine.db")] : []
  const expectUnchanged = checkStores(root, against ? store : undefined)
  const one = await invokeVerify(root, [runId, ...options])
  expect(one.codes, one.stdout).toEqual([])
  expect(JSON.parse(one.stdout)).toMatchObject({ runId, verdict: "consistent", notReplayed: [] })
  const all = await invokeVerify(root, options)
  expect(all.codes, all.stdout).toEqual([])
  expect(JSON.parse(all.stdout)).toMatchObject({
    verdict: "consistent",
    reports: [{ runId, verdict: "consistent" }],
    settled: [{ status: "cancelled" }],
    unverified: []
  })
  const controller = new AbortController()
  controller.abort()
  for (const args of [[runId, ...options], options]) {
    const cancelled = await invokeVerify(root, args, controller.signal)
    expect(cancelled.codes, cancelled.stdout).toEqual([1])
  }
  expectUnchanged()
  renameSecond(root)
  for (const args of [[runId, ...options], options]) {
    const divergent = await invokeVerify(root, args)
    expect(divergent.codes).toEqual([1])
    expect(divergent.stdout).toContain("run_divergent")
    expect(divergent.stdout).toContain("verify/second-renamed")
    expect(divergent.stdout).toContain(runId)
  }
  // A parked run whose declaration is absent cannot be verified.
  rmSync(join(root, ".smithers", "flows", "steps"), { recursive: true })
  const summary = await Verify.verifyAll(root, against ? { against: join(store, "engine.db") } : {})
  expect(summary.verdict).toBe("unverified")
  expect(summary.reports).toEqual([])
  expect(summary.unverified).toMatchObject([{ runId }])
  const incomplete = await invokeVerify(root, options)
  expect(incomplete.codes).toEqual([1])
  expect(incomplete.stdout).toContain("verify_incomplete")
  expect(incomplete.stdout).toContain(runId)
  expect(incomplete.stdout).toContain(summary.unverified[0]!.code)
  expectUnchanged()
  expect(recordedActions(root)).toEqual(Array(2).fill(["verify/first", "verify/second"]).flat())
  if (against) expect(existsSync(join(root, ".flows", "engine.db"))).toBe(false)
}, 240_000)

// Compare every byte with Buffer.equals. A deep matcher enumerates millions
// of numeric properties and can spend longer comparing the stores than replaying.
const checkStores = (root: string, directory = join(root, ".flows")) => {
  const names = () => readdirSync(directory).filter((name) => name.endsWith(".db")).sort()
  const files = names()
  expect(files.length).toBeGreaterThan(0)
  const before = files.map((name) => readFileSync(join(directory, name)))
  return () => {
    expect(names()).toEqual(files)
    for (const [index, name] of files.entries()) {
      expect(readFileSync(join(directory, name)).equals(before[index]!), name).toBe(true)
    }
  }
}

it("detects a single changed byte and a renamed database", () => {
  const root = mkdtempSync(join(tmpdir(), "smithers-verify-bytes-"))
  roots.push(root)
  const path = join(root, "control.db")
  writeFileSync(path, "abc")
  const expectUnchanged = checkStores(root, root)
  expectUnchanged()
  writeFileSync(path, "abd")
  expect(expectUnchanged).toThrow(/control.db/)
  rmSync(path)
  writeFileSync(join(root, "engine.db"), "abc")
  expect(expectUnchanged).toThrow()
})

it("replays every recorded step of an unchanged flow and changes nothing", async () => {
  const { root, runId } = await parkedProject()
  expect(recordedActions(root)).toEqual(["verify/first", "verify/second"])
  const expectUnchanged = checkStores(root)
  const report = await Verify.verify(root, runId)
  expect(report.verdict).toBe("consistent")
  expect(report.replayed.map((step) => step.action)).toEqual(["verify/first", "verify/second"])
  // The human task the run parked inside is re-entered, not executed afresh.
  expect(report.resumes?.action).toBe("system/human-task")
  expect(report.notReplayed).toEqual([])
  expect(report.executes).toBeUndefined()
  expect(recordedActions(root)).toEqual(["verify/first", "verify/second"])
  expectUnchanged()
}, 120_000)

it("reports a re-keyed step as dropped and the step that would execute", async () => {
  const { root, runId } = await parkedProject()
  const expectUnchanged = checkStores(root)
  renameSecond(root)
  const report = await Verify.verify(root, runId)
  expect(report.verdict).toBe("divergent")
  expect(report.replayed.map((step) => step.action)).toEqual(["verify/first"])
  expect(report.executes?.action).toBe("verify/second-renamed")
  expect(report.notReplayed).toHaveLength(1)
  expect(report.notReplayed[0]?.stepKeyDigest).not.toBe(report.executes?.stepKeyDigest)
  expectUnchanged()
  // Nothing ran: the renamed step stopped at the gate.
  expect(recordedActions(root)).toEqual(["verify/first", "verify/second"])
}, 120_000)

it.each([false, true])("reports unreplayed steps without a would-execute dispatch (partial replay: %s)", (partial) => {
  const first = { stepKeyDigest: "first", action: "verify/first" }
  const second = { stepKeyDigest: "second", action: "verify/second" }
  const report = Verify.report(
    "run-1",
    [first, second],
    partial
      ? [{
        runId: "run-1",
        stepKeyDigest: "first",
        action: "verify/first",
        attempt: 1,
        tier: "irreversible",
        outcome: "replayed"
      }]
      : []
  )
  expect(report.replayed).toEqual(partial ? [first] : [])
  expect(report.executes).toBeUndefined()
  expect(report.resumes).toBeUndefined()
  expect(report.notReplayed).toEqual(partial ? [second] : [first, second])
  expect(report.verdict).toBe("divergent")
})

it("refuses a copy that does not stop in time", async () => {
  const { root, runId } = await parkedProject()
  await expect(Verify.verify(root, runId, { settleWithin: "1 millis" })).rejects
    .toMatchObject({ code: "verify_timeout" })
}, 120_000)

it("refuses a project with no history", async () => {
  const root = mkdtempSync(join(tmpdir(), "smithers-verify-empty-"))
  roots.push(root)
  await expect(Verify.verify(root, "missing")).rejects.toMatchObject({ code: "history_missing" })
})

it("refuses through the CLI with the refusal's own code", async () => {
  const root = mkdtempSync(join(tmpdir(), "smithers-verify-cli-"))
  roots.push(root)
  let output = ""
  let exitCode = 0
  await appendHistoryCommands(Cli.create("runs"), { environment: {} }).serve(
    ["verify", "missing", "--root", root, "--json"],
    { stdout: (text) => void (output += text), exit: (code) => void (exitCode = code) }
  )
  expect(exitCode).not.toBe(0)
  expect(output).toContain("history_missing")
})

it("names the step that would execute and the steps that would not replay", () => {
  const refusal = Verify.divergence({
    runId: "run-1",
    verdict: "divergent",
    replayed: [],
    executes: { stepKeyDigest: "d2", action: "verify/second-renamed" },
    notReplayed: [{ stepKeyDigest: "d1", node: "node-1" }, { stepKeyDigest: "d0" }]
  })
  expect(refusal.code).toBe("run_divergent")
  expect(refusal.message).toBe(
    "Resuming run-1 would execute verify/second-renamed again; 2 recorded step(s) would not replay: node-1, d0"
  )
  expect(Verify.divergence({ runId: "r", verdict: "divergent", replayed: [], notReplayed: [] }).message)
    .toBe("Resuming r: 0 recorded step(s) would not replay: ")
})

it("classifies a cancelled run without starting the replay executor or registering modules", async () => {
  const { root, runId } = await parkedProject(0, 1)
  const expectUnchanged = checkStores(root)
  const modules = Layer.sync(Executable.Catalog, () => {
    throw new Error("a settled run must not register executable modules")
  })
  await expect(Verify.verify(root, runId, { modules })).rejects.toMatchObject({ code: "run_settled" })
  expect(await Verify.verifyAll(root, { modules })).toEqual({
    verdict: "consistent",
    reports: [],
    settled: [{ runId, status: "cancelled" }],
    unverified: []
  })
  expectUnchanged()
})

it("reports copy failures in run order and never tries to discard a copy it did not make", async () => {
  const root = mkdtempSync(join(tmpdir(), "smithers-verify-failure-"))
  roots.push(root)
  const engine = join(root, "engine.db")
  writeFileSync(engine, "")
  const control = new DatabaseSync(join(root, "control.db"))
  try {
    control.exec(`
      CREATE TABLE flows_migrations(id TEXT);
      CREATE TABLE control_runs (run_id TEXT, created_seq INTEGER);
      INSERT INTO control_runs VALUES ('second', 2), ('first', 1);
    `)
  } finally {
    control.close()
  }
  const attempted: Array<string> = []
  const discarded: Array<string> = []
  const result = await Effect.runPromise(
    Verify.verifyAllEffect(root, { against: engine }).pipe(
      Effect.provideService(Verify.Copies, {
        copy: (from) => {
          attempted.push(from)
          return attempted.length === 1
            ? Effect.fail({ _tag: "StoreBusy", message: "retry later" })
            : Effect.fail("unavailable")
        },
        discard: (path) => Effect.sync(() => void discarded.push(path))
      })
    )
  )
  expect(result).toEqual({
    verdict: "unverified",
    reports: [],
    settled: [],
    unverified: [
      { runId: "first", code: "StoreBusy", message: "retry later" },
      { runId: "second", code: "verify_failed", message: "unavailable" }
    ]
  })
  expect(attempted).toEqual([engine, engine])
  expect(discarded).toEqual([])
})

it("still discards the second copy when cleanup of the first fails", async () => {
  const { root } = await parkedProject(0, 1)
  const expectUnchanged = checkStores(root)
  const discarded: Array<string> = []
  const verification = Verify.verifyAllEffect(root, {}).pipe(
    Effect.provideService(Verify.Copies, {
      copy: StoreCopy.copy,
      discard: (path) => {
        discarded.push(path)
        return discarded.length === 1 ? Effect.fail("busy") : StoreCopy.discard(path)
      }
    })
  )
  await expect(Effect.runPromise(verification)).rejects.toMatchObject({ code: "verify_cleanup_failed" })
  expect(discarded).toHaveLength(2)
  expect(discarded[0]).not.toBe(discarded[1])
  for (const copy of discarded) expect(existsSync(copy)).toBe(false)
  expectUnchanged()
})

it("verifies every run a store holds and lists the settled ones apart", async () => {
  const { root, runIds } = await parkedProject(2, 1)
  const expectUnchanged = checkStores(root)
  const summary = await Verify.verifyAll(root)
  expect(summary.verdict).toBe("consistent")
  expect(summary.reports.map((report) => [report.runId, report.verdict])).toEqual([
    [runIds[0], "consistent"],
    [runIds[1], "consistent"]
  ])
  // Each report holds its own run tree's dispatches, never a sibling's.
  for (const report of summary.reports) {
    expect(report.replayed.map((step) => step.action)).toEqual(["verify/first", "verify/second"])
  }
  expect(summary.settled).toEqual([{ runId: runIds[2], status: "cancelled" }])
  expect(summary.unverified).toEqual([])
  expectUnchanged()

  renameSecond(root)
  const divergent = await Verify.verifyAll(root)
  expect(divergent.unverified).toEqual([])
  expect(divergent.verdict).toBe("divergent")
  expect(divergent.reports.map((report) => report.executes?.action)).toEqual([
    "verify/second-renamed",
    "verify/second-renamed"
  ])
  expect(Verify.storeDivergence(divergent).message).toBe(
    divergent.reports.map((report) => Verify.divergence(report).message).join("\n")
  )
  expectUnchanged()
  expect(recordedActions(root)).toEqual(Array(3).fill(["verify/first", "verify/second"]).flat())
}, 240_000)

it("lists a run whose copy does not stop in time instead of ending the whole verification", async () => {
  const { root, runId } = await parkedProject()
  const summary = await Verify.verifyAll(root, { settleWithin: "1 millis" })
  expect(summary.reports).toEqual([])
  expect(summary.unverified).toEqual([
    { runId, code: "verify_timeout", message: `The copy of ${runId} did not stop replaying in time` }
  ])
  expect(summary.verdict).toBe("unverified")
  expect(Verify.storeDivergence(summary)).toMatchObject({
    code: "verify_incomplete",
    message: `${runId}: verify_timeout: The copy of ${runId} did not stop replaying in time`
  })
}, 240_000)

it("verifies a store elsewhere against the project's flows", async () => {
  const { root, runId } = await parkedProject()
  const elsewhere = mkdtempSync(join(tmpdir(), "smithers-verify-against-"))
  roots.push(elsewhere)
  cpSync(join(root, ".flows"), elsewhere, { recursive: true })
  rmSync(join(root, ".flows"), { recursive: true, force: true })
  const summary = await Verify.verifyAll(root, { against: join(elsewhere, "engine.db") })
  expect(summary.reports.map((report) => [report.runId, report.verdict])).toEqual([[runId, "consistent"]])
  const one = await Verify.verify(root, runId, { against: join(elsewhere, "engine.db") })
  expect(one.replayed.map((step) => step.action)).toEqual(["verify/first", "verify/second"])
  // No store under the project itself was created or read.
  expect(existsSync(join(root, ".flows", "engine.db"))).toBe(false)
  await expect(Verify.verifyAll(root, { against: join(root, "missing", "engine.db") })).rejects.toMatchObject({
    code: "history_missing"
  })
}, 240_000)

it("verifies a PostgreSQL-backed project on a schema copy it drops afterwards", async (context) => {
  // The prefix names every store's schema by its file's basename, so a
  // scratch `engine.db` would alias the original: the copy is named apart.
  const prefix = TestSchemas.schemaName("test_verify")
  const postgresUrl = Needs.postgres(context)
  const adminUrl = new URL(postgresUrl)
  adminUrl.searchParams.set("schema", "public")
  vi.stubEnv("SMITHERS_POSTGRES_URL", postgresUrl)
  vi.stubEnv("SMITHERS_POSTGRES_SCHEMA", prefix)
  vi.stubEnv("SMITHERS_BACKEND", "postgres")
  const admin = <A, E>(body: Effect.Effect<A, E, SqlClient>) =>
    Effect.runPromise(
      body.pipe(
        Effect.provide(NodeDatabase.layer({ filename: adminUrl.toString() }))
      )
    )
  const schemas = () =>
    admin(
      Effect.flatMap(SqlClient, (sql) =>
        sql<
          { name: string }
        >`SELECT nspname AS name FROM pg_namespace WHERE nspname LIKE ${`%${prefix.slice(-44)}`} ORDER BY nspname`)
    ).then((rows) => rows.map((row) => row.name))
  const rows = () =>
    admin(Effect.flatMap(SqlClient, (sql) =>
      sql<{ count: number }>`SELECT
        (SELECT count(*) FROM ${sql(TestSchemas.forStore(prefix, "engine_db"))}.flows_journal_events)
        + (SELECT count(*) FROM ${sql(TestSchemas.forStore(prefix, "engine_db"))}.flows_attempts)
        + (SELECT count(*) FROM ${sql(TestSchemas.forStore(prefix, "control_db"))}.flows_journal_events) AS count`))
      .then(([row]) => Number(row!.count))
  try {
    const { root, runId } = await parkedProject(1, 0, true)
    expect(existsSync(join(root, ".flows", "engine.db"))).toBe(false)
    expect(await schemas()).toEqual([
      TestSchemas.forStore(prefix, "control_db"),
      TestSchemas.forStore(prefix, "engine_db")
    ])
    const before = await rows()
    const consistent = await Verify.verify(root, runId)
    expect(consistent.verdict).toBe("consistent")
    expect(consistent.replayed.map((step) => step.action)).toEqual(["verify/first", "verify/second"])
    expect(consistent.resumes?.action).toBe("system/human-task")
    renameSecond(root)
    const divergent = await Verify.verify(root, runId)
    expect(divergent.verdict).toBe("divergent")
    expect(divergent.executes?.action).toBe("verify/second-renamed")
    // A prefix that leaves no room for a scratch name is refused before any copy.
    vi.stubEnv("SMITHERS_POSTGRES_SCHEMA", `legacy_${"x".repeat(44)}`)
    await expect(Verify.verify(root, runId, {})).rejects.toMatchObject({
      code: "verify_schema_too_long"
    })
    vi.stubEnv("SMITHERS_POSTGRES_SCHEMA", prefix)
    // The originals are untouched and every scratch schema is gone.
    expect(await rows()).toBe(before)
    expect(await schemas()).toEqual([
      TestSchemas.forStore(prefix, "control_db"),
      TestSchemas.forStore(prefix, "engine_db")
    ])
    expect(recordedActions(root)).toEqual(["verify/first", "verify/second"])
    // An unsafe store copy leaves the whole verification unverified, including at the CLI boundary.
    const external = TestSchemas.forStore(prefix, "external")
    await admin(Effect.gen(function*() {
      const sql = yield* SqlClient
      yield* sql`CREATE SCHEMA ${sql(external)}`
      yield* sql`CREATE SEQUENCE ${sql(external)}.counter`
      yield* sql.unsafe(
        `CREATE TABLE "${
          TestSchemas.forStore(prefix, "engine_db")
        }".counted (n BIGINT DEFAULT nextval('${external}.counter'))`
      )
    }))
    const summary = await Verify.verifyAll(root)
    expect(summary.verdict).toBe("unverified")
    expect(summary.reports).toEqual([])
    expect(summary.unverified).toMatchObject([{ runId, code: "verify_copy_unsafe" }])
    let output = ""
    const codes: Array<number> = []
    await appendHistoryCommands(Cli.create("runs"), { environment: {} }).serve(
      ["verify", "--root", root, "--json"],
      { stdout: (text) => void (output += text), exit: (code) => void codes.push(code) }
    )
    expect(codes).toEqual([1])
    expect(output).toContain("verify_incomplete")
    expect(output).toContain(runId)
    expect(output).toContain("verify_copy_unsafe")
  } finally {
    await admin(Effect.gen(function*() {
      const sql = yield* SqlClient
      for (
        const name of yield* sql<
          { name: string }
        >`SELECT nspname AS name FROM pg_namespace WHERE nspname LIKE ${`%${prefix.slice(-44)}`}`
      ) yield* sql`DROP SCHEMA ${sql(name.name)} CASCADE`
    })).catch(() => undefined)
    vi.unstubAllEnvs()
  }
}, 240_000)

it("collects recorded steps across spawned runs and names them from node records", async () => {
  const root = mkdtempSync(join(tmpdir(), "smithers-verify-recorded-"))
  roots.push(root)
  const file = join(root, "engine.db")
  const database = new DatabaseSync(file)
  database.exec(`
    CREATE TABLE flows_migrations(id TEXT);
    CREATE TABLE flows_runs(run_id TEXT PRIMARY KEY, parent_run_id TEXT);
    CREATE TABLE flows_attempts(run_id TEXT, step_key_digest TEXT, attempt INTEGER, state TEXT);
    CREATE TABLE flows_journal_events(run_id TEXT, seq INTEGER, event_type TEXT, payload_json TEXT);
    INSERT INTO flows_runs VALUES ('root', NULL), ('child', 'root'), ('grandchild', 'child'), ('other', NULL);
    INSERT INTO flows_attempts VALUES
      ('root', 'd-root', 1, 'succeeded'), ('root', 'd-failed', 1, 'failed'),
      ('child', 'd-child', 1, 'succeeded'), ('child', 'd-child', 2, 'succeeded'),
      ('grandchild', 'd-grand', 1, 'succeeded'), ('other', 'd-other', 1, 'succeeded');
    INSERT INTO flows_journal_events VALUES
      ('child', 1, 'flows.engine.node-settled', '{"nodeId":"n1","action":"a1","stepKeyDigests":["d-child",7]}'),
      ('child', 2, 'flows.engine.node-settled', '{"nodeId":3,"stepKeyDigests":"d-child"}'),
      ('grandchild', 1, 'flows.engine.node-settled', '{"action":7,"nodeId":"n2","stepKeyDigests":["d-grand"]}'),
      ('root', 1, 'flows.engine.node-settled', '{"action":"a0","nodeId":4,"stepKeyDigests":["d-root"]}');
  `)
  database.close()
  // Without `flows_run_parents` the walk follows `parent_run_id` alone.
  expect(await Effect.runPromise(Verify.recordedSteps(file, "root"))).toEqual([
    { stepKeyDigest: "d-root", action: "a0" },
    { stepKeyDigest: "d-child", action: "a1", node: "n1" },
    { stepKeyDigest: "d-grand", node: "n2" }
  ])
  const spawned = new DatabaseSync(file)
  spawned.exec(`CREATE TABLE flows_run_parents(child_id TEXT, parent_id TEXT);
    INSERT INTO flows_run_parents VALUES ('other', 'root'), ('child', 'root');`)
  spawned.close()
  expect((await Effect.runPromise(Verify.recordedSteps(file, "root"))).map((step) => step.stepKeyDigest)).toEqual([
    "d-root",
    "d-child",
    "d-other",
    "d-grand"
  ])
})
