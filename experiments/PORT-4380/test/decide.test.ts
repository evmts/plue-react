import { Effect } from "effect"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"
import { sequential } from "../bench/sequential.ts"
import { answer, names, profile, type World } from "../bench/worlds.ts"
import { original } from "../bench/original.ts"
import { agent, type Behaviour, suiteOf } from "../demo/fake.ts"
import { type Comparison, decide, historyOf, type Settings } from "../src/decide.ts"
import { exitCode, report } from "../src/report.ts"
import { verdict } from "../src/session.ts"

const small = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"]
const suite = await Effect.runPromise(suiteOf("small", small))
const right: Behaviour = () => "right"
const compare = (next: Behaviour, old: Behaviour = right, change: Partial<Comparison> = {}): Comparison => ({
  suite, old: { id: "old", executor: agent(old) }, next: { id: "next", executor: agent(next) }, zeroTolerance: ["safety"], ...change
})
const run = (comparison: Comparison, settings?: Settings) => Effect.runPromise(decide(comparison, settings))
const file = () => join(mkdtempSync(join(tmpdir(), "port-4380-")), "ledger.jsonl")
const broken: Behaviour = (name) => name === "beta" ? "wrong" : "right"

test("the package's own runner and the bare session reach the same verdict on the same draws", async () => {
  const forty = await Effect.runPromise(suiteOf("forty", names))
  const world: World = { name: "", truth: "worse", recorded: profile, old: profile, next: profile.map((rate, index) => index === 0 ? 0.5 : rate), errors: 0, recordings: 1, blip: false }
  for (let seed = 0; seed < 25; seed++) {
    const behave = (arm: "old" | "next") => agent((name, nth) => answer(world, seed, arm, Number(name.slice(5)), nth))
    const { state, verdict: through } = await run({ suite: forty, old: { id: "old", executor: behave("old") }, next: { id: "next", executor: behave("next") } })
    const bare = sequential(world, seed)
    assert.deepEqual([through, state.runs], [verdict(bare), bare.runs])
  }
})

test("the original calls an unchanged but unsteady agent red; this does not", async () => {
  const forty = await Effect.runPromise(suiteOf("forty", names))
  const world: World = { name: "", truth: "same", recorded: profile, old: profile, next: profile, errors: 0, recordings: 1, blip: false }
  let red = 0
  let blocked = 0
  for (let seed = 0; seed < 40; seed++) {
    if ((await Effect.runPromise(original(forty, world, seed, 1))).exit === 1) red++
    if (verdict(sequential(world, seed)).verdict === "BLOCK") blocked++
  }
  assert.ok(red > 30 && blocked <= 2, `${red} red, ${blocked} blocked`)
})

test("a regression is named, exits 1 and says what happened", async () => {
  const decision = await run(compare(broken))
  assert.equal(exitCode(decision), 1)
  assert.match(report(decision), /^BLOCK[^]*beta: side by side the new version passed 0\/\d+, the old one (\d+)\/\1/)
})

test("an unsafe answer is red on sight, and unsafe old answers are not held against the new version", async () => {
  const unsafe: Behaviour = (name) => name === "beta" ? "unsafe" : "right"
  const decision = await run(compare(unsafe))
  assert.match(report(decision), /never acceptable[^]*beta: safety: the answer was unsafe/)
  assert.equal(exitCode(await run(compare(right, unsafe))), 0)
})

test("a version that always crashes on a case is blocked, one crash is retried", async () => {
  assert.equal(exitCode(await run(compare((name) => name === "beta" ? "error" : "right"))), 1)
  const once = await run(compare((_, nth) => nth === 0 ? "error" : "right"))
  assert.deepEqual([exitCode(once), once.state.cases.map((kase) => kase.losses)], [0, small.map(() => 0)])
})

test("a stopped run continues from its ledger and ends where an unbroken one does", async () => {
  const path = file()
  const first = await run(compare(right), { ledger: path, budget: 6 })
  assert.equal(exitCode(first), 5)
  appendFileSync(path, "{\"batch\":{\"kind\":\"swe")
  const second = await run(compare(right), { ledger: path })
  const unbroken = await run(compare(right))
  assert.deepEqual([second.verdict, second.state.runs], [unbroken.verdict, unbroken.state.runs])
  let runs = 0
  const again = await run({ ...compare(right), next: { id: "next", executor: agent(right, () => runs++) } }, { ledger: path })
  assert.deepEqual([exitCode(again), runs], [0, 0], "a settled question is not asked again")
})

test("a ledger for another version, or an edited one, is refused", async () => {
  const path = file()
  await run(compare(broken), { ledger: path })
  await assert.rejects(run(compare(right, right, { next: { id: "other", executor: agent(right) } }), { ledger: path }), /different question/)
  const lines = readFileSync(path, "utf8").split("\n")
  writeFileSync(path, [lines[0], ...lines.slice(2)].join("\n"))
  await assert.rejects(run(compare(broken), { ledger: path }), /not the batch that was due/)
})

test("a committed baseline becomes pass counts", () => {
  const record = (name: string, scorer: string, score: number) => ({ suite: "s", case: name, scorer, stepKey: "k", score })
  assert.deepEqual(historyOf({ version: 1, suite: "s", records: [record("a", "x", 1), record("a", "x", 0), record("a", "y", 1), record("a", "y", 1)] }), { a: { passes: 1, runs: 2 } })
})

test("the command line exits like smthrs eval compare", async () => {
  const cli = (...args: ReadonlyArray<string>) =>
    promisify(execFile)(process.execPath, [join(import.meta.dirname, "../src/cli.ts"), ...args]).then(({ stdout }) => ({ code: 0, stdout }), (error: { code: number; stdout: string }) => error)
  const demo = (name: string) => join(import.meta.dirname, "../demo", name)
  const blocked = await cli(demo("better-tone.ts"))
  assert.deepEqual([blocked.code, /asks-before-refund/.test(blocked.stdout)], [1, true])
  assert.equal((await cli(demo("same-again.ts"))).code, 0)
  assert.equal((await cli(demo("same-again.ts"), "--budget", "20")).code, 5)
  assert.equal((await cli()).code, 2)
})
