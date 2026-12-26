/** Resolver rules, the frozen benchmark, its sensitivity, the verdict gate, and both flows on the in-memory engine. */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { FlowEngine } from "@smthrs/engine"
import { Interpreter } from "@smthrs/flow"
import { Effect, Exit, Layer } from "effect"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { verifyCensus } from "./census.ts"
import { controlKinds, questions, records, supersededKinds } from "./corpus.ts"
import CorrectionResolver, { layer, Pilot } from "./flow.ts"
import { evaluate, judge } from "./pilot.ts"
import census from "./public-census.json" with { type: "json" }
import { banner, bannerOneHop, newestWins, plainSearch, type Record, resolve } from "./resolver.ts"

const note = (id: string, date: string, decision: string, over: Partial<Record> = {}): Record => ({
  id,
  date,
  title: id,
  status: "accepted",
  sections: [{ id: "main", text: id === "old" ? "teapot colour" : "replacement", decision }],
  supersedes: [],
  supersededBy: [],
  ...over
})
const ask = (...all: ReadonlyArray<Record>) => resolve(all, "teapot colour")
const old = (over: Partial<Record> = {}) => note("old", "2024-01-01", "red", over)
const next = (over: Partial<Record> = {}) =>
  note("new", "2024-02-01", "blue", { supersedes: [{ record: "old" }], ...over })

test("follows a link written only on the successor", () =>
  assert.deepEqual(ask(old(), next()), {
    status: "superseded",
    decision: "blue",
    path: ["old#main", "new#main"],
    staleWarning: true
  }))

test("follows a link written only on the old record", () =>
  assert.equal(ask(old({ supersededBy: [{ record: "new" }] }), next({ supersedes: [] })).decision, "blue"))

test("follows a chain to its end", () => {
  const last = note("last", "2024-03-01", "green", { supersedes: [{ record: "new" }] })
  assert.deepEqual(ask(old(), next(), last).path, ["old#main", "new#main", "last#main"])
  assert.equal(ask(old(), next(), last).decision, "green")
})

test("a link for another section leaves this one current, without a warning", () => {
  const result = ask(old(), next({ supersedes: [{ record: "old", section: "rota" }] }))
  assert.deepEqual(result, { status: "current", decision: "red", path: ["old#main"], staleWarning: false })
})

test("reads the section the link names in the successor", () => {
  const sections = [
    { id: "other", text: "teapot colour", decision: "wrong" },
    { id: "main", text: "x", decision: "blue" }
  ]
  const link = { record: "old", successorSection: "main" }
  // The successor's own text would win the search, so the search is made to start at the old record.
  const result = ask(old({ title: "teapot colour teapot colour" }), next({ sections, supersedes: [link] }))
  assert.deepEqual(result.path, ["old#main", "new#main"])
  assert.equal(result.decision, "blue")
})

test("ignores successors that are unaccepted, older, missing, or lack the named section", () => {
  for (const status of ["proposed", "retracted"] as const) assert.equal(ask(old(), next({ status })).status, "current")
  assert.equal(ask(old(), next({ date: "2023-12-31" })).status, "current")
  assert.equal(ask(old({ supersededBy: [{ record: "gone" }] })).status, "current")
  const link = { record: "old", successorSection: "gone" }
  assert.equal(ask(old(), next({ supersedes: [link] })).status, "current")
})

test("two unrelated successors are a conflict with no answer", () => {
  const result = ask(old(), next(), note("rival", "2024-02-02", "green", { supersedes: [{ record: "old" }] }))
  assert.deepEqual([result.status, result.decision, result.staleWarning], ["conflict", null, true])
})

test("two successors that meet at one decision are not a conflict", () => {
  const rival = note("rival", "2024-02-02", "green", { supersedes: [{ record: "old" }, { record: "new" }] })
  assert.deepEqual([ask(old(), next(), rival).status, ask(old(), next(), rival).decision], ["superseded", "green"])
})

test("a same-day loop is reported, not followed forever", () => {
  const result = ask(old({ supersedes: [{ record: "new" }] }), next({ date: "2024-01-01" }))
  assert.deepEqual([result.status, result.decision], ["cycle", null])
})

test("every method reports a question nothing matches", () => {
  for (const method of [resolve, plainSearch, newestWins, banner, bannerOneHop]) {
    assert.equal(method([old()], "submarine").status, "not-found")
    assert.equal(method([], "submarine").status, "not-found")
  }
})

test("the corpus is frozen, balanced and consistent", () => {
  const digest = createHash("sha256").update(JSON.stringify({ records, questions })).digest("hex")
  assert.equal(digest, "0b838f1e433521474ee8a539aee43f30afa497d04dd80e1b48e90c27701c170e")
  for (const [group, kinds] of [["superseded", supersededKinds], ["control", controlKinds]] as const) {
    assert.equal(questions.filter((question) => question.group === group).length, 30)
    for (const [kind, count] of kinds) {
      assert.equal(questions.filter((question) => question.kind === kind).length, count)
    }
  }
  assert.equal(new Set(records.map((record) => record.id)).size, records.length)
})

test("benchmark numbers, including the failures the resolver cannot avoid", () => {
  const { methods, ...rest } = evaluate(records, questions, null)
  const numbers = Object.fromEntries(
    Object.entries(methods).map(([name, s]) => [
      name,
      [s.supersededCorrect, s.controlCorrect, s.falseWarnings, s.silentWrong]
    ])
  )
  assert.deepEqual(numbers, {
    resolver: [28, 28, 2, 2],
    plainSearch: [0, 30, 0, 30],
    newestWins: [20, 24, 0, 10],
    banner: [0, 30, 8, 8],
    bannerOneHop: [17, 28, 2, 8]
  })
  assert.equal(methods.resolver.byKind["undeclared"], 0)
  assert.equal(methods.resolver.byKind["unscoped-link"], 0)
  assert.deepEqual(rest, { bestBaseline: 20, benchmark: "pass", frozenSupersessions: null, verdict: "blocked" })
})

test("sensitivity: without later notes that decide nothing, newest-wins is perfect and the kill rule fires", () => {
  const deciding = records.filter((record) => record.sections.some((section) => section.decision !== null))
  const report = evaluate(deciding, questions, 10)
  assert.equal(report.methods.newestWins.supersededCorrect, 30)
  assert.deepEqual([report.benchmark, report.verdict], ["kill", "kill"])
})

test("verdict boundaries", () => {
  const verdict = (correct: number, falseWarnings: number, best: number, frozen: number | null) =>
    judge({ supersededCorrect: correct, falseWarnings }, best, frozen).verdict
  assert.equal(verdict(27, 2, 21, 10), "go")
  assert.equal(verdict(26, 2, 20, 10), "no-go")
  assert.equal(verdict(27, 2, 22, 10), "no-go")
  assert.equal(verdict(27, 3, 21, 10), "no-go")
  assert.equal(verdict(30, 0, 24, 10), "go")
  assert.equal(verdict(30, 0, 25, 10), "kill")
  assert.equal(verdict(27, 2, 21, 9), "kill")
  assert.equal(verdict(27, 2, 21, null), "blocked")
  assert.equal(verdict(30, 0, 25, null), "kill")
})

test("the public census counts links by where they are written and rejects a missing quote", () => {
  const quotes = census.edges.flatMap((edge) => [
    edge.oldQuote,
    edge.newQuote,
    ...(edge.evidence ?? []).map((item) => item.quote)
  ])
  const all = quotes.filter((quote) => quote !== null).join("\n")
  assert.deepEqual(verifyCensus(() => all), { total: 12, atOldRecord: 9, atSuccessorOnly: 2, undeclared: 1 })
  assert.throws(() => verifyCensus(() => ""), /does not contain/)
})

const memory = Layer.provideMerge(FlowEngine.layerMemory, NodeCrypto.layer)
const resolverEngine = Interpreter.layerWithImplementations(CorrectionResolver, layer).pipe(Layer.provideMerge(memory))
const pilotEngine = Interpreter.layerWithImplementations(Pilot, layer).pipe(Layer.provideMerge(memory))

test("the resolver flow answers from supplied records", async () => {
  const payload = { records: [old(), next()], query: "teapot colour" }
  const result = await Effect.runPromise(
    CorrectionResolver.execute(payload, { executionId: "r1" }).pipe(Effect.provide(resolverEngine))
  )
  assert.equal(result.decision, "blue")
})

test("the pilot flow reports the same numbers and replays them", async () => {
  const run = Pilot.execute({ frozenSupersessions: 12 }, { executionId: "p1" })
  const [first, second] = await Effect.runPromise(Effect.all([run, run]).pipe(Effect.provide(pilotEngine)))
  assert.deepEqual(first, evaluate(records, questions, 12))
  assert.deepEqual(second, first)
  assert.equal(first.verdict, "go")
})

test("the pilot flow refuses a negative count", async () => {
  const exit = await Effect.runPromiseExit(
    Pilot.execute({ frozenSupersessions: -1 }, { executionId: "p2" }).pipe(Effect.provide(pilotEngine))
  )
  assert.ok(Exit.isFailure(exit))
})

test("the command prints a blocked verdict by default and rejects a bad count", () => {
  const run = (...args: ReadonlyArray<string>) =>
    spawnSync(process.execPath, [
      "--import",
      import.meta.resolve("vibelang/register"),
      fileURLToPath(new URL("./main.ts", import.meta.url)),
      ...args
    ], { encoding: "utf8" })
  const good = run()
  assert.equal(good.status, 0, good.stderr)
  assert.equal(JSON.parse(good.stdout).verdict, "blocked")
  const bad = run("--frozen-supersessions", "ten")
  assert.notEqual(bad.status, 0)
  assert.match(bad.stderr, /whole number/)
})
